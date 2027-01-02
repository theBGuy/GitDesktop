mod agent;
mod agent_sandbox;
mod agy;
mod app_data_stores;
mod app_menu;
mod app_store;
mod attachments;
mod automation_claims;
mod dependabot;
mod error;
#[cfg(any(target_os = "macos", test))]
mod finder_service;
mod folder_menu;
mod forge;
mod fsops;
mod funding;
mod git;
mod github;
mod github_link;
mod github_links;
mod health;
mod hooks;
mod hosted_image;
mod image_sniff;
// Dev-only, like the cold-start mode it serves: gated so release builds carry no
// unused reader (and no dead_code warning for it).
#[cfg(debug_assertions)]
mod instance_id;
mod instructions;
mod jira_field_maps;
mod jira_links;
mod launch;
pub mod launch_args;
mod link_preview;
mod live;
mod local_issues;
mod local_prs;
mod mcp;
mod mcp_launcher;
mod mcp_server;
mod nav_guard;
mod notification_clicks;
mod opencode2;
mod oplog;
mod path_launcher;
mod proc_tree;
mod pty;
mod repo_programs;
mod research;
mod review_notes;
mod secrets;
mod sessions;
#[cfg(test)]
mod source_scan;
mod state;
mod store_lock;
mod store_lock_commands;
mod terminal_command;
// The gitdesktop-cli bin is what runs it; a plain `cargo test` skips that bin.
#[cfg(all(test, windows))]
#[allow(dead_code)]
mod terminal_launcher;
#[cfg(test)]
mod test_exec;
#[cfg(all(test, windows))]
mod test_junction;
mod tray;

use state::AppState;

