import type {
  Access,
  Agent,
  Attachment,
  ConfigurePatch as ConfigureInput,
  ContextBlock,
  Isolation,
  LineComment,
  NewWorkspace,
  Permission,
  Prompt,
  ResearchStyle,
  Schedule,
  SessionSummary,
  Snapshot,
  SummaryEvent,
} from "@/features/agent/contract";
import type { BusyKind } from "@/features/agent/words/status";
import type { RemoteLens } from "@/lib/git/types";

/** A session's id, or `newDraftKey(repoPath)` for a repository's new-session composer. */
export type DraftKey = string;

export interface Arm {
  agent: Agent;
  model: string;
  effort: string;
  /** Absent = the main choice's. */
  permission?: Permission;
}

/** When a schedule starts its sessions, as the fields of the form hold it. */
export interface PickedWhen {
  every: "once" | "day" | "weekday" | "week";
  /** "2026-12-24" and "09:00"; "" = the user emptied the field. */
  date: string;
  time: string;
  /** 1 (Monday) to 7. */
  day: number;
}

export interface StartChoices {
  access: Access;
  permission: Permission;
  researchStyle?: ResearchStyle;
  agent: Agent;
  /** "" = the agent's default, like `effort`. */
  model: string;
  effort: string;
  isolation: Isolation;
  workspace: NewWorkspace;
  /** `null` = the repository's default set. */
  mcpServers: string[] | null;
  /** The agents that get the same task beside the main choice. */
  compareWith?: Arm[];
  /** The message is a goal. Set by the press that starts it, and never a pick. */
  goal?: true;
  /** Only in a draft's picks. Absent = now. */
  when?: PickedWhen;
}

/** A line comment that wasn't sent yet. */
export interface DraftComment extends LineComment {
  /** Which text of the file its lines are numbered in. Not sent. */
  version?: string;
}

/** A line comment still being written: `text` is what is typed so far. */
export interface Unfinished extends DraftComment {
  /** What the comment it changes says until then. Absent = a new one. */
  edits?: string;
}

/** What goes along with a draft. */
export type DraftContext = ContextBlock & {
  /** Which of the checkout's two repositories an issue or a pull request is of: both can have
   *  one of its number. Not sent. Absent = not known. */
  lens?: RemoteLens;
};

export interface DraftContent {
  text: string;
  attachments: Attachment[];
  comments: DraftComment[];
  context: DraftContext[];
}

/** Why a text is back above the box:
 *  - `failed`: it couldn't be sent;
 *  - `answerFailed`: it was an answer that couldn't be sent;
 *  - `requestClosed`: it was written for a request that is closed;
 *  - `queueLeft`: it changed a queued message that left the queue first;
 *  - `replaced`: something else took its place in the box;
 *  - `otherWindow`: another window wrote it into the same new-session draft;
 *  - `unread`, `stopped`: the agent it was sent to ended its turn, or was stopped, before it
 *    read it. `unread` is also one that a hook of the user's refused while the turn goes on;
 *  - `flagged`: Claude's safety check flagged it, and the user took it back to edit it. */
export type UnsentWhy =
  | "failed"
  | "answerFailed"
  | "requestClosed"
  | "queueLeft"
  | "replaced"
  | "otherWindow"
  | "unread"
  | "stopped"
  | "flagged";

/** A text the app has to give back. It waits above the box until the user takes it, and
 *  is always a message. */
export interface Unsent extends DraftContent {
  id: string;
  /** The id its attachments are staged under. */
  draftId: string;
  why: UnsentWhy;
  /** What was sent in place of `text`, for sending it again. */
  written?: string;
  /** It was to begin a session with a goal. */
  goal?: true;
  /** Names of files that went with an earlier copy, so only the user has them. */
  lost?: string[];
  /** The window whose box holds this text, too: the row follows that box. */
  copyOf?: string;
  /** For a message that went out and came back: the item it is in its turn, or the turn whose
   *  own message it is, and that turn's agent. */
  steer?: { id: string; agent: Agent };
}

export interface Draft extends DraftContent {
  /** The staging id its attachments are stored under. "" only on the empty draft
   *  `useDraft` answers when there is none: take `draftIdOf(key)` before staging. */
  id: string;
  /** Only what the user picked. An absent field follows the defaults, while "" (default
   *  model) and `null` (default tools) are picks. */
  start?: Partial<StartChoices>;
  /** Oldest first. Absent = none. */
  unsent?: Unsent[];
  /** The side panel's. They stay when the rest is sent. Absent = none. */
  unfinished?: Unfinished[];
  /** The request `text` was begun for. Set with its first character and gone with its last
   *  one. Absent = it is a message. */
  meant?: string;
  /** For a changed queued message: what it said before. */
  changes?: Prompt;
  /** The text a seed put in the box; while it is still what the box holds, another seed
   *  may replace it. */
  seedText?: string;
}

export type DraftPatch = Partial<Omit<Draft, "id" | "seedText" | "unsent">>;

/** What an entry point outside the tab fills the new-session composer with. */
export interface DraftSeed {
  text?: string;
  context?: DraftContext[];
  start?: Partial<StartChoices>;
}

/** The fields `agent_session_configure` takes. */
export type ConfigurePatch = Pick<
  ConfigureInput,
  | "agent"
  | "model"
  | "effort"
  | "permission"
  | "researchStyle"
  | "access"
  | "mcpServers"
  | "title"
  | "pinned"
  | "snoozedUntil"
  | "settledAt"
  | "goal"
  | "seenSeq"
  | "savedReport"
>;

/** How far bringing over the sessions of older versions is. */
export type ImportState = Omit<
  Extract<SummaryEvent, { kind: "import" }>,
  "kind"
>;

export interface Opened {
  id: string;
  at: number;
  /** Absent for one just created. */
  summary?: SessionSummary;
}

export interface AgentState {
  /** Every repository's sessions, with changes still on their way already applied. */
  summaries: Record<string, SessionSummary>;
  listState: "loading" | "ready" | "failed";
  listError?: unknown;
  /** Null until the backend's first word on it, which follows the list. */
  importState: ImportState | null;
  /** Every repository's, oldest first. None while their file can't be read. */
  schedules: Schedule[];
  schedulesUnreadable: boolean;
  /** The open repository's selection; null = its new-session composer. */
  activeId: string | null;
  /** That session as it was when it was selected. */
  opened: Opened | null;
  /** The side chat on screen beside it, while its pane shows. */
  sideId: string | null;
  /** Only opened sessions, each kept up to date by its channel. */
  open: Record<string, Snapshot>;
  /** Opens that failed, until `retryOpen` or the next time the session is selected. */
  openErrors: Record<string, unknown>;
  busy: Record<string, BusyKind>;
  /** The repositories a start is running in, by path. */
  starting: Record<string, true>;
  drafts: Record<DraftKey, Draft>;
  /** The requests of a session that were answered here and may still be open in its
   *  snapshot. */
  answered: Record<string, string[]>;
  /** Selects a session, or the new-session composer, and opens it. For a session of
   *  another repository it only records what that repository shows next. */
  setActive: (id: string | null) => void;
  retryOpen: (id: string) => void;
  /** An empty draft with no start choices is removed. */
  setDraft: (
    key: DraftKey,
    patch: DraftPatch | ((draft: Draft) => DraftPatch),
  ) => void;
}
