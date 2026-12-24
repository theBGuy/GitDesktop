// What was answered so far on the cards of open requests, by session and request. It
// outlives the card, which leaves with a visit to another session and while its answer is
// on the way, and goes with the request. The engine keeps a request open over a reload of
// the page, so this outlives one too; no request outlives the window.
import { create } from "zustand";
import type { PageEvent, Request } from "@/features/agent/contract";

export interface Picks {
  labels: string[];
  /** Own words. They stay in their field even while an option is the answer. */
  text: string;
}

type Kept = Record<string, Picks[]>;

const STORED = "gd-agent-picks";

const isPicks = (one: unknown): one is Picks => {
  const { labels, text } = (one ?? {}) as Partial<Picks>;
  return (
    typeof text === "string" &&
    Array.isArray(labels) &&
    labels.every((label) => typeof label === "string")
  );
};

/** Only what this build can read. */
function load(): Record<string, Kept> {
  try {
    const all: Record<string, Kept> = JSON.parse(
      sessionStorage.getItem(STORED) ?? "{}",
    );
    const isWhole = Object.values(all).every((kept) =>
      Object.values(kept).every(
        (answers) => Array.isArray(answers) && answers.every(isPicks),
      ),
    );
    return isWhole ? all : {};
  } catch {
    return {};
  }
}

const useKept = create<Record<string, Kept>>()(load);
useKept.subscribe((all) => {
  try {
    sessionStorage.setItem(STORED, JSON.stringify(all));
  } catch {
    // Full or refused: they last as long as the page.
  }
});

/** The replies whose request can still come back: the engine closes it before the agent
 *  has the answer, and opens it again when that failed. */
const replies = new Map<string, "sending" | "failed">();
const replyKey = (sessionId: string, requestId: string) =>
  `${sessionId}/${requestId}`;

export const useKeptPicks = (
  sessionId: string,
  requestId: string,
): Picks[] | undefined => useKept((all) => all[sessionId]?.[requestId]);

/** `start` = what the card shows while nothing was changed on it. */
export const keepPicks = (
  sessionId: string,
  requestId: string,
  start: Picks[],
  at: number,
  picks: Picks,
) =>
  useKept.setState((all) => {
    const kept = all[sessionId];
    // Read again: a second change can come before the next render.
    const now = kept?.[requestId];
    const next = (now?.length === start.length ? now : start).with(at, picks);
    return { [sessionId]: { ...kept, [requestId]: next } };
  });

/** Drops what belongs to a request that is neither open nor able to come back. */
function prune(sessionId: string, open: Request[]) {
  const kept = useKept.getState()[sessionId];
  if (!kept) return;
  const left = Object.entries(kept).filter(
    ([id]) =>
      open.some((one) => one.id === id) || replies.has(replyKey(sessionId, id)),
  );
  if (left.length < Object.keys(kept).length)
    useKept.setState({ [sessionId]: Object.fromEntries(left) });
}

/** Follows a reply to its end. `openNow` = the requests that are open by then. */
export async function trackReply(
  sessionId: string,
  requestId: string,
  going: Promise<boolean>,
  openNow: () => Request[],
): Promise<boolean> {
  const key = replyKey(sessionId, requestId);
  replies.set(key, "sending");
  const worked = await going;
  // A failed one can be told before its request is open again.
  if (!worked) replies.set(key, "failed");
  else {
    replies.delete(key);
    prune(sessionId, openNow());
  }
  return worked;
}

/** No request that failed before can come back after this. */
function settleFailed(sessionId: string) {
  for (const [key, state] of replies)
    if (state === "failed" && key.startsWith(`${sessionId}/`))
      replies.delete(key);
}

/** An event of an open session is in; `open` = its requests after that. */
export function picksAfter(
  sessionId: string,
  event: PageEvent,
  open: Request[],
) {
  if (event.kind === "requestOpened") {
    const key = replyKey(sessionId, event.request.id);
    if (replies.get(key) === "failed") replies.delete(key);
  } else if (event.kind === "requestClosed") prune(sessionId, open);
  else if (event.kind === "turnEnded") prunePicks(sessionId, open);
}

/** The session was opened, or its turn ended: `open` is all that is left. */
export function prunePicks(sessionId: string, open: Request[]) {
  settleFailed(sessionId);
  prune(sessionId, open);
}

export function forgetPicksForTests() {
  replies.clear();
  useKept.setState({}, true);
}

export function forgetPicks(sessionId: string) {
  settleFailed(sessionId);
  useKept.setState(({ [sessionId]: _, ...rest }) => rest, true);
}
