//! Live agent sessions: Rust owns the process, the turn queue, the log and the checkpoints,
//! and the page is a projection of them that can close and reopen at any time.

mod acp;
mod actor;
mod artifacts;
pub(crate) mod asks_text;
pub(crate) mod checkpoint;
mod claude;
mod codex;
pub(crate) mod commands;
mod contract;
mod digest;
pub(crate) mod door;
mod driver;
#[cfg(test)]
mod fake;
mod goal;
mod ignored;
mod import;
pub(crate) mod launch;
mod lock;
mod log;
pub(crate) mod manager;
mod mcp_resolve;
pub(crate) mod names;
mod old_links;
mod one_shot;
mod opencode;
pub(crate) mod places;
mod process;
mod prompts;
mod proposed;
mod redact;
mod rest;
mod schedule;
mod shown;
mod stamps;

pub(crate) use contract::JoinOf;

/// Commits a turn's work as the engine does, on whichever branch the folder is, for the tests of
/// the git layer. `None` = there was nothing to commit.
#[cfg(test)]
pub(crate) async fn commit_turn(
    state: &crate::state::AppState,
    worktree: &str,
    subject: &str,
) -> crate::error::AppResult<Option<String>> {
    use contract::{Checkpoint, NoCheckpoint};
    let on = crate::git::branches::current_branch_name(worktree).await?;
    let branch = on.expect("a branch");
    let known = checkpoint::worktree_head(worktree).await?;
    let of = checkpoint::Logged::plain(worktree, &branch, "s1", &known);
    let taken = checkpoint::commit_worktree(state, &of, &known, subject).await;
    match taken.checkpoint {
        Checkpoint::Commit { hash, .. } => Ok(Some(hash)),
        Checkpoint::None {
            reason: NoCheckpoint::NoChanges,
            ..
        } => Ok(None),
        other => Err(crate::error::AppError::Command(format!("{other:?}"))),
    }
}
