import { useSyncExternalStore } from "react";
import { normPath } from "@/lib/git/path";
import { useRepoTabs } from "@/lib/repo-tabs/hooks";

// Session-only marks of the tab picks: which tab is opening (one slot, the
// newest press) and which tabs' folders went missing, plus the strip's cell
// keys. Nothing here persists.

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
  /** A re-pointed tab's cell key, moved to the identity the tab now shows, so
   *  the strip keeps that cell's node (and focus on it) across the re-point. */
  carried: ReadonlyMap<string, string>;
  /** Raised each time a re-point takes an identity's key away, so a later tab
   *  of that identity never draws a key a live cell still holds. */
  generation: ReadonlyMap<string, number>;
}

const emptySnapshot = (): Snapshot => ({
  opening: null,
  missing: new Map(),
  carried: new Map(),
  generation: new Map(),
});

let state: Snapshot = emptySnapshot();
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

/** Whether the slot holds a pick in its landing phase. */
export function landingPhasePending(): boolean {
  return state.opening?.phase === "landing";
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

/** A cell key is `<generation>:<identity>`: the number before the first colon
 *  reads the pair back exactly, so no raw identity is ever a key. */
function keyOf(s: Snapshot, identity: string): string {
  return (
    s.carried.get(identity) ?? `${s.generation.get(identity) ?? 0}:${identity}`
  );
}

/** A tab re-pointed from `from` to `to`: its key moves to `to` (moved, never
 *  copied, so one identity holds it) and both identities' missing marks go. */
export function noteRetarget(from: string, to: string): void {
  const carried = new Map(state.carried);
  carried.set(to, keyOf(state, from));
  carried.delete(from);
  const generation = new Map(state.generation);
  generation.set(from, (state.generation.get(from) ?? 0) + 1);
  const missing = new Map(state.missing);
  missing.delete(from);
  missing.delete(to);
  commit({ ...state, carried, generation, missing });
}

/** Drops the carried keys of identities no longer listed; only bounds the map. */
export function releaseCellKeys(listed: readonly string[]): void {
  const keep = new Set(listed);
  const stale = [...state.carried.keys()].filter((id) => !keep.has(id));
  if (stale.length === 0) return;
  const carried = new Map(state.carried);
  for (const id of stale) carried.delete(id);
  commit({ ...state, carried });
}

/** Drops every mark and cell key. Tests reset with it between cases. */
export function clearTabOpenState(): void {
  commit(emptySnapshot());
}

/** The busy slot, the missing marks and the cell keys. A missing mark holds
 *  only while a tab with that identity and that path still exists. */
export function useTabOpenState(): {
  opening: { identity: string; phase: Phase } | null;
  missing: ReadonlyMap<string, string>;
  cellKey: (identity: string) => string;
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
    cellKey: (identity) => keyOf(snapshot, identity),
  };
}
