// The live-session contract: the hand-written twin of src-tauri/src/live/contract.rs. A
// field or value changes in both files at once; src-tauri/src/live/fixtures/ holds the
// events both folds must agree on.

/** A value a session's file stores. One written by a newer build arrives as "unknown", and
 *  it never grants anything. */
type Stored<T extends string> = T | "unknown";

/** An absent field is unchanged, and `null` clears an optional one. A list or map is
 *  replaced whole. */
export type Patch<T> = {
  [K in keyof T]?: undefined extends T[K] ? T[K] | null : T[K];
};

// ---------------------------------------------------------------- records

export type Access = Stored<"research" | "plan" | "edit">;
export type Permission = Stored<"askAll" | "editFreely" | "auto" | "full">;
export type Agent = Stored<
  "claude" | "codex" | "copilot" | "opencode" | "antigravity"
>;
/** The id of GitDesktop's own server in `mcpServers`: with it the session's agent can ask
 *  other agents. KEEP IN SYNC with the engine's `AGENTS_ID`. */
export const AGENTS_ID = "gitdesktop-agents";
/** The agents that may ask. Any agent can be asked. KEEP IN SYNC with the engine's `CAN_ASK`. */
export const CAN_ASK: readonly Agent[] = [
  "claude",
  "codex",
  "copilot",
  "opencode",
  "antigravity",
];
export type Isolation = Stored<"host" | "container">;
export type ResearchStyle = Stored<"brainstorm" | "deep">;
export type WorkspaceMode = Stored<"none" | "worktree" | "checkout">;
export type TitleSource = Stored<"prompt" | "generated" | "user">;
export type GoalState = Stored<"active" | "met" | "stopped">;
export type ImportStore = Stored<"delegate" | "plan" | "research">;
/** Why only a part of a worktree's folder may be there: what the user chose that empties it or
 *  fills it, or that it is half gone. "halfGone" = a Resume completes it, whoever pressed what;
 *  never a build that was cut off. */
export type RemovingBy = Stored<"keep" | "discard" | "resume" | "halfGone">;

export interface Workspace {
  mode: WorkspaceMode;
  /** "" while `mode` is "none": a read-only session runs in the record's `repoPath`. */
  path: string;
  /** "" unless `mode` is "worktree". */
  branch: string;
  /** The commit or snapshot the session's changes are measured from; "" for "none". */
  base: string;
  /** The branch its worktree was started from, as it was picked: one of a remote holds that
   *  remote's name. Absent when it wasn't a branch. */
  startedFrom?: string;
}

/** What ended a goal that isn't met. */
export type GoalWhy = Stored<
  | "user"
  /** The agent says that only the user can take the next step. */
  | "blocked"
  | "turns"
  | "time"
  | "cost"
  | "noProgress"
  /** Its answers didn't say whether it is met. */
  | "unclear"
  | "failed"
  | "limit"
  | "declined"
  | "notCommitted"
  | "restart"
  /** AI features are hidden. */
  | "hidden"
  | "folder"
>;

export interface Goal {
  text: string;
  state: GoalState;
  /** There exactly while `state` is "stopped". */
  why?: GoalWhy;
  /** What the agent gave as its reason, at most 300 characters. */
  said?: string;
  /** When it was set, or taken up again. */
  since: number;
  /** The index of the first turn that counts. */
  from: number;
  maxTurns: number;
  /** How many turns it took; there once it has ended. */
  turns?: number;
}

/** What a page sends of a goal. The rest of `Goal` is the engine's. */
export interface GoalChange {
  text: string;
  state: "active" | "stopped";
}

/** A session's goal as its row shows it. `turn` = how many have begun, the running one
 *  included. */
export interface GoalSummary {
  state: GoalState;
  why?: GoalWhy;
  turn: number;
  maxTurns: number;
  /** The agent is blocked, and what the user writes now is its answer. */
  asks?: boolean;
  /** What it needs then, as it said it. */
  said?: string;
}

export interface ImportedFrom {
  store: ImportStore;
  at: number;
}

