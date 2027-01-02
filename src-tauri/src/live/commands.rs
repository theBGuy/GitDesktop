//! The `agent_session_*` and `agent_schedule_*` Tauri commands: each hands its arguments to the manager. Their names
//! are those `src/features/agent/api.ts` calls them by.

use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;

use super::actor::Page;
use super::contract::{
    Access, Agent, Attachment, BranchDone, BranchWish, Capabilities, ConfigurePatch,
    ConfigureResult, Delivery, ForkInput, Isolation, NewSchedule, NewSession, NewWorkspace, Prompt,
    QueueOp, Replied, Reply, ScheduleOp, Seen, Sent, SessionCommits, Snapshot, ToldGone,
};
use super::ignored::{Ignored, Told};
use super::manager::{DiscardOutcome, LiveHost, Manager, Source};
use crate::error::{AppError, AppResult};

type Sessions<'a> = State<'a, Manager<LiveHost>>;

struct ChannelPage(Channel<InvokeResponseBody>);

impl Page for ChannelPage {
    fn send(&self, json: String) -> bool {
        self.0.send(InvokeResponseBody::Json(json)).is_ok()
    }
}

/// The webview gives every channel an id of its own, so it names the page's side of a session.
fn page_of(channel: &Channel<InvokeResponseBody>) -> u64 {
    u64::from(channel.id())
}

// Boxed, since the invoke handler builds a command's future on the UI thread's stack.

#[tauri::command]
pub async fn agent_sessions_watch(
    sessions: Sessions<'_>,
    channel: Channel<InvokeResponseBody>,
) -> AppResult<()> {
    Box::pin(sessions.watch(Box::new(ChannelPage(channel)))).await
}

#[tauri::command]
pub async fn agent_sessions_search(sessions: Sessions<'_>, text: String) -> AppResult<Vec<String>> {
    Box::pin(sessions.search(&text)).await
}

#[tauri::command]
pub async fn agent_session_open(
    sessions: Sessions<'_>,
    id: String,
    channel: Channel<InvokeResponseBody>,
) -> AppResult<Snapshot> {
    let page = page_of(&channel);
    Box::pin(sessions.open(&id, page, Box::new(ChannelPage(channel)))).await
}

/// Async for the runtime it counts on.
#[tauri::command]
pub async fn agent_session_recount(sessions: Sessions<'_>, id: String) -> AppResult<()> {
    sessions.recount(&id);
    Ok(())
}

#[tauri::command]
pub async fn agent_session_close(
    sessions: Sessions<'_>,
    id: String,
    channel: Channel<InvokeResponseBody>,
) -> AppResult<()> {
    sessions.close(&id, page_of(&channel)).await;
    Ok(())
}

#[tauri::command]
pub async fn agent_session_create(sessions: Sessions<'_>, input: NewSession) -> AppResult<String> {
    Box::pin(sessions.create(input)).await
}

#[tauri::command]
pub async fn agent_session_send(
    sessions: Sessions<'_>,
    id: String,
    prompt: Prompt,
    delivery: Delivery,
    draft_id: Option<String>,
) -> AppResult<Sent> {
    Box::pin(sessions.send(&id, prompt, delivery, draft_id)).await
}

#[tauri::command]
pub async fn agent_session_queue(sessions: Sessions<'_>, id: String, op: QueueOp) -> AppResult<()> {
    Box::pin(sessions.queue(&id, op)).await
}

#[tauri::command]
pub async fn agent_session_stop(sessions: Sessions<'_>, id: String) -> AppResult<()> {
    Box::pin(sessions.stop(&id)).await
}

#[tauri::command]
pub async fn agent_session_stop_item(
    sessions: Sessions<'_>,
    id: String,
    item_id: String,
) -> AppResult<()> {
    Box::pin(sessions.stop_item(&id, item_id)).await
}

#[tauri::command]
pub async fn agent_session_continue(sessions: Sessions<'_>, id: String) -> AppResult<()> {
    Box::pin(sessions.go_on(&id)).await
}

#[tauri::command]
pub async fn agent_session_reply(
    sessions: Sessions<'_>,
    id: String,
    request_id: String,
    reply: Reply,
) -> AppResult<Replied> {
    Box::pin(sessions.reply(&id, request_id, reply)).await
}

#[tauri::command]
pub async fn agent_session_configure(
    sessions: Sessions<'_>,
    id: String,
    patch: ConfigurePatch,
) -> AppResult<ConfigureResult> {
    Box::pin(sessions.configure(&id, patch)).await
}

#[tauri::command]
pub async fn agent_session_start_editing(
    sessions: Sessions<'_>,
    id: String,
    workspace: NewWorkspace,
    agent: Option<Agent>,
) -> AppResult<()> {
    Box::pin(sessions.start_editing(&id, workspace, agent)).await
}

/// `turn_id` = the last turn that stays; `None` keeps none.
#[tauri::command]
pub async fn agent_session_rewind(
    sessions: Sessions<'_>,
    id: String,
    turn_id: Option<String>,
    restore_files: bool,
) -> AppResult<()> {
    Box::pin(sessions.rewind(&id, turn_id, restore_files)).await
}

