//! The program Windows runs for `gitdesktop`: it answers mistakes in the terminal,
//! then starts the installed app with the resolved request and returns at once. The
//! app itself is a GUI program, which can't answer a terminal.
//!
//! Std, `windows-sys` and `crate::launch_args` only: `src/bin/gitdesktop-cli.rs`
//! includes this file by path, and the library compiles it for its tests.

use std::ffi::OsString;
use std::io::{self, Write};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
use windows_sys::Win32::System::Threading::DETACHED_PROCESS;
use windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;

use crate::launch_args::{
    hand_over_args, help_text, link_args, now, parse, read_record, resolve, version_line, Launch,
    Record, Unusable, HELP_HINT,
};

/// The server can't run from here: it would hold the installed exe open, which blocks
/// an update.
const MCP_ELSEWHERE: &str = "On Windows the MCP server runs as gitdesktop-mcp. Add it in GitDesktop under Settings > MCP servers, then run gitdesktop-mcp mcp.";
const APP_LOST: &str =
    "This command has lost track of GitDesktop. Open GitDesktop once, then try again.";
/// For an app that can't be looked at: opening GitDesktop leaves such a record alone.
const IF_IT_STAYS: &str = "If this keeps happening, remove the command in GitDesktop under Settings > Terminal, then add it again.";

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Say {
        text: String,
        to_stderr: bool,
        code: u8,
    },
    Start {
        app: PathBuf,
        args: Vec<OsString>,
    },
}

pub fn run() -> ExitCode {
    let asked_at = now();
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let caller_dir = std::env::current_dir().ok();
    let recorded_app = || match std::env::current_exe() {
        Ok(launcher) => read_record(&launcher),
        Err(_) => Record::Unusable { gone: None },
    };
    let mut outcome = decide(&args, caller_dir.as_deref(), asked_at, recorded_app);
    if let Outcome::Start { app, args } = &outcome {
        match start(app, args) {
            Ok(()) => return ExitCode::SUCCESS,
            Err(e) => outcome = refuse(format!("Couldn't start GitDesktop: {e}"), 1),
        }
    }
    let Outcome::Say {
        text,
        to_stderr,
        code,
    } = outcome
    else {
        return ExitCode::SUCCESS;
    };
    // `println!` panics when the reader has closed the pipe.
    let _ = if to_stderr {
        writeln!(io::stderr(), "{text}")
    } else {
        writeln!(io::stdout(), "{text}")
    };
    ExitCode::from(code)
}

/// `asked_at` is when the command was typed. `recorded_app` is asked only once the
/// request itself is fine, so a mistyped folder reads as that whatever state the record
/// is in.
fn decide(
    args: &[OsString],
    caller_dir: Option<&Path>,
    asked_at: u64,
    recorded_app: impl FnOnce() -> Record,
) -> Outcome {
    let mistake = |unusable: &Unusable| refuse(format!("{}\n{HELP_HINT}", unusable.message()), 2);
    let parsed = parse(args);
    let args = match &parsed.launch {
        Launch::Help => return answer(help_text(false)),
        Launch::Version => return answer(version_line()),
        Launch::Mcp => return refuse(MCP_ELSEWHERE.to_owned(), 2),
        Launch::Unusable(unusable) => return mistake(unusable),
        // The folder menus start the app itself, so here somebody typed their word, which
        // counts only in front.
        Launch::OpenChosen { .. } | Launch::ChosenNotUnicode { .. } => {
            let word = args[0].to_string_lossy().into_owned();
            return mistake(&Unusable::UnknownOption(word));
        }
        Launch::Start => Vec::new(),
        // Unread: the app says what is wrong with a link.
        Launch::Link { address } => link_args(address.as_deref()),
        Launch::Open { .. } | Launch::Clone { .. } => match resolve(&parsed, caller_dir) {
            Ok(resolved) => hand_over_args(&resolved, asked_at),
            Err(message) => return refuse(message, 1),
        },
    };
    match recorded_app() {
        Record::Usable(app) => Outcome::Start { app, args },
        Record::Unusable { gone: Some(app) } => {
            // A control character in a damaged record could drive the terminal.
            let mut placeholder = [0; 4];
            let placeholder = char::REPLACEMENT_CHARACTER.encode_utf8(&mut placeholder);
            let app = app.to_string_lossy().replace(char::is_control, placeholder);
            refuse(
                format!(
                    "GitDesktop isn't at {app} any more. Open GitDesktop once, then try again."
                ),
                1,
            )
        }
        Record::Unusable { gone: None } => refuse(APP_LOST.to_owned(), 1),
        Record::Unreadable(message) => refuse(format!("{message}\n{IF_IT_STAYS}"), 1),
    }
}

