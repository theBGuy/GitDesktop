// One typed wrapper per live-session command. Nothing else under src/features/agent calls
// `invoke` or builds a `Channel`.
import { Channel } from "@tauri-apps/api/core";
import type { BranchCleanup } from "@/lib/git/worktree";
import { type AppError, invoke } from "@/lib/tauri/invoke";
import type {
  Access,
  Agent,
  Attachment,
  BranchDone,
  BranchWish,
  Capabilities,
  ConfigurePatch,
  ConfigureResult,
  Delivery,
  ForkInput,
  Isolation,
  MessagePart,
  NewSchedule,
  NewSession,
  NewWorkspace,
  PageEvent,
  PageMessage,
  Prompt,
  QueueOp,
  Replied,
  Reply,
  ScheduleOp,
  Sent,
  SessionCommits,
  Snapshot,
  SummaryEvent,
} from "./contract";
import { createMessageJoiner, createSessionTransport } from "./transport";

/** Resolves once the backend took the channel; the `all` message arrives on the channel,
 *  before or after that. A new watch drops every subscriber this page had before, session
 *  channels included. */
export function watchSessions(
  onEvent: (event: SummaryEvent) => void,
): Promise<void> {
  const join = createMessageJoiner<SummaryEvent>();
  const channel = new Channel<SummaryEvent | MessagePart>();
  channel.onmessage = (message) => {
    const event = join(message);
    if (event) onEvent(event);
  };
  return invoke<void>("agent_sessions_watch", { channel });
}

export interface SessionChannel {
  opened: Promise<Snapshot>;
  /** Call once the snapshot is stored: the events held until now are replayed at once. */
  start(snapshot: Snapshot): void;
  /** Never rejects. Waits for the open to settle, since a close that overtakes it finds
   *  no subscriber and leaves the channel open for good. */
  close(): Promise<void>;
}

export function openSessionChannel(
  id: string,
  onEvent: (event: PageEvent) => void,
): SessionChannel {
  const transport = createSessionTransport({ onEvent });
  const channel = new Channel<PageMessage>();
  channel.onmessage = transport.receive;
  const opened = invoke<Snapshot>("agent_session_open", { id, channel });
  let closing: Promise<void> | null = null;

  async function close() {
    try {
      await opened;
    } catch {
      return;
    }
    try {
      await invoke<void>("agent_session_close", { id, channel });
    } catch (error) {
      console.error("[agent] closing a session channel failed", error);
    }
  }

  return {
    opened,
    start: transport.ready,
    close: () => {
      closing ??= close();
      return closing;
    },
  };
}

/** Has git count again what a turn left uncommitted. The watch brings the answer. */
export const recountSession = (id: string) =>
  invoke<void>("agent_session_recount", { id });

/** Session ids whose prompts or answers hold `text`, over every repository. */
export const searchSessions = (text: string) =>
  invoke<string[]>("agent_sessions_search", { text });

export const createSession = (input: NewSession) =>
  invoke<string>("agent_session_create", { input });

export const sendToSession = (
  id: string,
  prompt: Prompt,
  delivery: Delivery,
  draftId?: string,
) =>
  invoke<Sent>("agent_session_send", {
    id,
    prompt,
    delivery,
    draftId,
  });

export const changeQueue = (id: string, op: QueueOp) =>
  invoke<void>("agent_session_queue", { id, op });

export const stopSession = (id: string) =>
  invoke<void>("agent_session_stop", { id });

export const stopSessionItem = (id: string, itemId: string) =>
  invoke<void>("agent_session_stop_item", { id, itemId });

/** Starts a turn that picks up an interrupted one. */
export const continueSession = (id: string) =>
  invoke<void>("agent_session_continue", { id });

export const replyToRequest = (id: string, requestId: string, reply: Reply) =>
  invoke<Replied>("agent_session_reply", { id, requestId, reply });

export const configureSession = (id: string, patch: ConfigurePatch) =>
  invoke<ConfigureResult>("agent_session_configure", { id, patch });

/** Writes `<dir>/<slug>.md` into the repository, over a file of that name; answers its path
 *  from there. */
export const saveReport = (
  repoPath: string,
  dir: string,
  slug: string,
  content: string,
) => invoke<string>("research_save_report", { repoPath, dir, slug, content });

export const startEditingSession = (
  id: string,
  workspace: NewWorkspace,
  agent?: Agent,
) =>
  invoke<void>("agent_session_start_editing", {
    id,
    workspace,
    agent,
  });

/** Hides every turn after `turnId`; `null` hides them all. */
export const rewindSession = (
  id: string,
  turnId: string | null,
  restoreFiles: boolean,
) =>
  invoke<void>("agent_session_rewind", {
    id,
    turnId,
    restoreFiles,
  });

export const forkSession = (input: ForkInput) =>
  invoke<string>("agent_session_fork", { input });

/** What Git ignores in a session's folder. `more` counts those not named; `key` changes
 *  with any name, those too; a folder counts by its name alone. "" without any. */
