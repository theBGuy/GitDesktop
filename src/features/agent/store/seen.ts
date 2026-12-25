import { configureSession } from "@/features/agent/api";
import type { PageEvent } from "@/features/agent/contract";
import { useUiStore } from "@/lib/stores/ui";
import type { AgentState } from "./types";
import { isWatchingSession } from "./watching";

/** Marks a session as seen while the user looks at it. A mark writes a line of its own to
 *  the log, which comes back as a summary, so it is only ever sent on an edge: something
 *  new arrived, or the session came into view. */
export interface Seen {
  /** The session came into view: selected, opened, window focused, tab or view changed. */
  shown(id: string): void;
  /** What the backend last said about the session's news. */
  reported(id: string, unread: boolean): void;
  /** An event of an open session. The summary travels on another channel and can be first,
   *  so a mark it caused may not cover the event it was about. */
  event(id: string, event: PageEvent): void;
  /** "Mark as unread": no mark by itself until the session is left or selected again. */
  suppress(id: string): void;
  release(id: string): void;
  forget(id: string): void;
}

export function createSeen(
  get: () => Pick<AgentState, "activeId" | "sideId" | "open" | "summaries">,
  /** Shows the change at once and takes it back when it failed. */
  send: (id: string, seenSeq: number, write: () => Promise<unknown>) => void,
): Seen {
  const unread = new Map<string, boolean>();
  const suppressed = new Set<string>();
  const marked = new Map<string, number>();

  function mark(id: string) {
    const now = get();
    const summary = now.summaries[id];
    const state = now.open[id];
    if (!summary || !state || suppressed.has(id)) return;
    // The Agent tab stays selected under Settings and the other full screens.
    if (useUiStore.getState().view !== "repo") return;
    if (!isWatchingSession(now, summary)) return;
    marked.set(id, state.seq);
    send(id, state.seq, () => configureSession(id, { seenSeq: state.seq }));
  }

  return {
    shown(id) {
      if (get().summaries[id]?.unread) mark(id);
    },
    reported(id, now) {
      const before = unread.get(id) ?? false;
      unread.set(id, now);
      if (now && !before) mark(id);
    },
    event(id, event) {
      if (event.kind !== "turnEnded" && event.kind !== "requestOpened") return;
      if (unread.get(id) && (event.seq ?? 0) > (marked.get(id) ?? 0)) mark(id);
    },
    suppress: (id) => suppressed.add(id),
    release: (id) => suppressed.delete(id),
    forget(id) {
      unread.delete(id);
      suppressed.delete(id);
      marked.delete(id);
    },
  };
}
