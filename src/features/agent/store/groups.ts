import type {
  Phase,
  RemovingBy,
  SessionSummary,
  Snapshot,
} from "@/features/agent/contract";
import { sessionLabel } from "@/features/agent/words/copy";
import { isGoalActive } from "@/features/agent/words/goal";
import type { BusyKind } from "@/features/agent/words/status";
import { rowTime } from "@/features/agent/words/time";
import {
  askedOf,
  besideOf,
  isSideChat,
  sideChatsByParent,
  sideChatsOf,
  sideParentOf,
  waitingAsked,
} from "./side";
import type { Opened } from "./types";

export type GroupKey = "needsYou" | "working" | "ready" | "snoozed" | "earlier";

export interface SessionGroup {
  key: GroupKey;
  label: string;
  rows: SessionSummary[];
}

const GROUP_LABEL: Record<GroupKey, string> = {
  needsYou: "Needs you",
  working: "Working",
  ready: "Ready for you",
  snoozed: "Snoozed",
  earlier: "Earlier",
};
const GROUP_ORDER: readonly GroupKey[] = [
  "needsYou",
  "working",
  "ready",
  "snoozed",
  "earlier",
];

/** How many requests a session has open. */
const openRequests = (
  summary: Pick<SessionSummary, "approvals" | "questions">,
) => summary.approvals + summary.questions;

/** `askedWaits`, here and below: an agent that the session's agent asked waits for the user,
 *  which counts as a request of the session's own. */
export function isSnoozed(
  summary: SessionSummary,
  now: number,
  askedWaits = false,
): boolean {
  const { snoozedUntil } = summary;
  if (snoozedUntil === undefined) return false;
  return (
    snoozedUntil > now ||
    (snoozedUntil === 0 && !needsUser(summary, askedWaits))
  );
}

/** `settledAt: 0` = the user took it out of "Earlier". */
const isTakenOut = ({ settledAt }: SessionSummary) => settledAt === 0;

function isSettled(summary: SessionSummary): boolean {
  const { settledAt, last } = summary;
  if (settledAt === undefined || isTakenOut(summary)) return false;
  return !((last?.endedAt ?? 0) > settledAt);
}

/** Whether the agent is blocked on the session's goal until the user writes. "Move to
 *  Earlier" puts that aside, unlike an open request, and nobody can answer in a folder that
 *  is gone. */
export const goalAsks = (summary: SessionSummary): boolean =>
  summary.goal?.asks === true &&
  summary.phase === "idle" &&
  !summary.kept &&
  cutOffBy(summary) === null &&
  !isSettled(summary);

/** Whether the session waits for an answer of the user's. */
export const needsUser = (
  summary: SessionSummary,
  askedWaits = false,
): boolean => askedWaits || openRequests(summary) > 0 || goalAsks(summary);

/** Work of an older version that nobody kept: it waits for the user, whatever its age. */
const holdsOldWork = (summary: SessionSummary) =>
  summary.imported && holdsWork(summary);

/** What its worktree has that Keep would save. */
export const holdsWork = ({
  workspace,
  changes,
  notCommitted,
}: SessionSummary) =>
  workspace.mode === "worktree" &&
  ((changes?.files ?? 0) > 0 || notCommitted !== undefined);

function hasNoNews(summary: SessionSummary): boolean {
  const { last, imported, unread } = summary;
  if (!last || (imported && !unread)) return true;
  return last.outcome === "stopped" && !holdsWork(summary);
}

const DAY_MS = 86_400_000;

/** What a session's age counts from: its last turn's end, or a later snooze's. One that
 *  still lasts never gets here. */
const ageFrom = ({ last, snoozedUntil = 0 }: SessionSummary) =>
  last?.endedAt === undefined
    ? undefined
    : Math.max(last.endedAt, snoozedUntil);

/** Whether nothing has happened in a session that is ready for longer than the setting
 *  allows. An interrupted turn can have an end time, and still waits for the user. */
function isTidiedUp(
  summary: SessionSummary,
  now: number,
  afterDays: number,
): boolean {
  const { last, pinned, unread, background, removingSince } = summary;
  const from = ageFrom(summary);
  if (afterDays <= 0 || from === undefined) return false;
  if (pinned || unread || last?.outcome === "interrupted") return false;
  if (background || removingSince !== undefined) return false;
  if (isTakenOut(summary) || isSideChat(summary) || holdsOldWork(summary))
    return false;
  return now - from > afterDays * DAY_MS;
}

/** The first test that applies wins, so their order is the rule. Whoever shows a session
 *  passes the days `useTidyDays()` gives for it, or it stands in two places; the default moves none. */
