import {
  AppWindowIcon,
  ChatCircleDotsIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  CircleHalfIcon,
  CircleNotchIcon,
  FileTextIcon,
  HandPalmIcon,
  type Icon,
  type IconWeight,
  PauseCircleIcon,
  StopCircleIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import type {
  Access,
  Artifact,
  LastTurn,
  Outcome,
  Paused,
  Phase,
  RemovingBy,
  Request,
  SessionSummary,
  WaitingFor,
} from "@/features/agent/contract";
import { type CutOff, cutOffOf, goalAsks } from "@/features/agent/store/groups";
import type { PrAudit, PrAuditState } from "@/lib/pulls/audit";

/** What the page itself is doing to a session, until the backend answers. */
export type BusyKind =
  | "keep"
  /** Names the branch, or writes its commits anew. */
  | "name"
  | "push"
  /** Finds out what a discard would delete, and asks. */
  | "discardLook"
  | "discard"
  | "resume"
  | "remove"
  | "fork"
  | "startEditing"
  | "rewind"
  | "continue"
  | "saveReport";

export type StatusTone =
  | "text-warning"
  | "text-primary"
  | "text-foreground"
  | "text-muted-foreground"
  | "text-destructive";

export interface RowStatus {
  icon: Icon;
  weight: IconWeight;
  tone: StatusTone;
  note: string;
  spin?: boolean;
}

export interface StatusContext {
  busy?: BusyKind;
  /** An open approval of this session, when the session is loaded; without one the
   *  summary's own `waitingFor` names what it waits for. */
  request?: Request;
  /** The pull request on a kept session's branch. */
  audit?: PrAudit;
  /** The agent that the session's own one asked and that waits for the user. */
  asked?: string | null;
}

const BUSY_NOTE: Record<BusyKind, string> = {
  keep: "Keeping",
  name: "Updating the branch",
  push: "Pushing",
  discardLook: "Checking",
  discard: "Discarding",
  resume: "Resuming",
  remove: "Deleting",
  fork: "Copying",
  startEditing: "Starting to edit",
  rewind: "Going back",
  continue: "Continuing",
  saveReport: "Saving the report",
};

/** Why a control waits for that. */
export const busyText = (busy: BusyKind) => `${BUSY_NOTE[busy]}…`;

const WAITING = "Waiting for you";
type Wanted = Exclude<WaitingFor, "question">;
const APPROVAL_NOTE: Record<Wanted, string> = {
  command: "Wants to run a command",
  edit: "Wants to change a file",
  network: "Wants to go online",
  mcp: "Wants to use a tool",
  agent: "Wants to ask another agent",
  other: WAITING,
  unknown: WAITING,
};

const PHASE_NOTE: Record<Exclude<Phase, "idle">, string> = {
  starting: "Starting",
  running: "Working",
  waiting: "Working",
  stopping: "Stopping",
  // True for a commit and for a hidden snapshot alike.
  committing: "Saving the changes",
};

const PAUSED_STATUS: Record<
  Paused,
  { tone: StatusTone; note: (waiting: string) => string }
> = {
  stopped: {
    tone: "text-muted-foreground",
    note: (waiting) => `Stopped, ${waiting}`,
  },
  failed: {
    tone: "text-destructive",
    note: (waiting) => `Failed, ${waiting}`,
  },
  notCommitted: {
    tone: "text-destructive",
    note: () => "Couldn't commit its changes",
  },
  rewound: {
    tone: "text-muted-foreground",
    note: (waiting) => `Went back, ${waiting}`,
  },
  limit: { tone: "text-warning", note: () => "Hit a usage limit" },
  restart: { tone: "text-muted-foreground", note: (waiting) => waiting },
  unknown: { tone: "text-muted-foreground", note: (waiting) => waiting },
};

const PARTLY_THERE = "This session's folder is only partly there.";
/** `note` and `running` are for a row, `stopped` and `runs` whole sentences. The stopped
 *  ones are the backend's own words for refusing a message, except the last, for a cause
 *  this build doesn't know. */
const CUT_OFF: Record<
  RemovingBy,
  { note: string; stopped: string; running: string; runs: string }
> = {
  keep: {
    note: "Keep stopped half way",
    stopped: "Keep stopped half way. Choose Keep again to finish.",
    running: BUSY_NOTE.keep,
    runs: "This session is being kept.",
  },
  discard: {
    note: "Discard stopped half way",
    stopped:
      "Discard stopped half way. Keep saves the committed work on the branch and deletes the rest.",
    running: BUSY_NOTE.discard,
    runs: "This session is being discarded.",
  },
  resume: {
    note: "Resume stopped half way",
    stopped: "Resume stopped half way. Choose Resume again to finish.",
    running: BUSY_NOTE.resume,
    runs: "This session's folder is being built again.",
  },
  // The mark doesn't say what runs.
  halfGone: {
    note: "Folder only partly there",
    stopped: `${PARTLY_THERE} Choose Resume to restore it.`,
    running: "Working on its folder",
    runs: "This session's folder is being worked on.",
  },
  unknown: {
    note: "Folder only partly there",
    stopped: `${PARTLY_THERE} Choose Keep, Resume or Discard.`,
    running: "Working on its folder",
    runs: "This session's folder is being worked on.",
  },
};

/** Why nothing works in the session's folder. What another window does there, and whether
 *  it still does, isn't known here. */
export function cutOffText(
  { by, isRunning }: CutOff,
  { heldElsewhere }: Pick<SessionSummary, "heldElsewhere">,
): string {
  if (heldElsewhere) return PARTLY_THERE;
  return CUT_OFF[by][isRunning ? "runs" : "stopped"];
}

const AUDIT_WORD: Record<PrAuditState, string> = {
  open: "open",
  draft: "a draft",
  merged: "merged",
  closed: "closed",
};

function keptNote(audit: PrAudit | undefined): string {
  if (!audit) return "Kept";
  const { label, state } = audit;
  const name =
    label === "local"
      ? "local PR"
      : `${label.startsWith("!") ? "MR" : "PR"} ${label}`;
  return `Kept, ${name} ${AUDIT_WORD[state]}`;
}

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

const muted = (
  icon: Icon,
  note: string,
  weight: IconWeight = "regular",
): RowStatus => ({ icon, weight, tone: "text-muted-foreground", note });

const ready = (
  icon: Icon,
  note: string,
  weight: IconWeight = "regular",
): RowStatus => ({ icon, weight, tone: "text-foreground", note });

const spinning = (tone: StatusTone, note: string): RowStatus => ({
  icon: CircleNotchIcon,
  weight: "bold",
  tone,
  note,
  spin: true,
});

const asking = (icon: Icon, note: string): RowStatus => ({
  icon,
  weight: "fill",
  tone: "text-warning",
  note,
});

/** A failed turn stays one. */
const uncommitted = (files: number, hasFailed: boolean): RowStatus => ({
  icon: WarningCircleIcon,
  weight: "fill",
  tone: hasFailed ? "text-destructive" : "text-warning",
  note: [
    hasFailed ? "Failed, not committed" : "Not committed",
    files > 0 && plural(files, "file"),
  ]
    .filter(Boolean)
    .join(", "),
});

const ARTIFACT_NOTE: Record<Artifact, string> = {
  plan: "Plan ready",
  report: "Report ready",
};

const NO_CHANGES = muted(CircleDashedIcon, "No changes");
const ANSWERED = ready(FileTextIcon, "Answered");
const DONE_WITHOUT_FILES: Record<Access, RowStatus> = {
  research: ANSWERED,
  plan: ANSWERED,
  edit: NO_CHANGES,
  unknown: NO_CHANGES,
};

const OUTCOME_STATUS: Record<
  Outcome,
  (last: LastTurn, files: number) => RowStatus
> = {
  done: (last, files) => {
    if (last.artifact) return ready(FileTextIcon, ARTIFACT_NOTE[last.artifact]);
    return files > 0
      ? ready(CircleHalfIcon, plural(files, "file"), "fill")
      : DONE_WITHOUT_FILES[last.access];
  },
  declined: () => muted(HandPalmIcon, "Stopped after you said no"),
  failed: () => ({
    icon: WarningCircleIcon,
    weight: "fill",
    tone: "text-destructive",
    note: "Failed",
  }),
  stopped: (_, files) =>
    muted(StopCircleIcon, files > 0 ? "Stopped, edits kept" : "Stopped"),
  interrupted: () => ({
    icon: WarningCircleIcon,
    weight: "regular",
    tone: "text-warning",
    note: "Interrupted",
  }),
  unknown: () => muted(CircleDashedIcon, "Finished"),
};

function wantedOf(
  summary: SessionSummary,
  request: Request | undefined,
): Wanted {
  if (request?.type === "approval")
    return request.asks ? "agent" : request.action;
  const { waitingFor } = summary;
  return waitingFor && waitingFor !== "question" ? waitingFor : "unknown";
}

/** The icon and the few words that say what a session is doing, for its row and its
 *  header. The first state that applies wins. */
export function rowStatus(
  summary: SessionSummary,
  { busy, request, audit, asked }: StatusContext = {},
): RowStatus {
  const { phase, approvals, questions, paused, queued, last } = summary;
  if (busy) return spinning("text-muted-foreground", BUSY_NOTE[busy]);
  if (summary.heldElsewhere && phase !== "idle")
    return muted(AppWindowIcon, "Running in another window");
  if (approvals > 0)
    return asking(HandPalmIcon, APPROVAL_NOTE[wantedOf(summary, request)]);
  const cutOff = cutOffOf(summary, busy);
  if (questions > 0)
    return asking(
      ChatCircleDotsIcon,
      questions === 1 ? "Has a question" : `Has ${questions} questions`,
    );
  if (asked) return asking(ChatCircleDotsIcon, `${asked} needs you`);
  if (cutOff?.isRunning)
    return spinning("text-muted-foreground", CUT_OFF[cutOff.by].running);
  if (phase !== "idle") {
    const activity =
      phase === "running" || phase === "waiting" ? summary.activity : "";
    return spinning("text-primary", activity || PHASE_NOTE[phase]);
  }
  if (goalAsks(summary))
    return asking(ChatCircleDotsIcon, "Needs you for its goal");
  if (summary.background)
    return {
      icon: CircleNotchIcon,
      weight: "bold",
      tone: "text-primary",
      note: "Still running in the background",
    };
  if (summary.kept) return muted(CheckCircleIcon, keptNote(audit), "fill");
  if (cutOff)
    return {
      icon: WarningCircleIcon,
      weight: "fill",
      tone: "text-warning",
      // Another window can be at it right now.
      note: CUT_OFF[summary.heldElsewhere ? "unknown" : cutOff.by].note,
    };
  if (paused && queued > 0) {
    const { tone, note } = PAUSED_STATUS[paused];
    return {
      icon: PauseCircleIcon,
      weight: "regular",
      tone,
      note: note(`${plural(queued, "message")} waiting`),
    };
  }
  if (!last)
    return summary.imported
      ? muted(FileTextIcon, "Imported")
      : muted(CircleDashedIcon, "Nothing has run yet");
  const files = summary.changes?.files ?? 0;
  if (summary.notCommitted)
    return uncommitted(files, last.outcome === "failed");
  return OUTCOME_STATUS[last.outcome](last, files);
}
