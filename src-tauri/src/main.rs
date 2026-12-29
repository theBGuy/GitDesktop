// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::ffi::OsString;

use gitdesktop_lib::launch_args::{parse, Launch};

fn main() {
    // `args_os`, since `args` panics on an argument that isn't valid Unicode.
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let parsed = parse(&args);
    // `GitDesktop(.exe) mcp [--repo <path>]` runs the read-only Tier-3 MCP server
    // over stdio instead of launching the GUI (no window). This is what the in-app
    // "Use GitDesktop as an MCP server" config snippet points external clients at,
    // so the shipped app IS the server — nothing extra to bundle. See
    // docs/mcp-server-tier3.md.
    //
    // NOTE: this branch and the terminal's answers must stay ahead of `run()` —
    // release builds register the single-instance plugin in the Tauri builder there,
    // and neither a `gitdesktop mcp` child process nor a command that only prints may
    // ever take (or defer to) that lock.
    if parsed.launch == Launch::Mcp {
        gitdesktop_lib::leave_the_appimage_mount();
        gitdesktop_lib::run_mcp_server();
        return;
    }
    // The same holds for the small server through which a session's agent asks another one.
    // Its CLI starts it with a key; without one the word is a folder's name. It reads the
    // arguments itself, and a launch that holds a link must start nothing else.
    if !matches!(parsed.launch, Launch::Link { .. }) && gitdesktop_lib::is_helper_start(&args) {
        gitdesktop_lib::run_agents_server();
        return;
    }
    // An uninstaller's start, where the app may still run beside it, or that of a setup cancelled
    // after it removed the old version. It must show nothing.
    #[cfg(windows)]
    if gitdesktop_lib::launch_args::is_give_back(&args) {
        gitdesktop_lib::take_out_of_folder_menus();
        gitdesktop_lib::give_links_back();
        return;
    }
    // The installer's start: it shows nothing either, and the exit code is its whole answer.
    #[cfg(windows)]
    if gitdesktop_lib::launch_args::is_add_folder_menu(&args) {
        std::process::exit(i32::from(!gitdesktop_lib::add_to_folder_menus()));
    }
    if let Some(code) = gitdesktop_lib::answer_terminal(&parsed) {
        std::process::exit(code);
    }
    // Only here: an MCP server keeps the environment its caller gave it.
    gitdesktop_lib::forget_the_callers_repository();
    gitdesktop_lib::leave_the_chosen_folder(&parsed);
    gitdesktop_lib::run()
}