export function groupOf(
  summary: SessionSummary,
  now: number,
  tidyAfterDays = 0,
  askedWaits = false,
): GroupKey {
  if (summary.kept) return "earlier";
  if (isSnoozed(summary, now, askedWaits)) return "snoozed";
  if (askedWaits || openRequests(summary) > 0) return "needsYou";
  // A goal can wait for something the agent left running, and goes on by itself.
  if (summary.phase !== "idle" || isGoalActive(summary)) return "working";
  if (isSettled(summary)) return "earlier";
  if (goalAsks(summary)) return "needsYou";
  if (summary.queued > 0 && summary.paused) return "ready";
  if (hasNoNews(summary) && !holdsOldWork(summary)) return "earlier";
  return isTidiedUp(summary, now, tidyAfterDays) ? "earlier" : "ready";
}

/** Whether "Move to Earlier" takes the session out of `group`, where it stands. */
export const canSettle = (
  summary: SessionSummary,
  group: GroupKey,
  askedWaits = false,
): boolean =>
  group === "ready" ||
  (group === "needsYou" && !askedWaits && openRequests(summary) === 0);

/** Whether age leaves the session where it is because it is open. One that had moved before
 *  it was opened stays there, or the row would jump back as it is selected. */
export function isAgeHeld(
  summary: SessionSummary,
  opened: Opened | null,
  tidyAfterDays: number,
): boolean {
  if (opened?.id !== summary.id) return false;
  const { summary: was, at } = opened;
  return !(
    was &&
    was.last?.endedAt === summary.last?.endedAt &&
    was.snoozedUntil === summary.snoozedUntil &&
    groupOf(was, at) !== "earlier" &&
    groupOf(was, at, tidyAfterDays) === "earlier"
  );
}

/** Pinned first, then the newest time on the row; the id settles a tie, so equal rows
 *  never swap. */
const byRowOrder =
  (askedSince: ReadonlyMap<string, number | undefined>) =>
  (a: SessionSummary, b: SessionSummary): number => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const at = (one: SessionSummary) =>
      rowTime(one, askedSince.get(one.id)) ?? one.createdAt;
    return at(b) - at(a) || (a.id < b.id ? -1 : 1);
  };

/** Whether the session is a row of the repository's list. A side chat is shown by the
 *  session it was started from, whose own row its state never changes, and so is an agent
 *  that was asked, whose open request does. */
const isRowIn = (
  summary: SessionSummary,
  summaries: Record<string, SessionSummary>,
  repoPath: string,
) => summary.repoPath === repoPath && sideParentOf(summary, summaries) === null;

/** One repository's groups in display order, empty ones left out. Builds new arrays on
 *  every call, so it is never a store selector: `useSessionGroups` memoizes it. */
export function groupsFor(
  summaries: Record<string, SessionSummary>,
  repoPath: string,
  now: number,
  daysOf: (summary: SessionSummary) => number = () => 0,
): SessionGroup[] {
  const rows: Partial<Record<GroupKey, SessionSummary[]>> = {};
  const askedSince = new Map<string, number | undefined>();
  const beside = sideChatsByParent(summaries);
  for (const summary of Object.values(summaries)) {
    if (!isRowIn(summary, summaries, repoPath)) continue;
    const waiting = waitingAsked(beside.get(summary.id));
    if (waiting) askedSince.set(summary.id, waiting.since);
    const key = groupOf(summary, now, daysOf(summary), waiting !== undefined);
    rows[key] ??= [];
    rows[key].push(summary);
  }
  return GROUP_ORDER.flatMap((key) => {
    const found = rows[key];
    return found
      ? [
          {
            key,
            label: GROUP_LABEL[key],
            rows: found.sort(byRowOrder(askedSince)),
          },
        ]
      : [];
  });
}

/** What needs the user is never tidied up, so this asks for no setting. */
export function needsYouCount(
  summaries: Record<string, SessionSummary>,
  repoPath: string,
  now: number,
): number {
  let count = 0;
  const beside = sideChatsByParent(summaries);
  for (const summary of Object.values(summaries)) {
    if (!isRowIn(summary, summaries, repoPath)) continue;
    const waits = waitingAsked(beside.get(summary.id)) !== undefined;
    if (groupOf(summary, now, 0, waits) === "needsYou") count++;
  }
  return count;
}

/** Whether the session itself is ready to end here: neither it nor anything it started is
 *  working, and no other window drives it. */
export function isAtRest(summary: SessionSummary): boolean {
  return (
    summary.phase === "idle" && !summary.background && !summary.heldElsewhere
  );
}

const HAS_STOP: Record<Phase, boolean> = {
  idle: false,
  starting: true,
  running: true,
  waiting: true,
  stopping: false,
  committing: false,
};

/** Whether Stop is offered. Once a goal's turn is saved the next one starts by itself, so
 *  it is offered then too. */