export interface SessionRecord {
  id: string;
  createdAt: number;
  repoPath: string;
  title: string;
  titleSource: TitleSource;
  workspace: Workspace;
  /** Fixed at creation. */
  isolation: Isolation;
  /** The next turn's agent, like `model` and `effort`; a turn records what really ran. */
  agent: Agent;
  model: string;
  effort: string;
  access: Access;
  permission: Permission;
  researchStyle?: ResearchStyle;
  /** Ids, resolved from settings at every turn. */
  mcpServers: string[];
  conversations: Partial<Record<Agent, Conversation>>;
  links: Link[];
  /** Best-of-N: the sessions started from one prompt. */
  groupId?: string;
  kept: boolean;
  /** When its worktree's folder began to be removed or built again, or was found half gone.
   *  Until that is over only a part of it may be there, and no turn starts. */
  removingSince?: number;
  /** Why; there exactly while `removingSince` is. */
  removingBy?: RemovingBy;
  /** The name GitDesktop is giving its branch, from before git does it until the record has it. */
  renamingTo?: string;
  pinned: boolean;
  settledAt?: number;
  /** 0 = until it needs you. */
  snoozedUntil?: number;
  seenSeq: number;
  goal?: Goal;
  importedFrom?: ImportedFrom;
}

export type SessionPatch = Patch<SessionRecord>;

/** What `agent_session_configure` takes. A saved report becomes a link of the session's,
 *  which no patch can add on its own. */
export type ConfigurePatch = Omit<SessionPatch, "goal"> & {
  /** `null` clears it. */
  goal?: GoalChange | null;
  /** Where the report was saved, from the repository's folder. */
  savedReport?: string;
};

export interface Conversation {
  /** GitDesktop's own uuid, which never changes. */
  id: string;
  /** The CLI's id, opaque. */
  nativeId?: string;
  cwd: string;
  /** The last turn this agent saw. */
  lastTurnId?: string;
}

export type Link =
  | { type: "issue" | "pull"; ref?: string; title: string }
  | { type: "forkOf" | "childOf"; sessionId: string; turnId?: string }
  | {
      type: "sideOf";
      sessionId: string;
      turnId?: string;
      /** That session's agent started it, not the user. */
      byAgent?: boolean;
    }
  | { type: "savedReport"; path: string }
  /** The schedule that started it, and the time that run was for. */
  | { type: "schedule"; scheduleId: string; due: number };

/** What started a turn; "agent" = the CLI started it itself, "asked" = another session's agent
 *  did, whose request the prompt is. */
export type Trigger = Stored<
  "user" | "queue" | "continue" | "goal" | "schedule" | "agent" | "asked"
>;
/** "declined" = the agent ended its turn because the user said no. */
export type Outcome = Stored<
  "done" | "declined" | "failed" | "stopped" | "interrupted"
>;

/** Why a turn's message is held back from the agents that are told of the turn later. The page shows
 *  it all the same. "hook" = a hook of the user's own stopped it, and no agent is told it.
 *  "flagged" = Claude's safety check did: other agents are told it as any other turn, with a line
 *  that says so, and Claude that line alone and whether files were changed before that. So is
 *  every agent of a turn that was `takenBack`. */
export type Withheld = Stored<"hook" | "flagged">;

export interface Turn {
  id: string;
  index: number;
  /** Absent on imported plans and research, like `endedAt`. */
  startedAt?: number;
  endedAt?: number;
  trigger: Trigger;
  /** What the CLI needs to fork from, or go back to, the end of this turn. */
  nativeId?: string;
  prompt: Prompt;
  agent: Agent;
  model: string;
  effort: string;
  access: Access;
  permission: Permission;
  researchStyle?: ResearchStyle;
  /** Absent = running. */
  outcome?: Outcome;
  error?: string;
  withheld?: Withheld;
  /** What the turn was asked with went back to the user, who edits it. Only ever together with
   *  `withheld: "flagged"`. */
  takenBack?: boolean;
  /** Work beside this turn ended during it, and only its agent's own memory has what that came to.
   *  So the agent never goes back to before it by itself. */
  outlivedOthers?: boolean;
  items: Item[];
  /** This turn only, like `costUsd`. */
  usage?: Usage;
  costUsd?: number;
  /** Checkout and worktree sessions: the folder's state as the turn started, a snapshot in a
   *  checkout and HEAD in a worktree. It may arrive after the turn does. */
  before?: string;
  checkpoint?: Checkpoint;
  /** Rewound past. */
  hidden?: boolean;
}

