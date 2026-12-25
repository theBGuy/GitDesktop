import { create } from "zustand";
import type { SessionSummary } from "@/features/agent/contract";

type Summaries = Record<string, SessionSummary>;
type Origin = Pick<SessionSummary, "links" | "workspace">;

/** What makes a session a side chat; null for any other session. One with a worktree of its
 *  own is a session like any other. */
function sideLink({ links, workspace }: Origin) {
  if (workspace.mode !== "none") return null;
  for (const link of links) if (link.type === "sideOf") return link;
  return null;
}

/** The session a side chat was started from. */
const startedFrom = (summary: Origin): string | null =>
  sideLink(summary)?.sessionId ?? null;

/** KEEP IN SYNC with the engine's `SessionRecord::is_side_chat`. A side chat stays one
 *  when the session it was started from is gone. */
export const isSideChat = (summary: Origin): boolean =>
  startedFrom(summary) !== null;

/** The session whose agent started this side chat to ask something. KEEP IN SYNC with the
 *  engine's `SessionRecord::asked_by`. */
export function askedBy(summary: Origin): string | null {
  const link = sideLink(summary);
  return link?.byAgent ? link.sessionId : null;
}

/** The session that leads to a side chat, which has no row then. Null = `summary` has a row
 *  of its own: it is no side chat, or the session it was started from has none. */
export function sideParentOf(
  summary: SessionSummary,
  summaries: Summaries,
): string | null {
  const id = startedFrom(summary);
  const parent = id === null ? undefined : summaries[id];
  return parent && !isSideChat(parent) ? parent.id : null;
}

export const byNewest = (a: SessionSummary, b: SessionSummary) =>
  b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1);

/** All that goes along with a session: its side chats and what its agent asked others, the
 *  newest first. */
export const besideOf = (summaries: Summaries, id: string): SessionSummary[] =>
  Object.values(summaries)
    .filter((one) => startedFrom(one) === id)
    .sort(byNewest);

/** The side chats the user started. */
export const sideChatsOf = (
  summaries: Summaries,
  id: string,
): SessionSummary[] =>
  besideOf(summaries, id).filter((one) => askedBy(one) === null);

/** What the session's agent asked others. */
export const askedOf = (summaries: Summaries, id: string): SessionSummary[] =>
  besideOf(summaries, id).filter((one) => askedBy(one) !== null);

/** The oldest of them that waits for the user, whose session then does too. Of a list from
 *  `besideOf` or `sideChatsByParent`, in any order. */
export const waitingAsked = (
  beside: readonly SessionSummary[] = [],
): SessionSummary | undefined =>
  beside
    .filter((one) => askedBy(one) !== null && hasRequest(one))
    .sort(byNewest)
    .at(-1);

const hasRequest = ({ approvals, questions }: SessionSummary) =>
  approvals + questions > 0;

/** All without a row of their own, by the session that leads to them. */
export function sideChatsByParent(
  summaries: Summaries,
): ReadonlyMap<string, SessionSummary[]> {
  const found = new Map<string, SessionSummary[]>();
  for (const summary of Object.values(summaries)) {
    const parent = sideParentOf(summary, summaries);
    if (parent === null) continue;
    const chats = found.get(parent);
    if (chats) chats.push(summary);
    else found.set(parent, [summary]);
  }
  return found;
}

export type SideNews = "needsYou" | "answered";

/** What a session's row tells of its side chats. An agent it asked answers to it, not to the
 *  user. */
export function sideNewsOf(
  beside: readonly SessionSummary[] = [],
): SideNews | null {
  const chats = beside.filter((one) => askedBy(one) === null);
  if (chats.some(hasRequest)) return "needsYou";
  return chats.some(({ unread }) => unread) ? "answered" : null;
}

/** A side chat's id, or the box for a new question. */
export type SidePick = string;
export const NEW_SIDE_CHAT: SidePick = "new";

interface SideState {
  /** What each session's side panel shows, by the session. Absent = nobody picked. */
  picked: Record<string, SidePick>;
  /** The asked agent whose conversation each session's Subagents tab shows. Absent = the
   *  list. */
  pickedAsked: Record<string, string>;
  /** The session one of whose tabs is to come on screen once it shows. Whoever answers it
   *  clears it. */
  wanted: { parentId: string; tab: "side" | "subagents" } | null;
  /** The asked agent's conversation that takes the focus once it shows, and clears this. */
  landing: string | null;
  /** The sessions a new question is on its way in: its box is frozen. */
  asking: Record<string, true>;
}

export const useSideChats = create<SideState>()(() => ({
  picked: {},
  pickedAsked: {},
  wanted: null,
  landing: null,
  asking: {},
}));

/** Asks for a session's side chats on screen, at `pick`. */
export const openSide = (parentId: string, pick: SidePick) =>
  useSideChats.setState(({ picked }) => ({
    picked: { ...picked, [parentId]: pick },
    wanted: { parentId, tab: "side" },
    landing: null,
  }));

/** The same for the conversation of an agent that `parentId`'s agent asked, or for one that
 *  a copy of that session names. */
export const openAsked = (parentId: string, id: string) =>
  useSideChats.setState(({ pickedAsked }) => ({
    pickedAsked: { ...pickedAsked, [parentId]: id },
    wanted: { parentId, tab: "subagents" },
    landing: id,
  }));

const withoutKey = (
  all: Record<string, string>,
  isGone: (parentId: string, id: string) => boolean,
) => Object.fromEntries(Object.entries(all).filter((one) => !isGone(...one)));

/** Back to the list of the Subagents tab. */
export const closeAsked = (parentId: string) =>
  useSideChats.setState(({ pickedAsked }) => ({
    pickedAsked: withoutKey(pickedAsked, (one) => one === parentId),
    landing: null,
  }));

/** The tab is on screen. */
export function endSideRequest() {
  if (useSideChats.getState().wanted) useSideChats.setState({ wanted: null });
}

/** The user went elsewhere before it was. */
export function dropSideRequest() {
  const { wanted, landing } = useSideChats.getState();
  if (wanted ?? landing) useSideChats.setState({ wanted: null, landing: null });
}

/** A session is gone: what was picked in it, and where it was picked itself. */
export const forgetSide = (id: string) =>
  useSideChats.setState(({ picked, pickedAsked, wanted, landing }) => {
    const isGone = (parentId: string, pick: string) =>
      parentId === id || pick === id;
    return {
      picked: withoutKey(picked, isGone),
      pickedAsked: withoutKey(pickedAsked, isGone),
      wanted: wanted?.parentId === id ? null : wanted,
      landing: landing === id ? null : landing,
    };
  });
