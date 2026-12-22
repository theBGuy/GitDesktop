//! The Windows terminal launcher, installed as `gitdesktop.exe`. It includes its two
//! modules by path rather than linking the app's library, so it stays small.

// The app and the installer side use the rest of it.
#[cfg(windows)]
#[allow(dead_code)]
#[path = "../launch_args.rs"]
mod launch_args;
#[cfg(windows)]
#[path = "../terminal_launcher.rs"]
mod terminal_launcher;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    terminal_launcher::run()
}

/// Only so the feature compiles on every platform; no other bundle turns it on.
#[cfg(not(windows))]
fn main() {}