export interface Prompt {
  text: string;
  attachments: Attachment[];
  comments: LineComment[];
  context: ContextBlock[];
}

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  bytes: number;
}

export type LineSide = Stored<"old" | "new">;

export interface LineComment {
  path: string;
  side: LineSide;
  line: number;
  endLine?: number;
  excerpt: string;
  text: string;
}

/** Sent with the prompt and shown as a chip, never as the user's own words. */
export type ContextBlock =
  | { type: "issue" | "pull"; title: string; body: string; ref?: string }
  /** `quote` = words of a conversation the user picked: marked text, or a side chat's answer.
   *  `goal` = what the session works toward, with the goal's text as its body. */
  | {
      type: "grounding" | "digest" | "answer" | "quote" | "goal";
      title: string;
      body: string;
    };

/** Why a turn has no checkpoint. */
export type NoCheckpoint = Stored<"noChanges" | "refused">;

export type Checkpoint =
  | {
      type: "commit" | "snapshot";
      hash: string;
      parent?: string;
      /** Absent = not counted, like the two after it. */
      files?: number;
      additions?: number;
      deletions?: number;
    }
  | { type: "none"; reason: NoCheckpoint; detail?: string };

// ---------------------------------------------------------------- items

export type ToolKind = Stored<
  | "read"
  | "search"
  | "list"
  | "edit"
  | "write"
  | "run"
  | "webFetch"
  | "webSearch"
  | "mcp"
  | "task"
  | "other"
>;
export type ToolStatus = Stored<
  "running" | "done" | "failed" | "declined" | "stopped"
>;
export type FileChange = Stored<"add" | "edit" | "delete" | "rename">;
export type TaskStatus = Stored<"todo" | "doing" | "done">;
export type PlanState = Stored<"draft" | "ready" | "superseded">;
/** "returned" = never read, so it went back to the queue or the composer. "takenBack" = an
 *  agent had read it, and the user took it back to edit it: this never changes again in its
 *  session. */
export type SteerState = Stored<"sent" | "read" | "returned" | "takenBack">;
/** "stopped" = by the user, or with the connection it ran on. */
export type SubagentStatus = Stored<"running" | "done" | "failed" | "stopped">;

export interface ToolOutput {
  text: string;
  /** Bytes cut out of the middle of `text` by a cap. */
  droppedBytes: number;
}

export interface ToolFile {
  path: string;
  change: FileChange;
  additions?: number;
  deletions?: number;
}

export interface TaskEntry {
  text: string;
  status: TaskStatus;
}

/** One entry of a turn, upserted whole by id. Ids are `<turnId>/<native id>`. */
export type Item =
  | { type: "text"; id: string; text: string; final: boolean }
  | { type: "reasoning"; id: string; text: string }
  | {
      type: "tool";
      id: string;
      tool: ToolKind;
      title: string;
      target?: string;
      status: ToolStatus;
      output?: ToolOutput;
      exitCode?: number;
      files?: ToolFile[];
      startedAt?: number;
      endedAt?: number;
      /** The subagent item it ran under. */
      parentId?: string;
      stoppable: boolean;
      /** It asks another agent through GitDesktop, which its own row shows already. */
      shownElsewhere?: boolean;
    }
  | { type: "tasks"; id: string; entries: TaskEntry[] }
  | {
      type: "plan";
      id: string;
      title: string;
      markdown: string;
      state: PlanState;
      missingPaths: string[];
    }
  | { type: "report"; id: string; title: string; markdown: string }
  /** `at` = when it was sent; an older log doesn't say. `readIn` = the turn that read it, when that
   *  isn't the one it stands in. */
  | {
      type: "steer";
      id: string;
      prompt: Prompt;
      state: SteerState;
      at?: number;
      readIn?: string;
    }
  | {
      type: "subagent";
      id: string;
      name: string;
      status: SubagentStatus;
      summary?: string;
      sessionId?: string;
    }
  | { type: "answered"; id: string; requestId: string; summary: string }
  /** GitDesktop's own words, never the agent's. */
  | { type: "note"; id: string; code: string; text: string };

// ---------------------------------------------------------------- requests

export type ApprovalAction = Stored<
  "command" | "edit" | "network" | "mcp" | "other"