export interface IgnoredFiles {
  names: string[];
  more: number;
  key: string;
}

/** What the user was told of an earlier look. */
export type ToldIgnored = Omit<IgnoredFiles, "more">;

/** Keeps the session, with its branch as `how` wants it. `told` = the ignored files the
 *  question was about; left out when nobody could look. Others than those refuse with
 *  `ignoredLeft`; the branch can have its name and its one commit by then. */
export const keepSessionAs = (
  id: string,
  how: BranchWish,
  told?: ToldIgnored,
) => invoke<BranchDone>("agent_session_keep", { id, how, told });

/** Names the branch and joins its commits while the session stays as it is. An empty wish
 *  commits what is left over and finds the branch; a kept session takes only a name. */
export const setSessionBranch = (id: string, how: BranchWish) =>
  invoke<BranchDone>("agent_session_branch", { id, how });

/** Looks for the branch first, and may note another name it finds. */
export const sessionCommits = (id: string) =>
  invoke<SessionCommits>("agent_session_commits", { id });

/** The name of the session's branch now, wherever it was renamed. */
export const findSessionBranch = (id: string) =>
  invoke<string>("agent_session_find_branch", { id });

/** What a discard did with the worktree's branch and folder. */
export interface DiscardOutcome {
  branchCleanup: BranchCleanup;
  /** The folder at the session's path when it isn't the session's worktree any more, so it
   *  wasn't deleted. The session is gone all the same. */
  folderStayed: string | null;
  /** The session's branch when it has a name of the user's, so it wasn't deleted. */
  branchStayed: string | null;
}

/** `turns` and `lastTurnId` of the summary the user was asked about. */
export interface Seen {
  turns: number;
  lastTurnId: string | null;
}

/** What the user was told of a session's own worktree. */
export interface ToldGone {
  /** That there are no changes to lose. */
  nothing: boolean;
  /** Left out when nobody could look. */
  ignored?: ToldIgnored;
}

/** Null when the session had no worktree of its own; `told` is left out then. Another turn since
 *  `seen`, changes to lose after `nothing`, or other files than `ignored` refuse with
 *  `changedSince`. */
export const discardSession = (id: string, seen?: Seen, told?: ToldGone) =>
  invoke<DiscardOutcome | null>("agent_session_discard", { id, seen, told });

export const resumeSession = (id: string) =>
  invoke<void>("agent_session_resume", { id });

export const removeSession = (id: string) =>
  invoke<void>("agent_session_remove", { id });

export const sessionHasWork = (id: string) =>
  invoke<boolean>("agent_session_has_work", { id });

/** Where repositories are that the agent put in the place of its folder's `.git`. */
export const sessionSetAside = (id: string) =>
  invoke<string[]>("agent_session_set_aside", { id });

/** The files and folders that git ignores in the session's own worktree and a person could
 *  miss: without `node_modules` and its like, and without copies of the repository's own.
 *  Relative to the worktree, a folder with a closing `/`. */
export const sessionIgnored = (id: string) =>
  invoke<IgnoredFiles>("agent_session_ignored", { id });

/** The refusal of a Keep or Discard while another worktree would go with the session's own.
 *  Null too when the folder at its path isn't the session's, which stays. */
export const sessionNestedRefusal = (id: string) =>
  invoke<AppError | null>("agent_session_nested_refusal", { id });

/** Points every session of a moved repository at its new folder. Answers the ids it
 *  couldn't change, because another window holds them. */
export const relocateSessions = (from: string, to: string) =>
  invoke<string[]>("agent_sessions_relocate", { from, to });

/** Answers the new schedule's id. The list itself comes with the `schedules` event. */
export const createSchedule = (input: NewSchedule) =>
  invoke<string>("agent_schedule_create", { input });

/** `runNow` answers once its session has begun, or why it couldn't. */
export const changeSchedule = (id: string, op: ScheduleOp) =>
  invoke<void>("agent_schedule_change", { id, op });

/** Ends every session's process and refuses new ones, before an update installs. */
export const shutdownSessions = () => invoke<void>("agent_sessions_shutdown");

/** Undoes `shutdownSessions`. What this page watched and had open is dead by then. */
export const reopenSessions = () => invoke<void>("agent_sessions_reopen");

export type AttachmentSource = { path: string } | { bytes: Uint8Array };

/** Stages a file under a draft's id (`draftIdOf`), where a start or a send finds it. */
export const addAttachment = (
  draftId: string,
  name: string,
  source: AttachmentSource,
) =>
  invoke<Attachment>("agent_attachment_add", {
    draftId,
    name,
    ...("path" in source
      ? { path: source.path }
      : { bytes: Array.from(source.bytes) }),
  });

/** What an agent could do in a session that isn't open yet, at one access level. */
export const agentCapabilities = (
  agent: Agent,
  isolation: Isolation,
  access: Access,
) =>
  invoke<Capabilities>("agent_sessions_capabilities", {
    agent,
    isolation,
    access,
  });