export const canStop = ({
  phase,
  goal,
}: Pick<SessionSummary, "phase" | "goal">): boolean =>
  HAS_STOP[phase] || (phase === "committing" && isGoalActive({ goal }));

/** What keeps Keep, Discard and Delete off; `endReason` says it. */
export type EndHold =
  "elsewhere" | "working" | "background" | "sideChat" | "askedAgent";

/** Whether the hold is about others that only read in the session's folder. They are in the
 *  way of its end, and of nothing else. */
export const isReaderHold = (
  hold: EndHold | null,
): hold is "sideChat" | "askedAgent" =>
  hold === "sideChat" || hold === "askedAgent";

const somethingRuns = ({ turns }: Snapshot) =>
  turns.some(({ items }) =>
    items.some(
      (item) =>
        (item.type === "tool" || item.type === "subagent") &&
        item.status === "running",
    ),
  );

/** The session a copy was made from first. */
const madeFrom = (
  { links }: Pick<SessionSummary, "links">,
  summaries: Record<string, SessionSummary>,
): SessionSummary | undefined => {
  for (const link of links)
    if (link.type === "forkOf" || link.type === "sideOf") {
      const found = summaries[link.sessionId];
      if (found) return found;
    }
};

/** As long as the engine follows copies of copies. */
const LONGEST_WAY = 16;

/** Whether `other`, without a folder of its own, works in `one`'s or finds its folder
 *  through it. */
function borrowsFrom(
  other: SessionSummary,
  one: SessionSummary,
  summaries: Record<string, SessionSummary>,
): boolean {
  if (other.workspace.path) return false;
  let at: SessionSummary | undefined = other;
  let isOnTheWay = false;
  for (let i = 0; i < LONGEST_WAY; i++) {
    at = madeFrom(at, summaries);
    if (!at) return false;
    isOnTheWay ||= at.id === one.id;
    if (at.workspace.path) return isOnTheWay && !at.kept;
  }
  return false;
}

/** The session whose folder one without its own works in: the one it was copied from, or was
 *  started by, over any that have none either. KEEP IN SYNC with `lenders` in the engine. */
export function lenderOf(
  copy: Pick<SessionSummary, "links" | "workspace">,
  summaries: Record<string, SessionSummary>,
): SessionSummary | undefined {
  if (copy.workspace.path) return undefined;
  let at = madeFrom(copy, summaries);
  for (let i = 1; at && !at.workspace.path && i < LONGEST_WAY; i++)
    at = madeFrom(at, summaries);
  return at?.workspace.path ? at : undefined;
}

/** The session at whose newest commit the edits of `copy` start, a fork that only reads: it
 *  reads that one's folder as it is now. Null for any other session, and when the folder isn't
 *  there or is a checkout: edits start from a branch then. KEEP IN SYNC with
 *  `start_of_edits` in the engine. */
export function editsStartIn(
  copy: Pick<SessionSummary, "links" | "workspace">,
  summaries: Record<string, SessionSummary>,
): SessionSummary | null {
  const isFork = copy.links.some(({ type }) => type === "forkOf");
  const at = isFork ? lenderOf(copy, summaries) : undefined;
  const isThere =
    at?.workspace.mode === "worktree" &&
    !at.kept &&
    at.removingSince === undefined;
  return at && isThere ? at : null;
}

/** The other sessions that need `one`, but for what goes along with it. KEEP IN
 *  SYNC with `users_of` and `only_sides` in the engine; two names of one folder are only
 *  told apart there. */
function neededBy(
  summaries: Record<string, SessionSummary>,
  one: SessionSummary,
): SessionSummary[] {
  const own = one.workspace;
  const sides = new Set(besideOf(summaries, one.id));
  return Object.values(summaries).filter((other) => {
    if (other.id === one.id || sides.has(other)) return false;
    const isInFolder =
      own.mode === "worktree" &&
      !one.kept &&
      other.workspace.mode === "checkout" &&
      other.workspace.path === own.path;
    return (
      isInFolder ||
      other.links.some(
        (link) => link.type === "sideOf" && link.sessionId === one.id,
      ) ||
      borrowsFrom(other, one, summaries)
    );
  });
}

/** Why the session can't be kept now, as far as the page can tell; null when nothing is in
 *  the way or it isn't there. Its resting side chats go along, and so does what its agent
 *  asked others. "sideChat" stands for every session that needs this one, but for an asked
 *  agent. Checked before anything in there is stopped, since the backend's own refusal
 *  comes after. */