>;
export type ApprovalEffect = Stored<"allowOnce" | "allowSession" | "decline">;

export interface ApprovalOption {
  id: string;
  effect: ApprovalEffect;
  label?: string;
}

/** What an edit that waits for an OK would do to one file, as the agent gave it. */
export interface ProposedChange {
  path: string;
  /** Lines that begin with a space, `+` or `-`; " …" stands for lines left out. */
  patch: string;
  /** `patch` isn't the whole change. */
  isCut?: boolean;
  /** How often the text it replaces stands in the file, from 2 on, where `patch` shows one of
   *  them. The agent doesn't say whether it changes them all. */
  places?: number;
}

/** What a session's agent wants to ask another one. */
export interface Asks {
  agent: Agent;
  task: string;
}

export interface Approval {
  type: "approval";
  id: string;
  turnId: string;
  itemId?: string;
  at: number;
  action: ApprovalAction;
  /** GitDesktop's sentence. */
  title: string;
  /** GitDesktop's sentence on why this one needs an OK; "" when it can't tell. */
  why: string;
  /** The agent's words, always shown as a quote. */
  reason?: string;
  command?: string;
  cwd?: string;
  paths?: string[];
  /** Absent = the agent sent no lines: it didn't say what it would write, or it asks for
   *  something without any, such as a deletion or a move. */
  changes?: ProposedChange[];
  /** Then `command` and `reason` are the raw call, and aren't shown. */
  asks?: Asks;
  options: ApprovalOption[];
  takesFeedback: boolean;
}

export interface QuestionOption {
  label: string;
  detail?: string;
  recommended: boolean;
}

export interface SubQuestion {
  id: string;
  text: string;
  multi: boolean;
  allowText: boolean;
  options: QuestionOption[];
}

export interface Question {
  type: "question";
  id: string;
  turnId: string;
  itemId?: string;
  at: number;
  /** False = the agent keeps going and polls for the answer. */
  blocking: boolean;
  questions: SubQuestion[];
  /** Only on the question about a flagged message: what "Edit the message" gives back, the
   *  turn's own message and steers by item id. */
  flagged?: { own: boolean; steers: string[] };
}

/** The answer to that question which gives the message back. KEEP IN SYNC with the engine's
 *  `EDIT_MESSAGE`. */
export const EDIT_MESSAGE = "Edit the message";

export type Request = Approval | Question;

export interface Answer {
  questionId: string;
  labels: string[];
  text?: string;
}

export type Reply =
  | { type: "approve"; optionId: string }
  | { type: "decline"; feedback?: string }
  | { type: "answer"; answers: Answer[] }
  | { type: "skip" };

/** "agent" = it moved on, or the session switched agent; "lost" = the process ended. */
export type ClosedBy = Stored<"user" | "stop" | "agent" | "lost">;

// ---------------------------------------------------------------- events

/** Why a waiting queue isn't draining. */
export type Paused = Stored<
  "stopped" | "failed" | "notCommitted" | "rewound" | "limit" | "restart"
>;
export type Phase =
  "idle" | "starting" | "running" | "waiting" | "stopping" | "committing";
/** Which field of an item a delta appends to: "text" on text and reasoning items, "output"
 *  on tool items. */
export type DeltaField = "text" | "output";