#[tauri::command]
pub async fn agent_session_fork(sessions: Sessions<'_>, input: ForkInput) -> AppResult<String> {
    Box::pin(sessions.fork(input)).await
}

/// `told` = the ignored files that the user was told of; without it nobody looks for others.
#[tauri::command]
pub async fn agent_session_keep(
    sessions: Sessions<'_>,
    id: String,
    how: BranchWish,
    told: Option<Told>,
) -> AppResult<BranchDone> {
    Box::pin(sessions.keep_as(&id, how, told)).await
}

/// Names the session's branch and makes one of its commits while the session stays as it is.
#[tauri::command]
pub async fn agent_session_branch(
    sessions: Sessions<'_>,
    id: String,
    how: BranchWish,
) -> AppResult<BranchDone> {
    Box::pin(sessions.branch(&id, how)).await
}

#[tauri::command]
pub async fn agent_session_commits(
    sessions: Sessions<'_>,
    id: String,
) -> AppResult<SessionCommits> {
    Box::pin(sessions.commits(&id)).await
}

/// The name of the session's branch now, wherever it was renamed.
#[tauri::command]
pub async fn agent_session_find_branch(sessions: Sessions<'_>, id: String) -> AppResult<String> {
    Box::pin(sessions.find_branch(&id)).await
}

/// `seen` = how far the session was, and `told` = what the user was told that goes with its
/// folder. When either isn't so any more nothing is deleted; without one it isn't compared.
#[tauri::command]
pub async fn agent_session_discard(
    sessions: Sessions<'_>,
    id: String,
    seen: Option<Seen>,
    told: Option<ToldGone>,
) -> AppResult<Option<DiscardOutcome>> {
    Box::pin(sessions.discard(&id, seen, told)).await
}

/// What Keep and Discard would delete although no commit has it and nobody was told.
#[tauri::command]
pub async fn agent_session_ignored(sessions: Sessions<'_>, id: String) -> AppResult<Ignored> {
    Box::pin(sessions.ignored(&id)).await
}

/// The refusal of a Keep or Discard while another worktree would go with the session's own.
#[tauri::command]
pub async fn agent_session_nested_refusal(
    sessions: Sessions<'_>,
    id: String,
) -> AppResult<Option<AppError>> {
    Box::pin(sessions.nested_refusal(&id)).await
}

#[tauri::command]
pub async fn agent_session_resume(sessions: Sessions<'_>, id: String) -> AppResult<()> {
    Box::pin(sessions.resume(&id)).await
}

/// Where what the agent had in the place of its folder's `.git` is now; [] = nowhere.
#[tauri::command]
pub async fn agent_session_set_aside(sessions: Sessions<'_>, id: String) -> AppResult<Vec<String>> {
    Box::pin(sessions.set_aside(&id)).await
}

#[tauri::command]
pub async fn agent_session_remove(sessions: Sessions<'_>, id: String) -> AppResult<()> {
    Box::pin(sessions.remove(&id)).await
}

#[tauri::command]
pub async fn agent_session_has_work(sessions: Sessions<'_>, id: String) -> AppResult<bool> {
    Box::pin(sessions.has_work(&id)).await
}

#[tauri::command]
pub async fn agent_sessions_relocate(
    sessions: Sessions<'_>,
    from: String,
    to: String,
) -> AppResult<Vec<String>> {
    Box::pin(sessions.relocate(&from, &to)).await
}

/// Answers the new schedule's id.
#[tauri::command]
pub async fn agent_schedule_create(
    sessions: Sessions<'_>,
    input: NewSchedule,
) -> AppResult<String> {
    Box::pin(sessions.schedule(input)).await
}

/// `RunNow` answers once its session has begun, or why it couldn't.
#[tauri::command]
pub async fn agent_schedule_change(
    sessions: Sessions<'_>,
    id: String,
    op: ScheduleOp,
) -> AppResult<()> {
    Box::pin(sessions.change_schedule(&id, op)).await
}

/// Either `path` or `bytes`.
#[tauri::command]
pub async fn agent_attachment_add(
    sessions: Sessions<'_>,
    draft_id: String,
    name: String,
    path: Option<String>,
    bytes: Option<Vec<u8>>,
) -> AppResult<Attachment> {
    let source = match (path, bytes) {
        (Some(path), None) => Source::Path(path),
        (None, Some(bytes)) => Source::Bytes(bytes),
        _ => {
            let why = "An attachment is either a file or its bytes.";
            return Err(AppError::InvalidArgument(why.into()));
        }
    };
    Box::pin(sessions.attach(&draft_id, name, source)).await
}

#[tauri::command]
pub async fn agent_sessions_capabilities(
    agent: Agent,
    isolation: Isolation,
    access: Access,
) -> AppResult<Capabilities> {
    Box::pin(super::launch::preview_for_page(agent, isolation, access)).await
}

/// Before an update replaces the app. `agent_sessions_reopen` takes it back.
#[tauri::command]
pub async fn agent_sessions_shutdown(sessions: Sessions<'_>) -> AppResult<()> {
    Box::pin(sessions.shutdown()).await;
    Ok(())
}

#[tauri::command]
pub async fn agent_sessions_reopen(sessions: Sessions<'_>) -> AppResult<()> {
    sessions.reopen();
    Ok(())
}