fn answer(text: String) -> Outcome {
    Outcome::Say {
        text,
        to_stderr: false,
        code: 0,
    }
}

fn refuse(text: String, code: u8) -> Outcome {
    Outcome::Say {
        text,
        to_stderr: true,
        code,
    }
}

fn start(app: &Path, args: &[OsString]) -> io::Result<()> {
    keep_standard_handles_private();
    let child = start_command(app, args).spawn()?;
    // The terminal gave this process the right to come to the front, and it ends now.
    // SAFETY: takes a process id by value; a failure only leaves the app behind.
    unsafe { AllowSetForegroundWindow(child.id()) };
    Ok(())
}

/// Started directly, never through `cmd`, which would run an `&` in a folder name.
fn start_command(app: &Path, args: &[OsString]) -> Command {
    let mut command = Command::new(app);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(DETACHED_PROCESS);
    // Windows locks a running process's current folder, so the app must not keep the
    // terminal's: nobody could rename or delete that repository.
    if let Some(folder) = app.parent() {
        command.current_dir(folder);
    }
    command
}

/// `Command` lets a child inherit every inheritable handle, whatever its own streams
/// are. With the output captured (`$x = gitdesktop open`), the app would then hold the
/// pipe open and the terminal would wait until the app quits.
fn keep_standard_handles_private() {
    for handle in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ] {
        // SAFETY: changes a flag on this process's own handle; a missing one fails
        // without effect.
        unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::launch_args::RECORD_FILE;

    /// A terminal's folder holding the installed app and the launcher, each in a
    /// folder of its own.
    struct Installed {
        dir: tempfile::TempDir,
        app: PathBuf,
        launcher: PathBuf,
    }

    impl Installed {
        fn new() -> Self {
            let dir = tempfile::Builder::new()
                .prefix("gd-launcher-")
                .tempdir()
                .unwrap();
            let app = dir.path().join("GitDesktop").join("gitdesktop.exe");
            let launcher = dir.path().join("cli").join("gitdesktop.exe");
            for exe in [&app, &launcher] {
                std::fs::create_dir(exe.parent().unwrap()).unwrap();
                std::fs::write(exe, "").unwrap();
            }
            let installed = Self { dir, app, launcher };
            installed.record(text(&installed.app));
            installed
        }

        fn record(&self, contents: impl AsRef<[u8]>) {
            std::fs::write(self.launcher.with_file_name(RECORD_FILE), contents).unwrap();
        }

        fn decide(&self, words: &[&str]) -> Outcome {
            decide(&args(words), Some(self.dir.path()), ASKED_AT, || {
                read_record(&self.launcher)
            })
        }
    }

    const ASKED_AT: u64 = 1_766_400_000_123_456_789;
    const ASKED_AT_TEXT: &str = "1766400000123456789";

    fn args(words: &[&str]) -> Vec<OsString> {
        words.iter().map(OsString::from).collect()
    }

    fn text(path: impl AsRef<Path>) -> String {
        path.as_ref().to_str().unwrap().to_owned()
    }

    fn says(text: impl Into<String>, to_stderr: bool, code: u8) -> Outcome {
        Outcome::Say {
            text: text.into(),
            to_stderr,
            code,
        }
    }

    /// For answers that must not depend on the record.
    fn decide_without_record(words: &[&str], caller_dir: Option<&Path>) -> Outcome {
        decide(&args(words), caller_dir, ASKED_AT, || {
            panic!("the record was read for {words:?}")
        })
    }

    #[test]
    fn help_and_version_answer_on_stdout() {
        for words in [&["--help"][..], &["-h"], &["open", "a", "b", "--help"]] {
            assert_eq!(
                decide_without_record(words, None),
                says(help_text(false), false, 0),
                "{words:?}"
            );
        }
        assert_eq!(
            decide_without_record(&["--version"], None),
            says(version_line(), false, 0)
        );
    }

    #[test]
    fn mcp_points_at_its_own_command() {
        for words in [&["mcp"][..], &["mcp", "--help"], &["mcp", "--repo", "."]] {
            assert_eq!(
                decide_without_record(words, None),
                says(
                    "On Windows the MCP server runs as gitdesktop-mcp. Add it in GitDesktop \
                     under Settings > MCP servers, then run gitdesktop-mcp mcp.",
                    true,
                    2
                ),
                "{words:?}"
            );
        }
    }

    #[test]
    fn a_mistake_in_the_arguments_names_the_help() {
        for (words, message) in [
            (&["--hepl"][..], "Unknown option --hepl."),
            (
                &["--from-folder-menu", "C:\\"],
                "Unknown option --from-folder-menu.",
            ),
            (
                &["--from-folder-menu"],
                "Unknown option --from-folder-menu.",
            ),
            (
                &["--from-folder-menu-not-unicode", "C:\\"],
                "Unknown option --from-folder-menu-not-unicode.",
            ),
            (
                &["--from-folder-menu-not-unicode"],
                "Unknown option --from-folder-menu-not-unicode.",
            ),
            (
                &["open", "a", "b"],
                "gitdesktop open takes one folder. Put a path with spaces in quotes.",
            ),
            (
                &["clone"],
                "gitdesktop clone needs one address or owner/name.",
            ),
            (
                &["clone", "--", "--upload-pack=x"],
                "That isn't an address GitDesktop can clone.",
            ),
        ] {
            assert_eq!(
                decide_without_record(words, None),
                says(
                    format!("{message}\nRun gitdesktop --help to see the commands."),
                    true,
                    2
                ),
                "{words:?}"
            );
        }
    }

    #[test]
    fn a_folder_problem_is_reported_before_the_record() {
        let installed = Installed::new();
        let dir = installed.dir.path();
        std::fs::write(dir.join("notes.txt"), "").unwrap();
        for (words, caller_dir, message) in [
            (
                &["open", "none"][..],
                Some(dir),
                format!("There's no folder at {}.", text(dir.join("none"))),
            ),
            (
                &["notes.txt"],
                Some(dir),
                format!("{} is a file, not a folder.", text(dir.join("notes.txt"))),
            ),
            (
                &["open"],
                None,
                "Couldn't tell which folder to start from. Give the full path.".into(),
            ),
        ] {
            assert_eq!(
                decide_without_record(words, caller_dir),
                says(message, true, 1),
                "{words:?}"
            );
        }
    }

    #[test]
    fn a_request_starts_the_recorded_app() {
        let installed = Installed::new();
        let dir = text(installed.dir.path());
        let starts = |words: &[&str]| Outcome::Start {
            app: installed.app.clone(),
            args: args(words),
        };
        let hands_over = |word: &str, operand: &str| {
            starts(&["--from-terminal", &dir, ASKED_AT_TEXT, word, "--", operand])
        };
        assert_eq!(installed.decide(&[]), starts(&[]));
        assert_eq!(installed.decide(&["open"]), hands_over("open", &dir));
        for name in ["R&D 50%PATH%", "it's", "-x", "caf\u{e9}"] {
            let folder = installed.dir.path().join(name);
            std::fs::create_dir(&folder).unwrap();
            assert_eq!(
                installed.decide(&["open", "--", name]),
                hands_over("open", &text(folder))
            );
        }
        // Typed as "GitDesktop\", which arrives with the closing quote in it.
        let app_folder = text(installed.app.parent().unwrap());
        assert_eq!(
            installed.decide(&["GitDesktop\""]),
            hands_over("open", &app_folder)
        );
        assert_eq!(
            installed.decide(&["clone", "owner/name"]),
            hands_over("clone", "owner/name")
        );
    }

    #[test]
    fn a_link_goes_to_the_app_as_it_came() {
        let installed = Installed::new();
        let starts = |words: &[&str]| Outcome::Start {
            app: installed.app.clone(),
            args: args(words),
        };
        let address = "x-github-client://openRepo/https://evil.example/a b&c?pr=%zz\"";
        for words in [&[address][..], &["--open-link", address]] {
            assert_eq!(
                installed.decide(words),
                starts(&["--open-link", address]),
                "{words:?}"
            );
        }
        for words in [
            &["--open-link"][..],
            &["--open-link", address, "--help"],
            &["mcp", address],
            &["open", "none", address],
        ] {
            assert_eq!(
                installed.decide(words),
                starts(&["--open-link"]),
                "{words:?}"
            );
        }
        installed.record("");
        let lost =
            "This command has lost track of GitDesktop. Open GitDesktop once, then try again.";
        assert_eq!(installed.decide(&[address]), says(lost, true, 1));
    }

    #[test]
    fn an_unusable_record_starts_nothing() {
        let installed = Installed::new();
        let lost = || {
            says(
                "This command has lost track of GitDesktop. Open GitDesktop once, then try again.",
                true,
                1,
            )
        };
        let launcher = text(&installed.launcher);
        let plain = installed.dir.path().join("app");
        std::fs::write(&plain, "").unwrap();
        for record in [
            launcher.as_bytes(),
            launcher.to_uppercase().as_bytes(),
            b"",
            b"gitdesktop.exe",
            text(&plain).as_bytes(),
            b"C:\\\xff.exe",
        ] {
            installed.record(record);
            for words in [&[][..], &["open"], &["clone", "owner/name"]] {
                assert_eq!(
                    installed.decide(words),
                    lost(),
                    "{words:?} with {:?}",
                    String::from_utf8_lossy(record)
                );
            }
        }
        std::fs::remove_file(installed.launcher.with_file_name(RECORD_FILE)).unwrap();
        assert_eq!(installed.decide(&["open"]), lost());

        let gone = text(installed.dir.path().join("gone.exe"));
        let damaged = format!("C:\\a{}b.exe", char::REPLACEMENT_CHARACTER);
        for (record, shown) in [(gone.as_str(), &gone), ("C:\\a\x1bb.exe", &damaged)] {
            installed.record(record);
            assert_eq!(
                installed.decide(&["open"]),
                says(
                    format!(
                        "GitDesktop isn't at {shown} any more. Open GitDesktop once, then try again."
                    ),
                    true,
                    1
                )
            );
        }
    }

    #[test]
    fn a_record_that_cannot_be_read_starts_nothing_and_says_so() {
        let installed = Installed::new();
        let message = "Couldn't read C:\\x: no answer";
        for words in [&[][..], &["open"], &["clone", "owner/name"]] {
            let outcome = decide(&args(words), Some(installed.dir.path()), ASKED_AT, || {
                Record::Unreadable(message.to_owned())
            });
            let said = "Couldn't read C:\\x: no answer\n\
                        If this keeps happening, remove the command in GitDesktop under \
                        Settings > Terminal, then add it again.";
            assert_eq!(outcome, says(said, true, 1), "{words:?}");
        }
    }

    #[test]
    fn the_app_starts_in_its_own_folder() {
        let installed = Installed::new();
        let command = start_command(&installed.app, &args(&["a & b"]));
        assert_eq!(command.get_program(), installed.app.as_os_str());
        assert_eq!(command.get_args().collect::<Vec<_>>(), ["a & b"]);
        assert_eq!(command.get_current_dir(), installed.app.parent());
    }
}