#[cfg(windows)]
pub use folder_menu::{add_to_folder_menus, take_out_of_folder_menus};
#[cfg(windows)]
pub use github_links::give_links_back;
pub use launch::{
    answer_terminal, forget_the_callers_repository, leave_the_appimage_mount,
    leave_the_chosen_folder,
};
pub use mcp_server::agents::{is_helper_start, run_agents_server};
pub use mcp_server::run_mcp_server;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    agent::no_error_windows();
    let builder = tauri::Builder::default();
    // Single-instance lock, release builds only: a second launch defers to the
    // running instance, whose callback brings the window back (incl. restoring
    // it from the tray) instead of starting a duplicate — two instances each
    // running automations double-post (duplicate-AI-review incident, 2026-07-10;
    // the store plugin caches app-data per process, so instances can't dedup
    // through the store). Dev is exempt on purpose: the lock keys on the shared
    // `com.thebguy.gitdesktop` identifier, and dev+prod / two dev builds
    // (parallel-worktree testing) must keep coexisting. Keep this the FIRST
    // plugin registered so the check runs before any other init. The callback also
    // takes the second launch's arguments and folder, which may name a repository to
    // open or clone.
    #[cfg(all(desktop, not(debug_assertions)))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(launch::hand_off));
    // Interpolating the id straight into JS source is safe only because
    // `instance_id::read` enforces `[a-z0-9-]{1,32}`. The leading newline keeps us
    // off the upstream invoke script's trailing newline for statement separation.
    // This script runs before any page script, so the frontend reads the global
    // synchronously at module scope.
    #[cfg(debug_assertions)]
    let builder = match instance_id::read() {
        Some(id) => builder.append_invoke_initialization_script(format!(
            "\nwindow.__GD_INSTANCE_ID__ = \"{id}\";"
        )),
        None => builder,
    };
    // The frontend calls it on Windows only (src/lib/clipboard.ts).
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_clipboard_manager::init());
    let window_state =
        tauri_plugin_window_state::Builder::default().with_state_flags(tray::WINDOW_STATE_FLAGS);
    // tray.rs saves through the plugin, so to the same file.
    #[cfg(debug_assertions)]
    let window_state = match instance_id::read() {
        Some(id) => window_state.with_filename(instance_id::window_state_file(&id)),
        None => window_state,
    };
    let builder = app_data_stores::register(builder);
    builder
        .plugin(nav_guard::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        // Remembers the window's position, size, and maximized state across
        // launches (and validates saved coords against the current monitors, so
        // an unplugged display can't strand the window off-screen). We persist
        // GEOMETRY only — not visibility: the tray logic owns whether the window is
        // shown, and a saved "hidden" would reopen it invisible. The saves themselves
        // are driven from tray.rs — debounced on move/resize, plus one on close/quit —
        // because the plugin's own save-on-exit can't be relied on: `tauri dev` is
        // usually killed rather than cleanly exited, and close-to-tray isn't a real
        // close.
        .plugin(window_state.build())
        .setup(|app| {
            // Tauri keeps the first `Env` managed and drops its own full one. If that
            // order ever changes, a relaunch would repeat this launch's request.
            debug_assert!(tauri::Manager::env(app).args_os.len() <= 1);
            // Desktop-only auto-updater (GitHub Releases). No-op on mobile.
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                tray::setup_tray(app.handle())?;
                tray::raise_on_notification_click(app.handle());
                notification_clicks::start(app.handle());
                tray::init_window_title(app.handle());
                // macOS-only: the menu bar is always present there, so it needs a
                // real File menu. Other platforms reach the same actions through
                // the in-window repo dropdown.
                #[cfg(target_os = "macos")]
                app_menu::setup_app_menu(app.handle())?;
                // In a development build there is no bundle that Finder could read it from.
                #[cfg(all(target_os = "macos", not(debug_assertions)))]
                finder_service::offer(app.handle());
                // On Windows, keep the managed MCP launcher copy fresh after an
                // update — but only if it already exists (lazy: never-used ⇒
                // never copied). Fire-and-forget so startup never blocks on the
                // ~50MB copy; a stale copy still serves running sessions. The
                // terminal command's launcher and record get the same care.
                #[cfg(windows)]
                {
                    let app = app.handle().clone();
                    let version = app.package_info().version.to_string();
                    tauri::async_runtime::spawn_blocking(move || {
                        mcp_launcher::refresh_if_present(&version);
                        terminal_command::refresh_if_present(&app);
                    });
                }
                // Our own entries, for GitHub's links and in the folder menus, name this
                // program, which may have moved.
                {
                    let app = app.handle().clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        github_links::refresh_if_on(&app);
                        folder_menu::refresh_if_on(&app);
                    });
                }
                // Delete the npm cache that containers no longer mount. Fire-and-forget: it can
                // hold hundreds of megabytes.
                {
                    let app = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        agent_sandbox::forget_shared_npm_cache(&app).await;
                    });
                }
                // Sweep leaked empty `gd-review-*` worktree husks from %TEMP%
                // (a Windows handle race can leave one behind; see
                // `git::compare::sweep_review_worktree_husks`). Plain fs op —
                // harmless everywhere, so not cfg(windows)-gated; fire-and-forget
                // so startup never blocks on it.
                tauri::async_runtime::spawn_blocking(|| {
                    git::compare::sweep_review_worktree_husks();
                });
                // Reclaim persistent review worktrees a week idle (see
                // `git::compare::sweep_stale_persistent_review_worktrees`) — their
                // only lifecycle. Same fire-and-forget shape: plain fs work, and a
                // live review's claim keeps its own checkout out of the sweep.
                tauri::async_runtime::spawn_blocking(|| {
                    git::compare::sweep_stale_persistent_review_worktrees();
                });
                // Remove image-staging sessions a day idle. Startup only, never at exit:
                // a second instance's drafts may still point at their folders. Its root and
                // the whitespace diff's live in the per-user cache dir; unresolved, both
                // refuse instead.
                match tauri::Manager::path(app).app_cache_dir() {
                    Ok(cache) => {
                        attachments::init_root(&cache);
                        forge::pr_content::init_whitespace_root(&cache);
                    }
                    Err(e) => {
                        eprintln!("gitdesktop: image staging and whitespace diffs unavailable: {e}")
                    }
                }
                tauri::async_runtime::spawn_blocking(attachments::sweep_stale_sessions);
                // Capture the login shell's PATH for children spawned through
                // sanitize_child_env (a Finder/Dock launch inherits launchd's minimal
                // one). Fire-and-forget: most spawns use the inherited PATH until it
                // lands; agent spawns briefly wait for an executing capture.
                #[cfg(not(windows))]
                tauri::async_runtime::spawn(async {
                    agent::prime_shell_path().await;
                });
            }
            // Before any command can run git on a container session's folder.
            if let Some(data) = git::container_worktree::base_dir() {
                let rest = sessions::count_container_sessions(&data);
                tauri::async_runtime::spawn_blocking(rest);
            }
            // Before any command runs. It reads and starts nothing until the page asks.
            let sessions = live::manager::Manager::of_app(app.handle())?;
            tauri::Manager::manage(app, sessions);
            Ok(())
        })
        .on_window_event(tray::handle_window_event)
        .manage(AppState::default())
        .manage(launch::LaunchSlot::for_this_start())
        // Tauri's relaunch and the updater's installer both start the app again with
        // these arguments, so a request typed once or a folder chosen in a menu would come
        // back after an update.
        .manage(launch::without_arguments(tauri::Env::default()))
        .manage(pty::PtyState::default())
        .manage(store_lock_commands::StoreLockState::default())
        .manage(notification_clicks::NotificationClicks::default())
        .invoke_handler(tauri::generate_handler![
            live::commands::agent_sessions_watch,
            live::commands::agent_sessions_search,
            live::commands::agent_session_open,
            live::commands::agent_session_recount,
            live::commands::agent_session_close,
            live::commands::agent_session_create,
            live::commands::agent_session_send,
            live::commands::agent_session_queue,
            live::commands::agent_session_stop,
            live::commands::agent_session_stop_item,
            live::commands::agent_session_continue,
            live::commands::agent_session_reply,
            live::commands::agent_session_configure,
            live::commands::agent_session_start_editing,
            live::commands::agent_session_rewind,
            live::commands::agent_session_fork,
            live::commands::agent_session_keep,
            live::commands::agent_session_branch,
            live::commands::agent_session_commits,
            live::commands::agent_session_find_branch,
            live::commands::agent_session_discard,
            live::commands::agent_session_ignored,
            live::commands::agent_session_nested_refusal,
            live::commands::agent_session_resume,
            live::commands::agent_session_set_aside,
            live::commands::agent_session_remove,
            live::commands::agent_session_has_work,
            live::commands::agent_sessions_relocate,
            live::commands::agent_schedule_create,
            live::commands::agent_schedule_change,
            live::commands::agent_attachment_add,
            live::commands::agent_sessions_capabilities,
            live::commands::agent_sessions_shutdown,
            live::commands::agent_sessions_reopen,
            git::repo::check_git_installed,
            git::repo::validate_repo,
            git::repo::path_is_dir,
            git::repo::clone_repo,
            git::repo::create_repo,
            git::repo::check_new_repository,
            git::init_folder::git_check_folder,
            git::init_folder::git_init_folder,
            git::init_folder::git_commit_identity,
            git::repo::git_repo_owners,
            git::repo::repo_origin_path,
            git::repo::git_repo_identity,
            git::status::git_status,
            git::branches::git_branches,
            git::branches::git_remote_branches,
            git::branches::git_checkout_branch,
            git::branches::git_checkout_remote_branch,
            git::autostash::git_pull_autostash,
            git::pull_guard::git_pull_rebase_decided_autostash,
            git::autostash::git_merge_autostash,
            git::autostash::git_rebase_autostash,
            git::autostash::git_rebase_onto_autostash,
            git::autostash::git_switch_autostash,
            git::branches::git_create_branch,
            git::branches::git_rename_branch,
            git::branches::git_remote_rename_check,
            git::branches::git_rename_branch_remote,
            git::branches::git_delete_branch,
            git::branches::git_delete_remote_branch,
            git::branches::git_default_branch,
            git::branches::git_branch_divergence,
            git::branches::git_branch_merge_states,
            git::branches::git_branch_rewrite_status,
            git::branches::git_branch_reset_to_upstream,
            git::branches::git_set_branch_archived,
            git::branches::git_set_branch_keep_local,
            git::branches::git_set_branch_session,
            git::branches::git_update_branch_from,
            git::branches::git_fast_forward_behind,
            git::branches::commit_on_remote,
            git::branches::commit_remotes,
            git::branches::git_unpushed_count,
            git::diff::git_diff_file,
            git::diff::git_staged_diff,
            git::diff::git_working_line_stats,
            git::diff::git_apply_patch,
            git::diff::git_apply_partial,
            git::diff::git_file_base64,
            git::blob_sizes::git_blob_sizes,
            github::blob_sizes::github_blob_sizes,
            git::stage::git_stage,
            git::stage::git_unstage,
            git::commit::git_commit,
            git::commit::git_commit_authors,
            git::commit::git_user_identity,
            git::commit::git_local_identity,
            git::commit::git_set_local_identity,
            git::commit::git_global_identity,
            git::commit::git_set_global_identity,
            git::commit::git_global_default_branch,
            git::commit::git_set_global_default_branch,
            git::config::git_global_autocrlf,
            git::config::git_set_global_autocrlf,
            git::commit::git_undo_commit,
            git::commit::git_commit_records_parent,
            git::commit::git_recent_commits,
            git::history::git_log,
            git::history::git_find_commits_by_prefix,
            git::history::git_file_log,
            git::history::git_blame,
            git::history::git_commit_details,
            git::history::git_commit_parents,
            git::history::git_commit_files,
            git::history::git_commit_file_diff,
            git::history::git_commit_diff,
            git::history::git_refs_stamp,
            git::ops::git_discard_untracked_lines,
            git::ops::git_reset,
            git::worktree::git_worktree_list,
            git::worktree::git_worktree_list_user,
            git::worktree::git_worktree_add_user,
            git::worktree::git_worktree_move,
            git::worktree::git_worktree_lock,
            git::worktree::git_worktree_unlock,
            git::worktree::git_worktree_repair,
            git::worktree::git_worktree_remove,
            git::worktree::git_worktree_remove_refusal,
            git::worktree::git_worktree_nested_refusal,
            git::worktree::git_worktree_prune,
            git::promote_marker::git_promote_begin,
            git::promote_marker::git_promote_touch,
            git::promote_marker::git_promote_end,
            agent_sandbox::agent_container_detect,
            agent_sandbox::agent_container_prepare,
            agent_sandbox::agent_custom_image_status,
            agent_sandbox::agent_build_custom_image,
            agent_sandbox::agent_scaffold_custom_dockerfile,
            agent_sandbox::agent_open_container_shell,
            agent_sandbox::agent_test_container_running,
            agent_sandbox::agent_stop_test_container,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
            pty::pty_close_all,
            pty::detect_interpreters,
            pty::resolve_task_interpreter,
            pty::resolve_task_script,
            pty::task_open_terminal,
            git::ops::git_checkout_commit,
            git::ops::git_revert,
            git::ops::git_cherry_pick,
            git::ops::git_cherry_pick_onto,
            git::ops::git_rewrite_commits,
            git::ops::git_rebase_edit,
            git::ops::git_unpushed_messages,
            git::ops::git_amend_commit_dates,
            git::ops::git_tag,
            git::ops::git_push_tag,
            git::ops::git_delete_tag,
            git::ops::git_list_tags,
            git::ops::git_discard_all,
            git::ops::git_discard_paths,
            git::ops::git_stash_all,
            git::ops::git_stash_paths,
            git::ops::git_untrack,
            git::ops::git_list_tracked,
            git::ops::git_list_untracked,
            git::ops::git_ignored_files,
            git::ops::git_force_add,
            git::ops::git_unignore_rules,
            git::ops::git_replace_file_lines,
            git::ops::git_stash_pop,
            git::ops::git_stash_count,
            git::ops::git_stash_list,
            git::ops::git_stash_files,
            git::ops::git_stash_file_diff,
            git::ops::git_stash_apply,
            git::ops::git_stash_drop,
            git::autostash::git_drop_stash_by_sha,
            git::ops::git_orphaned_stashes,
            git::ops::git_orphaned_stash_files,
            git::ops::git_orphaned_stash_file_diff,
            git::ops::git_restore_orphaned,
            oplog::git_oplog_list,
            oplog::git_oplog_check,
            oplog::git_oplog_dismiss,
            review_notes::review_notes_set_branch,
            review_notes::review_notes_delete_branch,
            review_notes::review_notes_get_branch,
            review_notes::review_notes_relocate,
            store_lock_commands::app_store_lock_acquire,
            store_lock_commands::app_store_lock_release,
            app_data_stores::app_store_set_aside,
            app_data_stores::app_store_save,
            automation_claims::claim_automation_run,
            automation_claims::release_automation_claim,
            automation_claims::touch_automation_claim,
            git::ops::git_merge,
            git::ops::git_merge_preview,
            git::ops::git_merge_ancestry,
            git::ops::git_rebase,
            git::ops::git_rebase_onto,
            git::ops::git_op_state,
            git::ops::git_op_abort,
            git::abort_losses::git_op_abort_losses,
            git::ops::git_op_continue,
            git::ops::git_merge_local_pr,
            git::ops::git_local_pr_head_tip,
            git::ops::git_finish_local_pr_merge,
            git::ops::git_abort_local_pr_merge,
            git::ops::git_update_local_pr_head,
            git::ops::git_finish_local_pr_update,
            git::ops::git_discard_local_pr_update,
            git::ops::git_close_abandoned_local_pr_updates,
            git::ops::git_cleanup_orphaned_resolve_worktrees,
            git::ops::git_merge_remote_pr,
            git::ops::git_finish_remote_pr_resolve,
            git::ops::git_abort_remote_pr_resolve,
            git::ops::git_find_remote_pr_resolve,
            git::ops::git_conflict_preview,
            git::content_merged::git_content_check_base,
            git::content_merged::git_branch_content_merged,
            git::ai_ignore::git_filter_ai_ignored,
            git::ai_ignore::git_ai_ignore_verdicts,
            git::conflict::git_conflict_sides,
            git::conflict::git_conflict_marker_scan,
            git::conflict::git_resolve_conflict,
            git::conflict::git_checkout_conflict_side,
            git::conflict::git_diff_contents,
            git::stats::git_repo_stats,
            git::stats::git_branch_stats,
            git::stats::git_contributor_activity,
            git::stats::git_commit_activity,
            git::stats::git_code_frequency,
            git::stats::git_punch_card,
            git::compare::git_compare_branches,
            git::compare::git_branch_ahead,
            git::compare::git_branch_ahead_count,
            git::compare::git_branch_diff_files,
            git::compare::git_branch_file_diff,
            git::compare::git_merge_base,
            git::compare::git_range_files,
            git::compare::git_range_file_diff,
            git::commit_range::git_commit_range,
            git::compare::git_objects_present,
            git::compare::git_branch_diff,
            git::compare::git_diff_between_refs,
            git::compare::git_grep_at_ref,
            git::todos::git_todo_scan,
            git::compare::git_fetch_objects,
            git::compare::git_branch_tips,
            git::compare::git_review_worktree,
            git::compare::git_remove_worktree,
            forge::forge_status,
            forge::background::forge_background_statuses,
            forge::forge_bb_set_account,
            forge::forge_bb_clear_account,
            forge::forge_bb_account,
            forge::forge_bb_step_logs,
            forge::session::forge_session_health,
            forge::session::forge_accounts_health,
            forge::session::forge_reconnect,
            forge::session::forge_reconnect_cancel,
            forge::jira_set_account,
            forge::jira_set_account_from_bitbucket,
            forge::jira_account,
            forge::jira_clear_account,
            forge::jira_validate,
            forge::jira_project_search,
            forge::jira_issue_list,
            forge::jira_issue_view,
            forge::jira_issue_comment,
            forge::jira_issue_transition,
            forge::jira_issue_transitions,
            forge::jira_issue_transition_to,
            forge::jira_issue_create,
            forge::jira_issue_types,
            forge::jira_issue_assign,
            forge::jira_user_search,
            forge::jira_permissions,
            forge::jira_priorities,
            forge::jira_labels,
            forge::jira_issue_set_due_date,
            forge::jira_issue_set_priority,
            forge::jira_issue_set_labels,
            forge::jira_comment_edit,
            forge::jira_comment_delete,
            forge::jira_issue_set_original_estimate,
            forge::jira_issue_set_remaining_estimate,
            forge::jira_worklog_add,
            forge::jira_worklog_update,
            forge::jira_worklog_delete,
            forge::forge_list_repos,
            forge::forge_owned_namespaces,
            forge::forge_my_work,
            forge::forge_my_work_reviews,
            forge::forge_my_teams,
            forge::forge_my_work_sources,
            forge::forge_pr_head_ref,
            forge::forge_clone,
            forge::forge_repo_clone_url,
            forge::forge_search_repos,
            forge::forge_fork_repo,
            forge::forge_star_repo,
            forge::forge_starred,
            forge::forge_repo_readme,
            forge::forge_provider_features,
            forge::forge_pr_list,
            forge::forge_pr_list_page,
            forge::forge_pr_list_ci,
            forge::forge_pr_poll,
            forge::forge_prs_for_branch,
            forge::forge_prs_on_remote_branch,
            forge::forge_pr_view,
            forge::forge_pr_mergeability,
            forge::forge_pr_list_mergeability,
            forge::forge_pr_review_state,
            forge::forge_pr_timeline,
            forge::forge_issue_timeline,
            forge::forge_pr_diff,
            forge::forge_pr_commit_diff,
            forge::pr_content::forge_pr_content_revs,
            forge::pr_content::forge_pr_diff_at,
            forge::pr_content::forge_pr_head_proof,
            forge::pr_content::forge_commit_first_parent,
            forge::pr_content::forge_file_at_sha,
            forge::pr_content::git_diff_bytes_ignoring_whitespace,
            forge::forge_commit_comments,
            forge::forge_commit_comment_create,
            forge::forge_commit_comment_edit,
            forge::forge_commit_comment_delete,
            forge::forge_pr_external_reviews,
            forge::forge_pr_review_threads,
            forge::forge_pr_thread_reply,
            forge::forge_pr_thread_create,
            forge::forge_pr_review_submit,
            forge::forge_pr_thread_resolve,
            forge::forge_issue_list,
            forge::forge_issue_list_page,
            forge::forge_issue_view,
            forge::forge_ci_run_list,
            forge::forge_ci_run_page,
            forge::forge_ci_run_view,
            forge::forge_ci_run_failed_logs,
            forge::forge_ci_job_logs,
            forge::forge_ci_run_rerun,
            forge::forge_ci_job_rerun,
            forge::forge_ci_run_cancel,
            forge::forge_ci_run_approve,
            forge::forge_detect_fork_pr_for_branch,
            forge::forge_ensure_fork_remote,
            forge::forge_ci_dispatch,
            forge::forge_release_list,
            forge::forge_release_view,
            forge::forge_release_create,
            forge::forge_release_save,
            forge::forge_release_sync_updater_notes,
            forge::forge_release_delete,
            forge::forge_release_upload_asset,
            forge::forge_release_delete_asset,
            forge::forge_issue_comment,
            attachments::attachment_stage,
            attachments::attachment_discard,
            forge::forge_issue_edit_comment,
            forge::forge_issue_delete_comment,
            forge::forge_issue_close,
            forge::forge_issue_reopen,
            forge::forge_issue_edit,
            forge::forge_issue_lock,
            forge::forge_issue_unlock,
            forge::forge_issue_transfer,
            forge::forge_issue_delete,
            forge::forge_repo_admin,
            forge::forge_repo_write_access,
            forge::forge_gl_repo_settings,
            forge::forge_gl_repo_settings_update,
            forge::forge_gl_members,
            forge::forge_gl_member_add,
            forge::forge_gl_member_update,
            forge::forge_gl_member_remove,
            forge::forge_gl_hooks,
            forge::forge_gl_hook_create,
            forge::forge_gl_hook_update,
            forge::forge_gl_hook_delete,
            forge::forge_gl_hook_test,
            forge::forge_gl_hook_events,
            forge::forge_gl_hook_resend,
            forge::forge_gl_variables,
            forge::forge_gl_variable_set,
            forge::forge_gl_variable_delete,
            forge::forge_gl_protected_branches,
            forge::forge_gl_protected_branch_create,
            forge::forge_gl_protected_branch_update,
            forge::forge_gl_protected_branch_delete,
            forge::forge_gl_member_projects,
            forge::forge_gl_mr_merge_state,
            forge::forge_gl_mr_auto_merge,
            forge::forge_gl_mr_cancel_auto_merge,
            forge::forge_gl_remove_fork_relationship,
            forge::forge_gl_ci_play_job,
            forge::forge_gl_pipeline_findings,
            forge::forge_bb_commit_findings,
            forge::forge_gl_issue_time_stats,
            forge::forge_gl_mr_time_stats,
            forge::forge_gl_issue_set_time_estimate,
            forge::forge_gl_issue_add_spent_time,
            forge::forge_gl_mr_set_time_estimate,
            forge::forge_gl_mr_add_spent_time,
            forge::forge_gl_issue_links,
            forge::forge_gl_issue_link,
            forge::forge_gl_issue_unlink,
            forge::forge_repo_rename,
            forge::forge_repo_set_archived,
            forge::forge_repo_set_visibility,
            forge::forge_repo_transfer,
            forge::forge_repo_delete,
            forge::forge_milestones,
            forge::forge_issue_set_milestone,
            forge::forge_gl_issue_set_confidential,
            forge::forge_gl_issue_set_due_date,
            forge::forge_issue_reactions,
            forge::forge_pr_reactions,
            forge::forge_add_reaction,
            forge::forge_remove_reaction,
            forge::forge_pr_comment,
            forge::forge_gitlab_review_token_status,
            forge::forge_gitlab_review_token_set,
            forge::forge_gitlab_review_token_clear,
            forge::forge_pr_edit_comment,
            forge::forge_pr_delete_comment,
            forge::forge_pr_edit_review_comment,
            forge::forge_pr_delete_review_comment,
            forge::forge_pr_close,
            forge::forge_pr_reopen,
            forge::forge_pr_edit,
            forge::forge_stack_create,
            forge::forge_stack_add,
            forge::forge_stack_dissolve,
            forge::forge_pr_approvals,
            forge::forge_pr_approve,
            forge::forge_pr_unapprove,
            forge::forge_pr_request_changes,
            forge::forge_pr_unrequest_changes,
            forge::forge_pr_set_draft,
            forge::forge_pr_set_reviewers,
            forge::forge_pr_reviewer_candidates,
            forge::forge_pr_merge,
            forge::forge_pr_merge_message_defaults,
            forge::forge_repo_labels,
            forge::forge_create_label,
            forge::forge_assignable_users,
            forge::forge_edit_labels,
            forge::forge_issue_set_assignees,
            forge::forge_mr_set_assignees,
            forge::forge_issue_create,
            forge::forge_pr_create,
            forge::forge_repo_url,
            forge::web_links::forge_web_remotes,
            forge::web_links::forge_web_link,
            forge::forge_fork_activity,
            forge::forge_fork_divergence,
            forge::forge_repo_star_status,
            forge::forge_repo_set_star,
            forge::forge_repo_visibility,
            forge::forge_publish_targets,
            forge::forge_publish_repo,
            forge::forge_gh_publish_owners,
            forge::forge_bb_workspaces,
            forge::forge_bb_repo_settings,
            forge::forge_bb_repo_settings_update,
            forge::forge_bb_default_reviewers,
            forge::forge_bb_default_reviewer_add,
            forge::forge_bb_default_reviewer_remove,
            forge::forge_bb_member_candidates,
            forge::forge_bb_branch_restrictions,
            forge::forge_bb_branch_restriction_create,
            forge::forge_bb_branch_restriction_update,
            forge::forge_bb_branch_restriction_delete,
            forge::forge_bb_pipelines_config,
            forge::forge_bb_pipelines_config_update,
            forge::forge_bb_pipeline_variables,
            forge::forge_bb_pipeline_variable_create,
            forge::forge_bb_pipeline_variable_update,
            forge::forge_bb_pipeline_variable_delete,
            forge::forge_bb_pipeline_schedules,
            forge::forge_bb_pipeline_schedule_create,
            forge::forge_bb_pipeline_schedule_set_enabled,
            forge::forge_bb_pipeline_schedule_delete,
            forge::forge_bb_hooks,
            forge::forge_bb_hook_create,
            forge::forge_bb_hook_update,
            forge::forge_bb_hook_delete,
            forge::forge_bb_pr_tasks,
            forge::forge_bb_pr_task_create,
            forge::forge_bb_pr_task_edit,
            forge::forge_bb_pr_task_set_state,
            forge::forge_bb_pr_task_delete,
            forge::forge_bb_custom_pipelines,
            forge::forge_bb_environments,
            github::pr::gh_accounts,
            github::pr::gh_switch_account,
            github::pr::gh_list_repos,
            github::pr::gh_pr_minimize_comment,
            github::pr::gh_pr_unminimize_comment,
            github::pr::gh_pr_discard_pending_review,
            github::pr::gh_pr_update_branch,
            github::pr::gh_pr_base_divergence,
            github::pr::gh_pr_checkout_worktree,
            git::pr_checkout::native_pr_checkout,
            git::pr_checkout::pr_checkout_plan,
            git::pr_checkout::native_pr_checkout_worktree,
            git::pr_checkout::pr_head_fetch,
            github::pr::gh_repo_fork,
            github::issue::gh_issue_types,
            github::issue::gh_issue_set_type,
            github::issue::gh_issue_pin,
            github::issue::gh_issue_unpin,
            github::issue::gh_issue_relations,
            github::issue::gh_issue_add_sub_issue,
            github::issue::gh_issue_remove_sub_issue,
            github::issue::gh_issue_dependencies,
            github::issue::gh_issue_set_dependency,
            github::issue::gh_issue_development,
            github::issue::gh_issue_create_linked_branch,
            github::issue::read_issue_templates,
            github::project::gh_projects_available,
            github::project::gh_item_projects,
            github::project::gh_edit_item_projects,
            github::project::gh_create_project,
            github::project::gh_update_project,
            github::project::gh_delete_project,
            github::project_item_edits::gh_search_board_candidates,
            github::project_item_edits::gh_add_draft_item,
            github::project_item_edits::gh_add_board_item,
            github::project_item_edits::gh_update_draft_item,
            github::project_item_edits::gh_convert_draft_item,
            github::project_item_edits::gh_archive_board_item,
            github::project_item_edits::gh_archive_board_items,
            github::project_item_edits::gh_unarchive_board_item,
            github::project_item_edits::gh_unarchive_board_items,
            github::project_item_edits::gh_remove_board_item,
            github::project_item_edits::gh_remove_board_items,
            github::project_item_edits::gh_set_item_position,
            github::project_item_edits::gh_add_issue_to_projects,
            github::project_fields::gh_item_field_values,
            github::project_fields::gh_project_fields,
            github::project_fields::gh_set_item_field_values,
            github::project_fields::gh_set_items_field_values,
            github::project_items::gh_project_items,
            github::project_views::gh_project_views,
            github::project_views::gh_create_view,
            github::project_views::gh_update_view,
            github::project_views::gh_delete_view,
            github::project_views::gh_duplicate_view,
            github::project_status_updates::gh_project_status_updates,
            github::project_status_updates::gh_create_project_status_update,
            github::project_status_updates::gh_update_project_status_update,
            github::project_status_updates::gh_delete_project_status_update,
            github::discussion::gh_discussion_categories,
            github::discussion::gh_discussion_list,
            github::discussion::gh_discussion_view,
            github::discussion::gh_discussion_create,
            github::discussion::gh_discussion_add_comment,
            github::discussion::gh_discussion_mark_answer,
            github::discussion::gh_discussion_unmark_answer,
            github::discussion::gh_discussion_update_comment,
            github::discussion::gh_discussion_delete_comment,
            github::discussion::gh_discussion_set_upvote,
            github::discussion::gh_discussion_reactions,
            github::discussion::gh_discussion_lock,
            github::discussion::gh_discussion_unlock,
            github::discussion::gh_discussion_close,
            github::discussion::gh_discussion_reopen,
            github::discussion::gh_discussion_delete,
            github::auth::gh_token_scopes,
            github::avatar::gh_bot_avatar,
            github::avatar::gh_commit_author_avatars,
            github::collaborators::gh_collaborators_list,
            github::collaborators::gh_collaborator_add,
            github::collaborators::gh_collaborator_remove,
            github::collaborators::gh_invitations_list,
            github::collaborators::gh_invitation_update,
            github::collaborators::gh_invitation_cancel,
            github::security::gh_security_get,
            github::security::gh_security_apply,
            github::security_findings::gh_dependabot_alerts,
            github::security_findings::gh_repo_advisories,
            github::security_findings::gh_code_scanning_alerts,
            github::security_findings::gh_secret_scanning_alerts,
            github::pages::gh_pages_get,
            github::pages::gh_pages_enable,
            github::pages::gh_pages_update,
            github::pages::gh_pages_disable,
            github::rulesets::gh_rulesets_list,
            github::rulesets::gh_ruleset_get,
            github::rulesets::gh_ruleset_create,
            github::rulesets::gh_ruleset_update,
            github::rulesets::gh_ruleset_delete,
            github::rulesets::gh_ruleset_set_enforcement,
            github::rulesets::gh_branch_required_checks,
            github::rulesets::gh_check_run_apps,
            github::secrets::gh_secrets_list,
            github::secrets::gh_secret_set,
            github::secrets::gh_secret_delete,
            github::secrets::gh_variables_list,
            github::secrets::gh_variable_set,
            github::secrets::gh_variable_delete,
            github::secrets::gh_environments_list,
            funding::funding_get,
            funding::funding_set,
            funding::funding_delete,
            research::research_save_report,
            dependabot::dependabot_get,
            dependabot::dependabot_set,
            dependabot::dependabot_delete,
            link_preview::fetch_link_preview,
            hosted_image::github_hosted_image,
            hosted_image::github_hosted_image_cancel,
            github::insights::gh_community_insights,
            github::insights::gh_repo_traffic,
            github::insights::gh_repo_dependencies,
            github::insights::gh_star_history_page,
            github::insights::gh_repo_stats,
            github::mcp_search::gh_github_mcp_search,
            github::repo_settings::gh_hooks_list,
            github::repo_settings::gh_hook_create,
            github::repo_settings::gh_hook_update,
            github::repo_settings::gh_hook_delete,
            github::repo_settings::gh_hook_ping,
            github::repo_settings::gh_hook_test,
            github::repo_settings::gh_hook_deliveries,
            github::repo_settings::gh_hook_delivery,
            github::repo_settings::gh_hook_redeliver,
            github::repo_settings::gh_repo_settings_get,
            github::repo_settings::gh_repo_settings_update,
            github::release::gh_release_generate_notes,
            github::release::gh_release_download_asset,
            github::pr::gh_branch_protections,
            github::actions::gh_workflow_list,
            github::actions::gh_workflow_dispatchable,
            github::actions::gh_runs_for_head,
            github::actions::gh_run_jobs,
            fsops::append_to_gitignore,
            fsops::read_text_file,
            fsops::delete_repo_folder,
            fsops::reveal_in_explorer,
            fsops::open_with_default,
            fsops::path_kind,
            fsops::committed_path_kind,
            fsops::open_nearest_folder,
            github_link::link_file,
            github_links::github_links_status,
            github_links::github_links_turn_on,
            github_links::github_links_turn_off,
            github_links::github_links_open_windows_settings,
            folder_menu::folder_menu_status,
            folder_menu::folder_menu_turn_on,
            folder_menu::folder_menu_turn_off,
            fsops::open_in_terminal,
            fsops::open_with_program,
            fsops::detect_editors,
            fsops::detect_terminals,
            launch::take_launch_request,
            mcp_launcher::mcp_launcher_path,
            path_launcher::path_launcher_status,
            path_launcher::path_launcher_install,
            path_launcher::path_launcher_remove,
            terminal_command::terminal_command_status,
            terminal_command::terminal_command_install,
            terminal_command::terminal_command_remove,
            git::remote::git_fetch,
            git::remote::git_fetch_remote,
            git::remote::git_remote_default_branch,
            git::remote::git_pull,
            git::pull_guard::git_pull_rebase_decided,
            git::remote::git_push,
            git::remote::git_remotes,
            git::remote::git_remote_url,
            git::remote::git_remote_push_url,
            git::remote::git_remote_set_url,
            git::remote::git_remote_add,
            git::remote::git_remote_remove,
            git::submodule::git_submodules,
            git::submodule::git_submodule_update,
            git::submodule::git_submodule_add,
            git::submodule::git_submodule_remove,
            git::submodule::git_submodule_set_url,
            git::submodule::git_submodule_set_branch,
            git::submodule::git_submodule_changes,
            git::submodule::git_submodule_conflict,
            git::submodule::git_accept_submodule_conflict_side,
            git::submodule::git_submodule_commits,
            git::submodule::git_submodule_refs,
            git::submodule::git_submodule_pick_plan,
            git::submodule::git_submodule_set_commit,
            git::submodule::git_submodule_fetch,
            secrets::set_secret,
            secrets::get_secret,
            secrets::delete_secret,
            secrets::secret_exists,
            secrets::set_mcp_secret,
            secrets::delete_mcp_secret,
            secrets::mcp_secret_exists,
            mcp::discover_mcp_servers,
            mcp::mcp_json_write,
            mcp::mcp_global_install,
            mcp::mcp_global_status,
            mcp::mcp_global_remove,
            instructions::read_repo_instructions,
            instructions::read_repo_ai_ignore,
            instructions::append_repo_ai_ignore,
            instructions::remove_repo_ai_ignore,
            instructions::read_repo_branch_rules,
            instructions::write_repo_branch_rules,
            instructions::read_repo_syntax,
            instructions::write_repo_syntax,
            instructions::read_agent_commands,
            hooks::git_hooks_list,
            hooks::git_hook_read,
            hooks::git_hook_write,
            hooks::git_hook_set_enabled,
            hooks::git_hook_delete,
            hooks::git_run_hook_manager,
            hooks::git_keep_local_hook_status,
            hooks::git_keep_local_hook_install,
            hooks::git_keep_local_hook_remove,
            agent::agent_detect,
            agent::agent_models,
            agent::agent_effort_levels,
            health::system_health,
            agent::agent_review,
            agent::agent_review_cancel,
            tray::set_close_to_tray,
            tray::set_parked_writes,
            tray::set_running_tasks,
            tray::quit_prompt_shown,
            tray::quit_prompt_closed,
            tray::quit_app,
            notification_clicks::os_notification_show,
            notification_clicks::os_notification_take_clicks,
            app_menu::set_recent_repos_menu,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            // Every exit route but the Windows update install ends here (that one
            // awaits `pty_close_all` first). It kills every terminal's live tree,
            // the kills within the 3 s budget (console disposal can run past it),
            // and refuses any later open. Blocking is fine: the loop is finishing.
            if let tauri::RunEvent::Exit = event {
                // Closes the agents' connections and waits for a commit that has begun. With no
                // session open it is over at once.
                let sessions =
                    tauri::Manager::state::<live::manager::Manager<live::manager::LiveHost>>(app);
                tauri::async_runtime::block_on(sessions.shutdown());
                pty::close_all(&tauri::Manager::state::<pty::PtyState>(app));
            }
            // A Dock click (or a Finder relaunch) on a close-to-tray-hidden window must
            // bring it back; show/unminimize/focus is harmless when it's already shown.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                tray::show_main_window(app);
            }
            // On a cold start this can come before `setup`. Last, since it moves the event.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = event {
                launch::open_links(app, &urls);
            }
        });
}
