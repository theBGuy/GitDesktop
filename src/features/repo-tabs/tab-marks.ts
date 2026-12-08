import { useState, useSyncExternalStore } from "react";
import { normPath } from "@/lib/git/path";
import {
  getRepoTabs,
  onRepoTabsChange,
  removalUndone,
} from "@/lib/repo-tabs/store";
import { watchedTabs } from "@/lib/repo-tabs/watch";
import type { TabMark } from "./tab-model";

/** Where a tab's dot starts counting: rows after `at`, and finished runs whose
 *  tokens were not in `ackedRuns` then. */
export interface TabBoundary {
  at: number;
  ackedRuns: ReadonlySet<number>;
}

// Memory only, keyed by normPath(identity). Each change replaces the map, so a
// snapshot read is one reference between changes.
let marks: ReadonlyMap<string, TabMark> = new Map();
let boundaries: ReadonlyMap<string, TabBoundary> = new Map();
// The boundaries of identities no tab has, each with the id of the change whose
// delivery parked it (none when no change made it), kept until the identity is
// listed again. Read by nothing that renders, so changing it publishes nothing.
let parked: ReadonlyMap<string, { boundary: TabBoundary; change?: number }> =
  new Map();
const listeners = new Set<() => void>();

function publish(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const isListed = (key: string) =>
  getRepoTabs().some((tab) => normPath(tab.identity) === key);

function without<V>(
  map: ReadonlyMap<string, V>,
  keep: (key: string) => boolean,
): ReadonlyMap<string, V> {
  const next = new Map([...map].filter(([key]) => keep(key)));
  return next.size === map.size ? map : next;
}

// A mark never outlives its tab, whichever writer missed the close. A boundary
// whose identity leaves the list is parked with the delivering change's id, or
// none when no change made the delivery (a load, a save bringing in another
// instance's list). A rollback that lists it again restores it when
// `removalUndone` holds for that change (unless the tab has a boundary); any
// other re-list discards it, so a deliberate re-add starts fresh and a saved
// close's park stays gone.
const stopListening = onRepoTabsChange((tabs, delivery) => {
  const listed = new Set(tabs.map((tab) => normPath(tab.identity)));
  const nextMarks = without(marks, (key) => listed.has(key));
  let nextBoundaries = without(boundaries, (key) => listed.has(key));
  const nextParked = new Map(parked);
  for (const [key, boundary] of boundaries)
    if (!listed.has(key))
      nextParked.set(key, { boundary, change: delivery?.change });
  for (const key of listed) {
    const kept = nextParked.get(key);
    if (kept === undefined) continue;
    nextParked.delete(key);
    if (
      delivery?.rollback === true &&
      !nextBoundaries.has(key) &&
      removalUndone(key, kept.change)
    )
      nextBoundaries = new Map(nextBoundaries).set(key, kept.boundary);
  }
  parked = nextParked;
  if (nextMarks === marks && nextBoundaries === boundaries) return;
  marks = nextMarks;
  boundaries = nextBoundaries;
  publish();
});

// A dev re-execution of this module would otherwise stack a second listener.
import.meta.hot?.dispose(() => stopListening());

const sameMark = (a: TabMark, b: TabMark) =>
  a.count === b.count &&
  a.unread === b.unread &&
  a.tasksFinished === b.tasksFinished;

const sameBoundary = (a: TabBoundary, b: TabBoundary) =>
  a.at === b.at &&
  a.ackedRuns.size === b.ackedRuns.size &&
  [...a.ackedRuns].every((token) => b.ackedRuns.has(token));

/** Every hidden tab's marks, keyed by normPath(identity); a new Map per change. */
export function useTabMarks(): ReadonlyMap<string, TabMark> {
  return useSyncExternalStore(subscribe, () => marks);
}

export function useTabBoundary(identity: string): TabBoundary | undefined {
  const key = normPath(identity);
  return useSyncExternalStore(subscribe, () => boundaries.get(key));
}

/** The boundary as stored now: the watcher reads it at write time. */
export function getTabBoundary(identity: string): TabBoundary | undefined {
  return boundaries.get(normPath(identity));
}

/** `watchedTabs` behind a render-time latch (the useReopenHint pattern). While
 *  `settled`, recomputes from the inputs and latches that. While unsettled, keeps
 *  the latched set, mapped onto the listed tabs of the same identity in list
 *  order, so a relocated tab's new path flows through and a closed tab drops out.
 *  A first render computes from its inputs either way. `excluded` is the current
 *  identity the latched set was computed against. */
export function useLatchedWatchedTabs<T extends { identity: string }>(
  tabs: readonly T[],
  currentIdentity: string | null,
  settled: boolean,
): { watched: T[]; excluded: string | null } {
  const [latch, setLatch] = useState(() => ({
    watched: watchedTabs(tabs, currentIdentity),
    excluded: currentIdentity,
  }));
  if (settled) {
    const watched = watchedTabs(tabs, currentIdentity);
    if (
      latch.excluded !== currentIdentity ||
      latch.watched.length !== watched.length ||
      latch.watched.some((tab, i) => tab !== watched[i])
    )
      setLatch({ watched, excluded: currentIdentity });
    return { watched, excluded: currentIdentity };
  }
  const latched = new Set(latch.watched.map((tab) => normPath(tab.identity)));
  return {
    watched: tabs.filter((tab) => latched.has(normPath(tab.identity))),
    excluded: latch.excluded,
  };
}

/** Writes only while `listed()` is true AND a tab with `identity` is listed. */
export function setTabMark(
  identity: string,
  listed: () => boolean,
  mark: TabMark,
): void {
  const key = normPath(identity);
  if (!listed() || !isListed(key)) return;
  const prior = marks.get(key);
  if (prior !== undefined && sameMark(prior, mark)) return;
  marks = new Map(marks).set(key, {
    count: mark.count,
    unread: mark.unread,
    tasksFinished: mark.tasksFinished,
  });
  publish();
}

export function clearTabMark(identity: string): void {
  const key = normPath(identity);
  if (!marks.has(key)) return;
  marks = without(marks, (k) => k !== key);
  publish();
}

/** Sets the boundary only when the identity is listed and has none. */
export function ensureTabBoundary(
  identity: string,
  boundary: TabBoundary,
): void {
  const key = normPath(identity);
  if (boundaries.has(key) || !isListed(key)) return;
  boundaries = new Map(boundaries).set(key, boundary);
  publish();
}

/** Replaces the boundary of a listed identity, or the parked one of an identity
 *  no tab has: closing the current tab moves its boundary after it left the list. */
export function moveTabBoundary(identity: string, boundary: TabBoundary): void {
  const key = normPath(identity);
  if (!isListed(key)) {
    const kept = parked.get(key);
    if (kept !== undefined && !sameBoundary(kept.boundary, boundary))
      parked = new Map(parked).set(key, { ...kept, boundary });
    return;
  }
  const prior = boundaries.get(key);
  if (prior !== undefined && sameBoundary(prior, boundary)) return;
  boundaries = new Map(boundaries).set(key, boundary);
  publish();
}

export function __resetTabMarksForTests(): void {
  marks = new Map();
  boundaries = new Map();
  parked = new Map();
  publish();
}
