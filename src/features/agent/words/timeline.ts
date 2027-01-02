// The conversation's and the composer's words, by contract value.
import {
  EyeIcon,
  FileTextIcon,
  FolderOpenIcon,
  GlobeIcon,
  type Icon,
  ListChecksIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlugsIcon,
  TerminalWindowIcon,
  TreeStructureIcon,
  WrenchIcon,
} from "@phosphor-icons/react";
import type {
  Access,
  Agent,
  ApprovalEffect,
  Isolation,
  NewWorkspace,
  NoCheckpoint,
  Outcome,
  Paused,
  Permission,
  PlanState,
  SteerState,
  SubagentStatus,
  TaskStatus,
  ToolKind,
  ToolStatus,
  Trigger,
  Turn,
  WorkspaceMode,
} from "@/features/agent/contract";
import type { EndReason } from "@/features/agent/store/groups";

export const ACCESS_ICON: Record<Access, Icon> = {
  research: GlobeIcon,
  plan: ListChecksIcon,
  edit: PencilSimpleIcon,
  unknown: EyeIcon,
};

// ---------------------------------------------------------------- steps

interface ToolWords {
  icon: Icon;
  running: string;
  ran: string;
  /** For a step that didn't happen. */
  asked: string;
}

const USE: ToolWords = {
  icon: WrenchIcon,
  running: "Using",
  ran: "Used",
  asked: "Use",
};

const TOOL: Record<ToolKind, ToolWords> = {
  read: { icon: FileTextIcon, running: "Reading", ran: "Read", asked: "Read" },
  search: {
    icon: MagnifyingGlassIcon,
    running: "Searching",
    ran: "Searched",
    asked: "Search",
  },
  list: {
    icon: FolderOpenIcon,
    running: "Listing",
    ran: "Listed",
    asked: "List",
  },
  edit: {
    icon: PencilSimpleIcon,
    running: "Editing",
    ran: "Edited",
    asked: "Edit",
  },
  write: {
    icon: PencilSimpleIcon,
    running: "Writing",
    ran: "Wrote",
    asked: "Write",
  },
  run: {
    icon: TerminalWindowIcon,
    running: "Running",
    ran: "Ran",
    asked: "Run",
  },
  webFetch: {
    icon: GlobeIcon,
    running: "Opening",
    ran: "Opened",
    asked: "Open",
  },
  webSearch: {
    icon: GlobeIcon,
    running: "Searching the web",
    ran: "Searched the web",
    asked: "Search the web",
  },
  mcp: { ...USE, icon: PlugsIcon },
  task: {
    icon: TreeStructureIcon,
    running: "Handing over",
    ran: "Handed over",
    asked: "Hand over",
  },
  other: USE,
  unknown: USE,
};

export const TOOL_STATUS_WORD: Record<ToolStatus, string> = {
  running: "Running",
  done: "Done",
  failed: "Failed",
  declined: "Declined",
  stopped: "Stopped",
  unknown: "Finished",
};

/** In place of its status, while a request of its agent about it is open. */
export const WAITS_WORD = "Waits for your answer";

export function toolWords(
  kind: ToolKind,
  status: ToolStatus,
  waits = false,
): { icon: Icon; verb: string } {
  const { icon, running, ran, asked } = TOOL[kind];
  if (waits) return { icon, verb: asked };
  if (status === "running") return { icon, verb: running };
  // A command that failed did run; a failed edit changed nothing.
  const happened =
    status !== "declined" && (status !== "failed" || kind === "run");
  return { icon, verb: happened ? ran : asked };
}

export const SUBAGENT_STATUS_WORD: Record<SubagentStatus, string> = {
  running: "Running",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
  unknown: "Finished",
};

export const TASK_STATUS_WORD: Record<TaskStatus, string> = {
  todo: "To do",
  doing: "In progress",
  done: "Done",
  unknown: "To do",
};

/** "" for the plan that counts. */
export const PLAN_STATE_WORD: Record<PlanState, string> = {
  draft: "Still being written",
  ready: "",
  superseded: "Replaced by a newer plan",
  unknown: "",
};

export const STEER_STATE_WORD: Record<SteerState, string> = {
  sent: "Sent, not read yet",
  read: "Read",
  returned: "Not read, so it came back to you",
  takenBack: "Flagged, so it came back to you",
  unknown: "Sent",
};
/** Above the box, and under it when the message is in it. */
export const FLAGGED_CAME_BACK =
  "Claude's safety check flagged this, so it came back to you.";