export interface Queued {
  id: string;
  prompt: Prompt;
  at: number;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RateLimit {
  label: string;
  usedPercent: number;
  resetsAt?: number;
}

export interface Context {
  used: number;
  window: number;
}

export interface Meter {
  context?: Context;
  limits?: RateLimit[];
  costUsd?: number;
}

export type SessionEvent =
  | { kind: "sessionCreated"; record: SessionRecord }
  | { kind: "sessionPatched"; patch: SessionPatch }
  /** Page only. */
  | { kind: "phaseChanged"; phase: Phase; detail?: string }
  /** Page only. */
  | {
      kind: "connectionChanged";
      capabilities: Capabilities;
      heldElsewhere: boolean;
    }
  /** Page only. */
  | { kind: "nextTurnChanged"; nextTurn: string[] }
  | { kind: "turnStarted"; turn: Turn }
  /** An absent field is unchanged. */
  | {
      kind: "turnPatched";
      turnId: string;
      nativeId?: string;
      before?: string;
      outlivedOthers?: boolean;
    }
  /** Logged once the item settles, or when its turn ends. */
  | { kind: "itemUpserted"; turnId: string; item: Item }
  /** Page only. */
  | {
      kind: "itemDelta";
      turnId: string;
      itemId: string;
      field: DeltaField;
      text: string;
    }
  | {
      kind: "turnEnded";
      turnId: string;
      outcome: Outcome;
      error?: string;
      usage?: Usage;
      costUsd?: number;
      endedAt?: number;
      withheld?: Withheld;
      takenBack?: boolean;
    }
  /** May repeat for one turn; the last one wins. */
  | { kind: "checkpointed"; turnId: string; checkpoint: Checkpoint }
  | { kind: "requestOpened"; request: Request }
  | { kind: "requestClosed"; requestId: string; by: ClosedBy; reply?: Reply }
  | { kind: "queueChanged"; queue: Queued[]; paused?: Paused }
  /** Carries what changed; an absent field keeps its last value. Logged at turn end only. */
  | ({ kind: "meterChanged" } & Meter)
  /** Hides every turn after `toTurnId`; `null` hides them all. */
  | { kind: "rewound"; toTurnId: string | null; restoredFiles: boolean };

const PAGE_ONLY: ReadonlySet<SessionEvent["kind"]> = new Set([
  "phaseChanged",
  "connectionChanged",
  "nextTurnChanged",
  "itemDelta",
]);

/** Whether the log may hold this kind of event. A given event was logged exactly when it
 *  carries a `seq`: an unsettled item and a mid-turn meter are page only. */
export function isLogged(event: SessionEvent): boolean {
  return !PAGE_ONLY.has(event.kind);
}

export type PageEvent = SessionEvent & { seq?: number };

/** One piece of a message too large for a channel to send directly. */
export interface MessagePart {
  kind: "part";
  id: string;
  index: number;
  count: number;
  json: string;
}

export type PageMessage = PageEvent | MessagePart;

// ---------------------------------------------------------------- commands

export type NewWorkspace =
  { mode: "none" } | { mode: "worktree"; from: string } | { mode: "checkout" };

export interface NewSession {
  repoPath: string;
  prompt: Prompt;
  access: Access;
  permission: Permission;
  researchStyle?: ResearchStyle;
  agent: Agent;
  model: string;
  effort: string;
  isolation: Isolation;
  workspace: NewWorkspace;
  /** `null` = the repository's default set. */
  mcpServers: string[] | null;
  links: Link[];
  groupId?: string;
  draftId?: string;
  /** The prompt's text is a goal: the session goes on until it is met. */
  goal?: boolean;
}

export type ForkKind = "fork" | "side";
/** "share" = the parent's own folder, which never belongs to the new session. */
export type ForkWorkspace = { mode: "share" } | NewWorkspace;

export interface ForkInput {
  id: string;
  turnId?: string;
  as: ForkKind;
  access?: Access;
  workspace: ForkWorkspace;
  /** A side chat's first question. It is made and asked in one step. */
  prompt?: Prompt;
  /** The draft that holds the files `prompt` names; they move out of it. */
  draftId?: string;
}

/** How `agent_session_send` should deliver a message. */
export type Delivery = "auto" | "steer" | "queue";
/** What `agent_session_send` did with it. */
export type Sent = "started" | "steered" | "queued";
/** What `agent_session_reply` did. */
export type Replied = "sent" | "alreadyClosed";

/** What `agent_session_queue` does to the queue; `id` names a queued message. */
export type QueueOp =
  | { op: "sendNow" | "remove"; id: string }
  /** `draftId` = the draft that holds the files added since; they move out of it, as in a
   *  send. */
  | { op: "edit"; id: string; prompt: Prompt; draftId?: string }
  /** An absent `beforeId` moves it to the end. */
  | { op: "move"; id: string; beforeId?: string }
  | { op: "resume" };

/** When each field of an `agent_session_configure` patch takes effect, by its patch name. */
export interface ConfigureResult {
  now: string[];
  nextTurn: string[];
}

export type SummaryEvent =
  /** The first message of every watch. */
  | { kind: "all"; summaries: SessionSummary[] }
  /** A window that didn't drive a session hears first how its turn ended, with
   *  `heldElsewhere` still true, and then in a second message that the session is free. */
  | { kind: "upserted"; summary: SessionSummary }
  | { kind: "removed"; id: string }
  /** How far bringing older sessions over is; each that comes is an `upserted`. `failed`
   *  counts sessions, `unreadable` names old stores that couldn't be read at all, and
   *  `stopped` = it ended before it looked at any session. */
  | {
      kind: "import";
      running: boolean;
      stopped: boolean;
      failed: number;
      unreadable: ImportStore[];
    }
  /** Every schedule there is: after `all`, then on every change. `unreadable` = their file is
   *  damaged or a newer build's, so none of them runs. */
  | { kind: "schedules"; schedules: Schedule[]; unreadable: boolean };

// ---------------------------------------------------------------- schedules

/** When a schedule starts a session, in the computer's own local time. */
export type When =
  | { type: "once"; at: number }
  /** `days` = 1 (Monday) to 7, `minute` = of the day, from midnight. */
  | { type: "weekly"; days: number[]; minute: number }
  | { type: "unknown" };

/** "failed" = its last runs all failed. */
export type SchedulePause = Stored<"user" | "failed">;

/** "busy" = its last run still worked or waited for the user, "waiting" = too many of its runs
 *  wait for the user. */
export type RunResult = Stored<
  "starting" | "started" | "missed" | "busy" | "waiting" | "failed"
>;

export interface LastRun {
  /** The time it was for. */
  due: number;
  result: RunResult;
  why?: string;
}

export interface Schedule {
  id: string;
  createdAt: number;
  input: NewSession;
  when: When;
  nextAt?: number;
  paused?: SchedulePause;
  last?: LastRun;
  /** Failed runs since the last good one. */
  failures: number;
}

export interface NewSchedule {
  input: NewSession;
  when: When;
}

/** What `agent_schedule_change` does to a schedule. */
export type ScheduleOp = { op: "pause" | "resume" | "runNow" | "delete" };

// ---------------------------------------------------------------- what is shown

export interface Snapshot {
  record: SessionRecord;
  turns: Turn[];
  requests: Request[];
  queue: Queued[];
  paused?: Paused;
  phase: Phase;
  /** The last `phaseChanged`'s detail. */
  phaseDetail?: string;
  meter?: Meter;
  capabilities: Capabilities;
  heldElsewhere: boolean;
  /** The running turn whose flagged message the user takes back, by id. The page's own: the
   *  engine never sends it, so a session that is opened anew doesn't have it. */
  takingBack?: string;
  /** The settings, by patch name, that the running turn doesn't surely have as the record says;
   *  between two turns, one the agent would begin by itself while its connection stays open. One
   *  whose change is on its way to the agent isn't added until that is answered. */
  nextTurn: string[];
  seq: number;
}

export type Artifact = "plan" | "report";

export interface LastTurn {
  outcome: Outcome;
  endedAt?: number;
  access: Access;
  error?: string;
  artifact?: Artifact;
}

export interface Changes {
  files: number;
  additions: number;
  deletions: number;
}

/** What the oldest open request asks for: "agent" = an approval with `asks`. */
export type WaitingFor = ApprovalAction | "agent" | "question";

/** Everything a list row, the tab badge and search need; the words are the page's. */
export interface SessionSummary {
  id: string;
  repoPath: string;
  createdAt: number;
  title: string;
  agent: Agent;
  /** Whose turn runs or isn't settled yet (its changes are saved, it is stopped, something it
   *  started still runs), or whose request is open, while that isn't `agent`, the next turn's. */
  workingAgent?: Agent;
  model: string;
  access: Access;
  workspace: Workspace;
  isolation: Isolation;
  links: Link[];
  groupId?: string;
  kept: boolean;
  /** As in the record, like `removingBy`. */
  removingSince?: number;
  removingBy?: RemovingBy;
  pinned: boolean;
  settledAt?: number;
  snoozedUntil?: number;
  imported: boolean;
  phase: Phase;
  /** A tool or subagent item still runs while `phase` is "idle". The engine sets it, from
   *  the items. */
  background: boolean;
  /** When the phase, or the oldest open request, began. */
  since?: number;
  waitingFor?: WaitingFor;
  /** The running item's title. */
  activity?: string;
  approvals: number;
  questions: number;
  queued: number;
  paused?: Paused;
  last?: LastTurn;
  /** Every turn it ever had, withdrawn ones too, and the newest one's id. */
  turns?: number;
  lastTurnId?: string;
  changes?: Changes;
  /** GitDesktop's sentence for why the last turn that edited wasn't committed. `changes`
   *  counts what its folder holds then. The user may have finished it by hand since. */
  notCommitted?: string;
  costUsd?: number;
  goal?: GoalSummary;
  unread: boolean;
  heldElsewhere: boolean;
}

// ---------------------------------------------------------------- the session's branch

/** What a commit says: its first line, and what stands under it. */
export interface CommitWords {
  title: string;
  description: string;
}

/** What the commits of a session were when somebody was asked about them. */
export type JoinOf = Pick<SessionCommits, "tip" | "from" | "staged">;

/** The one commit that a session's commits become. */
export interface JoinWish extends CommitWords {
  /** What these words were written for. The engine refuses a join of anything else with
   *  `changedSince`, as far as GitDesktop's own locks reach. Commits that can't become one at all
   *  it refuses before it compares, without that code. */
  of: JoinOf;
}

/** What Keep, Create PR and Push want of a session's branch. */
export interface BranchWish {
  /** The name it gets. */
  branch?: string;
  /** Absent = its commits stay as they are. */
  join?: JoinWish;
}

export interface BranchDone {
  /** Its name now. */
  branch: string;
  head: string;
  joined: boolean;
  warning: string | null;
}

/** The commits on a session's branch. Every id is a full one. */
export interface SessionCommits {
  branch: string;
  /** Empty where the branch is gone or can't be called the session's. */
  tip: string;
  /** Where those begin that nobody else has: the session's base, or its upstream's tip. The base
   *  where `tip` is empty. */
  from: string;
  /** From `from` to `tip`. */
  count: number;
  /** They can become one. */
  canJoin: boolean;
  /** Null while they can. */
  whyNot: "nothing" | "shared" | "unknown" | null;
  /** An id of what is staged that no commit has, which the one commit would also take along.
   *  Another one once anything else is staged; null = nothing is. */
  staged: string | null;
  /** Of the one commit, when `count` is 1 and `canJoin`. Null too where the app named it. */
  words: CommitWords | null;
  /** From the session's base to `tip`. */
  all: number;
  /** Of the branch's one commit, when `all` is 1. Null too where the app named it. */
  only: CommitWords | null;
  /** These are the commits of an interrupted "One commit", and the branch is still where that
   *  began: it doesn't have them now. */
  setAside: boolean;
}

// ---------------------------------------------------------------- capabilities

export type Interrupt = "clean" | "kill";
export type QuestionSupport = "blocking" | "polling" | "none";

export interface AttachmentSupport {
  images: boolean;
  files: boolean;
}

/** One sentence for something the CLI can't do, shown where its control would be. */
export interface CapabilityNote {
  feature: string;
  text: string;
}

/** What this connection's CLI can do. The page reads this, never the agent's name. */
export interface Capabilities {
  /** False = the one-shot driver. */
  live: boolean;
  steer: boolean;
  interrupt: Interrupt;
  stopItem: boolean;
  approvals: boolean;
  questions: QuestionSupport;
  declineFeedback: boolean;
  /** What this CLI can truly hold to; the picker offers only these. */
  permissions: Permission[];
  /**
   * The model names `auto` is for, "default" for the agent's own choice. Absent = every
   * model, where `permissions` lists `auto`.
   */
  autoModels?: string[];
  /** The agent is still being asked which models `auto` is for, so ask again. */
  autoPending?: boolean;
  permissionLive: boolean;
  modelLive: boolean;
  accessLive: boolean;
  moveFolder: boolean;
  /** Native, like `rewind`; without them GitDesktop sends a digest. */
  fork: boolean;
  rewind: boolean;
  tasks: boolean;
  subagents: boolean;
  reasoning: boolean;
  toolOutput: boolean;
  attachments: AttachmentSupport;
  mcp: boolean;
  web: boolean;
  goal: boolean;
  usage: boolean;
  limits: boolean;
  notes: CapabilityNote[];
}
