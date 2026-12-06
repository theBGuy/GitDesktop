import { useSyncExternalStore } from "react";
import { normPath } from "@/lib/git/path";
import { useRepoTabs } from "@/lib/repo-tabs/hooks";

// Session-only marks of the tab picks: which tab is opening (one slot, the
// newest press) and which tabs' folders went missing. Nothing here persists.

type Phase = "opening" | "landing";
interface OpeningSlot {
  identity: string;
  phase: Phase;
  /** Object identity of the press that owns the slot. */
  token: object;
  /** The press's claim: false once a newer open or any navigation came. */
  stillCurrent: () => boolean;
  /** What the press asked the route for: the path it was called with and
   *  whether the main checkout was preferred. */
  target: PickTarget;
}
export interface PickTarget {
  path: string;
  preferMain: boolean;
}
interface Snapshot {
  opening: OpeningSlot | null;
  missing: ReadonlyMap<string, string>;
}

let state: Snapshot = { opening: null, missing: new Map() };
const listeners = new Set<() => void>();

function commit(next: Snapshot): void {
  state = next;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => state;

/** The tab named by the open slot, read outside render. */
export function openingIdentity(): string | null {
  return state.opening?.identity ?? null;
}

/** Hands the slot to a new press; returns the press's token. */
export function beginOpening(
  identity: string,
  stillCurrent: () => boolean,
  target: PickTarget,
): object {
  const token = {};
  commit({
    ...state,
    opening: { identity, phase: "opening", token, stillCurrent, target },
  });
  return token;
}

/** Whether a press repeats the pick in the slot, in either phase: a tab press
 *  of the slot's tab, or a row pick of that tab with the same route path and
 *  `preferMain`. Any other row pick of the repository is a new request. */
export function repeatsOpening(
  identity: string,
  row: string | undefined,
  preferMain: boolean,
): boolean {
  const opening = state.opening;
  if (opening?.identity !== identity) return false;
  if (row === undefined) return true;
  return (
    normPath(opening.target.path) === normPath(row) &&
    opening.target.preferMain === preferMain
  );
}

/** The token of a pick still opening whose claim no newer open has retired;
 *  null for a landing, or a pick already retired elsewhere. */
export function liveOpeningToken(): object | null {
  const opening = state.opening;
  if (opening?.phase !== "opening" || !opening.stillCurrent()) return null;
  return opening.token;
}

export function setLandingPhase(token: object): void {
  const opening = state.opening;
  if (opening?.token !== token) return;
  commit({ ...state, opening: { ...opening, phase: "landing" } });
}

/** Clears the slot only while it is still this press's, so a settling older
 *  press never clears a newer one's busy mark. */
export function clearOpening(token: object): void {
  if (state.opening?.token !== token) return;
  commit({ ...state, opening: null });
}

export function markMissing(identity: string, path: string): void {
  const missing = new Map(state.missing);
  missing.set(identity, path);
  commit({ ...state, missing });
}

export function clearMissing(identity: string): void {
  if (!state.missing.has(identity)) return;
  const missing = new Map(state.missing);
  missing.delete(identity);
  commit({ ...state, missing });
}

/** Drops every mark. Tests reset with it between cases. */
export function clearTabOpenState(): void {
  commit({ opening: null, missing: new Map() });
}

/** The busy slot and the missing marks. A missing mark holds only while a tab
 *  with that identity and that path still exists. */
export function useTabOpenState(): {
  opening: { identity: string; phase: Phase } | null;
  missing: ReadonlyMap<string, string>;
} {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  const tabs = useRepoTabs();
  const missing = new Map<string, string>();
  for (const [identity, path] of snapshot.missing) {
    const tab = tabs.find((t) => t.identity === identity);
    if (tab && normPath(tab.path) === normPath(path))
      missing.set(identity, path);
  }
  const opening = snapshot.opening;
  return {
    opening: opening && { identity: opening.identity, phase: opening.phase },
    missing,
  };
}