export const TRIGGER_LABEL: Record<Trigger, string> = {
  user: "You",
  queue: "You",
  continue: "Continued",
  goal: "Working on the goal",
  schedule: "Scheduled",
  agent: "Started by the agent",
  asked: "Another agent",
  unknown: "Started",
};

export const APPROVAL_EFFECT_LABEL: Partial<Record<ApprovalEffect, string>> = {
  allowOnce: "Allow once",
  allowSession: "Allow for this session",
  decline: "Decline",
};

// ---------------------------------------------------------------- turns

const OUTCOME_WORD: Record<Outcome, string> = {
  done: "",
  declined: "Stopped after you said no",
  failed: "Failed",
  stopped: "Stopped",
  interrupted: "Interrupted",
  unknown: "Finished",
};

const NO_CHECKPOINT: Record<NoCheckpoint, string> = {
  noChanges: "No files changed",
  refused: "Couldn't save its changes",
  unknown: "",
};

/** Whether its `detail` is git's or a hook's own words. Any other is a code of the engine's,
 *  which is never shown. */
const HAS_REASON: Record<NoCheckpoint, boolean> = {
  noChanges: false,
  refused: true,
  unknown: false,
};

/** Why a turn's changes weren't saved, as git or a hook said it. */
export const refusedWhy = ({
  checkpoint,
}: Pick<Turn, "checkpoint">): string | undefined =>
  checkpoint?.type === "none" && HAS_REASON[checkpoint.reason]
    ? checkpoint.detail
    : undefined;

const CHECKPOINT_VERB = { commit: "Committed", snapshot: "Changed" } as const;

function checkpointText({ checkpoint, access }: FooterTurn): string {
  if (!checkpoint) return "";
  if (checkpoint.type === "none")
    return checkpoint.reason === "noChanges" && access !== "edit"
      ? ""
      : NO_CHECKPOINT[checkpoint.reason];
  const { files } = checkpoint;
  const what =
    files === undefined
      ? "its changes"
      : `${files} file${files === 1 ? "" : "s"}`;
  return `${CHECKPOINT_VERB[checkpoint.type]} ${what}`;
}

type FooterTurn = Pick<Turn, "outcome" | "checkpoint" | "access">;

/** What a settled turn came to; "" while it runs. */
export function turnFooter(turn: FooterTurn): string {
  if (!turn.outcome) return "";
  const parts = [OUTCOME_WORD[turn.outcome], checkpointText(turn)];
  return parts.filter(Boolean).join(" · ") || "Done";
}

/** The notes the user has to see, by code, and what a screen reader hears of each. KEEP IN
 *  SYNC with the codes in the engine's `turns.rs`, `events.rs`, `checkpoint.rs` and
 *  `codex/reviews.rs`. */
const WARNINGS: ReadonlyMap<string, string> = new Map([
  ["unsavedNames", "Some files couldn't be saved."],
  ["guardedFiles", "This turn changed files that can start programs."],
  [
    "guardedUnchecked",
    "GitDesktop couldn't check the files that can start programs.",
  ],
  ["fileGone", "An attached file didn't go along."],
  ["filesStay", "Attach the files again if the next message needs them."],
  ["hookFailed", "The repository's post-checkout hook failed."],
  ["reviewRefused", "Codex's reviewer refused a step."],
  ["reviewUndecided", "Codex's reviewer didn't decide about a step."],
]);

export const isWarning = (code: string): boolean => WARNINGS.has(code);

/** Beside a note that names files. */
const NOT_EVERY_FILE =
  "GitDesktop couldn't check every file that can start programs, so there may be more.";

/** What a turn's notes warn of, each once. */
export function warningsOf({ items }: Pick<Turn, "items">): string[] {
  const codes = new Set(
    items.flatMap((item) => (item.type === "note" ? [item.code] : [])),
  );
  return [...WARNINGS].flatMap(([code, said]) => {
    if (!codes.has(code)) return [];
    return code === "guardedUnchecked" && codes.has("guardedFiles")
      ? [NOT_EVERY_FILE]
      : [said];
  });
}

/** What a settled turn came to, for a screen reader. The note itself names every file. */
export function turnSaid(turn: FooterTurn & Pick<Turn, "items">): string {
  const footer = turnFooter(turn);
  const warnings = warningsOf(turn);
  return warnings.length > 0 ? [`${footer}.`, ...warnings].join(" ") : footer;
}