export function endHold(
  state: {
    summaries: Record<string, SessionSummary>;
    open: Record<string, Snapshot>;
  },
  id: string,
): EndHold | null {
  const summary = state.summaries[id];
  if (!summary) return null;
  if (summary.heldElsewhere) return "elsewhere";
  if (summary.phase !== "idle") return "working";
  const opened = state.open[id];
  if (summary.background || (opened && somethingRuns(opened)))
    return "background";
  const others = neededBy(state.summaries, summary);
  if (![...sideChatsOf(state.summaries, id), ...others].every(isAtRest))
    return "sideChat";
  return askedOf(state.summaries, id).every(isAtRest) ? null : "askedAgent";
}

/** The hold as it is told to the user, by `END_HOLD_REASON`: a side chat another window
 *  holds can't be stopped from here. */
export type EndReason =
  EndHold | "sideChatElsewhere" | "askedAgentElsewhere" | "reader" | "needed";

const AWAY = {
  sideChat: "sideChatElsewhere",
  askedAgent: "askedAgentElsewhere",
} as const;

export function endReason(
  state: Parameters<typeof endHold>[0],
  id: string,
): EndReason | null {
  const hold = endHold(state, id);
  if (!isReaderHold(hold)) return hold;
  const readers = hold === "sideChat" ? sideChatsOf : askedOf;
  const busy = readers(state.summaries, id).filter((one) => !isAtRest(one));
  if (busy.length === 0) return "reader";
  return busy.some((one) => !one.heldElsewhere) ? hold : AWAY[hold];
}

/** Why it can't be discarded or deleted now: every session that needs it goes first, one at
 *  rest too. */
export function discardReason(
  state: Parameters<typeof endHold>[0],
  id: string,
): EndReason | null {
  const hold = endHold(state, id);
  if (hold !== null && !isReaderHold(hold)) return hold;
  const summary = state.summaries[id];
  return summary && neededBy(state.summaries, summary).length > 0
    ? "needed"
    : endReason(state, id);
}

/** The other sessions on the same task that Keep can discard now. */
export function restingArms(
  state: Parameters<typeof endHold>[0],
  { id, groupId }: SessionSummary,
): SessionSummary[] {
  if (groupId === undefined) return [];
  return Object.values(state.summaries).filter(
    (one) =>
      one.groupId === groupId &&
      one.id !== id &&
      !one.kept &&
      discardReason(state, one.id) === null,
  );
}

/** The session a hold is about, where that is another one; null for any other hold. */
export function heldFor(
  { summaries }: Parameters<typeof endHold>[0],
  id: string,
  why: EndReason | null,
): string | null {
  const summary = summaries[id];
  if (!summary || (why !== "reader" && why !== "needed")) return null;
  const found = neededBy(summaries, summary).find(
    (one) => why === "needed" || !isAtRest(one),
  );
  return found ? sessionLabel(found) : null;
}

/** Why only a part of the session's folder may be there: what began to empty it or to fill it
 *  again and isn't done, or that it is half gone. Null = nothing says that. */
export function cutOffBy({
  kept,
  removingSince,
  removingBy,
}: Pick<
  SessionSummary,
  "kept" | "removingSince" | "removingBy"
>): RemovingBy | null {
  if (kept || removingSince === undefined) return null;
  return removingBy ?? "unknown";
}

export interface CutOff {
  by: RemovingBy;
  /** It is at it now; else it stopped half way. */
  isRunning: boolean;
}

const isFolderMove = (busy: BusyKind | undefined) =>
  busy === "keep" || busy === "discard" || busy === "resume" ? busy : null;

/** The same with whether it runs. The engine's session isn't idle while it does, so that
 *  is known after a reload too; `busy` is a press it hasn't taken up yet. */
export function cutOffOf(
  summary: SessionSummary,
  busy: BusyKind | undefined,
): CutOff | null {
  const by = cutOffBy(summary);
  if (by === null) return null;
  const pressed = isFolderMove(busy);
  return {
    by: pressed ?? by,
    isRunning: pressed !== null || summary.phase !== "idle",
  };
}

/** Whether the folder waits for a Resume, which then leads the buttons in Keep's place. */
export const needsResume = (cutOff: CutOff | null): boolean =>
  cutOff?.by === "resume" || cutOff?.by === "halfGone";

/** Whether the session's folder can be built again now. `isGone` = it was found missing. */
export const canResume = (summary: SessionSummary, isGone: boolean): boolean =>
  isAtRest(summary) && (summary.kept || isGone || cutOffBy(summary) !== null);

/** Whether there is something to keep. `endHold` says whether it can be done now. `commits` =
 *  how many the session made: turns that undo each other leave no changes, but their commits.
 *  One that git can't commit yet has something to keep too, and the press says why not. */
export function canKeep(summary: SessionSummary, commits = 0): boolean {
  return (
    summary.workspace.mode === "worktree" &&
    !summary.kept &&
    isAtRest(summary) &&
    (commits > 0 || holdsWork(summary))
  );
}