export const PAUSED_REASON: Record<Paused, string> = {
  stopped: "The queue waits because you stopped the agent.",
  failed: "The queue waits because the last turn failed.",
  notCommitted:
    "The queue waits because the last changes couldn't be committed.",
  rewound: "The queue waits because you went back.",
  limit: "The queue waits because the agent hit a usage limit.",
  restart: "The queue waits because GitDesktop restarted.",
  unknown: "The queue is waiting.",
};

/** Beside the queue while a stopped turn's processes still end. */
export const QUEUE_STOPPING = "Sends when the stopped turn has ended.";

// ---------------------------------------------------------------- whole sessions

/** `short` stands in brackets behind a menu item. */
interface HoldText {
  short: string;
  long: string;
}

export const END_HOLD_REASON: Record<
  Exclude<EndReason, "reader" | "needed">,
  HoldText
> = {
  elsewhere: {
    short: "open in another window",
    long: "This session is open in another window.",
  },
  working: {
    short: "still working",
    long: "The agent is still working.",
  },
  background: {
    short: "something it started is still running",
    long: "Something the agent started is still running. Stop it first.",
  },
  sideChat: {
    short: "a side chat is still working",
    long: "A side chat of this session is still working. Stop it first.",
  },
  sideChatElsewhere: {
    short: "a side chat is in use in another window",
    long: "A side chat of this session is in use in another GitDesktop window.",
  },
  askedAgent: {
    short: "an agent it asked is still working",
    long: "An agent this session asked is still working. Stop it first.",
  },
  askedAgentElsewhere: {
    short: "an agent it asked is in use in another window",
    long: "An agent this session asked is in use in another GitDesktop window.",
  },
};

const LONGEST_NAME = 40;

/** The same for every hold. `title` = the other session that it is about. */
export function endHoldText(why: EndReason, title: string | null): HoldText {
  if (why !== "reader" && why !== "needed") return END_HOLD_REASON[why];
  const chars = [...(title ?? "")];
  const isLong = chars.length > LONGEST_NAME;
  const short = isLong
    ? `${chars.slice(0, LONGEST_NAME).join("").trimEnd()}…`
    : title;
  const named = (name: string | null) =>
    name ? `“${name}”` : "Another session";
  return why === "needed"
    ? {
        short: `${named(short)} still needs it`,
        long: `${named(title)} still needs this session. Discard that one first.`,
      }
    : {
        short: `${named(short)} needs it and still works`,
        long: `${named(title)} needs this session and still works. Stop that one first, or close it in the other window.`,
      };
}

export const ANSWERED_ALREADY =
  "That request was already answered. Your text is still here.";

/** Said when two drafts become one, which can keep the files of only one of them. */
export const attachAgain = (names: string[]) =>
  `Attach ${names.length === 1 ? "this file" : "these files"} again: ${names.join(", ")}`;

export const SESSION_STRIP = {
  kept: (branch: string) =>
    `Kept on branch ${branch}. Resume it to keep working here.`,
  keptWithoutBranch: (branch: string) =>
    `Its branch ${branch} is gone from this repository. If you deleted it in GitDesktop, bring it back with Recover lost work, then resume.`,
  interrupted: "The last turn was interrupted before it finished.",
  heldElsewhere: "This session is open in another window.",
} as const;

// ---------------------------------------------------------------- the composer's helper line

const WHERE_IT_EDITS: Record<NewWorkspace["mode"], string> = {
  worktree: "Edit works on its own branch, so your files stay as they are.",
  checkout: "Edit works in your own files.",
  none: "",
};

const READS_UNASKED =
  "Asks before each edit and command, except simple commands that only read.";

/** What runs unasked differs by agent, so each line holds only for the ones it names.
 *  `others` = the agents without one. */
const HOW_IT_ASKS: Record<
  Exclude<Permission, "full">,
  Partial<Record<Agent, string>> & { others: string }
> = {
  askAll: {
    claude: READS_UNASKED,
    codex: READS_UNASKED,
    others: "Asks before each edit and command.",
  },
  editFreely: {
    claude:
      "Edits files in its folder freely, and runs common file commands there, such as mkdir, mv and rm. Asks before other commands and anything beyond.",
    codex:
      "Edits files and runs commands freely inside its sandbox. Asks when one has to leave it.",
    others:
      "Edits files in its folder freely. Asks before commands and anything beyond.",
  },
  auto: {
    claude:
      "Edits files in its folder freely and checks riskier steps itself in your place. It can still ask, and your own Claude settings count too.",
    codex:
      "Like Accept edits, but Codex's own reviewer answers in your place. Your own Codex settings count too.",
    others: "It decides for itself when to ask.",
  },
  unknown: { others: "" },
};

const CODEX_CANT_ASK =
  "Edits files and runs commands freely inside its sandbox.";
/** One turn at a time the engine keeps none of those files read-only, in a worktree either. */
const CODEX_UNGUARDED =
  "Its edits can include files that start programs, such as Git hooks in .husky.";
/** Codex's own sandbox keeps `.git`, `.codex` and `.agents` read-only here too (measured on
 *  0.177.4). The engine adds the other such files only in a session's own worktree. A session
 *  in a worktree never shows this line, so "here" can only be the checkout. */
const CODEX_IN_CHECKOUT =
  "Codex's edits here can include files that start programs, such as Git hooks in .husky.";
/** The same where no line before it names the place. */
const CODEX_IN_CHECKOUT_ALONE =
  "Codex's edits in your current checkout can include files that start programs, such as Git hooks in .husky.";

/** Codex at a level where it changes files without asking. */
const codexEditsFreely = (agent: Agent, permission: Permission): boolean =>
  agent === "codex" && (permission === "editFreely" || permission === "auto");

const codexEditsCheckout = (
  agent: Agent,
  permission: Permission,
  workspace: WorkspaceMode,
): boolean => workspace === "checkout" && codexEditsFreely(agent, permission);

/** What the agent changes without asking only because of where it works, for a place that shows
 *  it without the permission's own line; empty = nothing. */
export const checkoutLines = (
  ...where: Parameters<typeof codexEditsCheckout>
): string[] => (codexEditsCheckout(...where) ? [CODEX_IN_CHECKOUT_ALONE] : []);

/** What to know before the current checkout is picked; null when there is nothing. */
export const checkoutWarning = (
  agent: Agent,
  permission: Permission,
): string | null =>
  codexEditsFreely(agent, permission)
    ? "Codex edits freely there, including files that start programs, such as Git hooks in .husky."
    : null;

/** Nothing about a branch or the user's files stands beside it: it isn't held to them. In a
 *  container it is held to what `agent_sandbox.rs` mounts. */
export const FULL_HELP: Record<Isolation, string> = {
  host: "It can reach everything on this computer and never asks.",
  container:
    "It never asks, and it can change everything in its container and its folder.",
  unknown: "It never asks.",
};

const READS: Record<Exclude<Access, "edit">, string> = {
  research: "Research reads your files and the web.",
  plan: "Plan reads your files.",
  unknown: "",
};

/** An opencode that can't ask runs one turn at a time: its settings and plugins can turn tools
 *  back on there, so nothing is promised for it. */
const mayChange = (agent: Agent, approvals: boolean): boolean =>
  agent === "opencode" && !approvals;

/** What decides, beside the permission, what runs without asking. */
export interface PermissionPlace {
  isolation: Isolation;
  agent: Agent;
  workspace: WorkspaceMode;
  /** Whether the agent can ask here at all. */
  approvals: boolean;
}

/** What really runs without asking at this permission. */
export function permissionHelp(
  permission: Permission,
  { isolation, agent, workspace, approvals }: PermissionPlace,
): string {
  if (permission === "full") return FULL_HELP[isolation];
  const lines = HOW_IT_ASKS[permission];
  const cantAsk =
    agent === "codex" && permission === "editFreely" && !approvals;
  const said = [cantAsk ? CODEX_CANT_ASK : (lines[agent] ?? lines.others)];
  if (codexEditsCheckout(agent, permission, workspace))
    said.push(CODEX_IN_CHECKOUT);
  else if (cantAsk) said.push(CODEX_UNGUARDED);
  return said.join(" ");
}

/** A few sentences on what the picks above it mean. */
export function choicesHelp(
  access: Access,
  workspace: NewWorkspace["mode"],
  permission: Permission,
  isolation: Isolation = "host",
  agent: Agent = "unknown",
  approvals = true,
): string {
  if (access !== "edit") {
    const reads = READS[access];
    return reads && !mayChange(agent, approvals)
      ? `${reads} It changes nothing.`
      : reads;
  }
  const how = permissionHelp(permission, {
    isolation,
    agent,
    workspace,
    approvals,
  });
  // Nothing about a branch stands beside a permission that isn't held to it.
  return permission === "full"
    ? how
    : [WHERE_IT_EDITS[workspace], how].filter(Boolean).join(" ");
}
