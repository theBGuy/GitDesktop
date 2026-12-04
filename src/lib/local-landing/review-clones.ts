import { useSyncExternalStore } from "react";
import type { MyWorkItem } from "@/lib/git/types";
import { urlAuthority } from "@/lib/local-landing/match";

/**
 * Review clones in flight, keyed by REPOSITORY: a clone outlives the dialog and
 * the screen that started it, and a second pull request of the same repository
 * must neither start another clone nor reopen the dialog while one runs.
 * Module-level, read in render through {@link useReviewClonesInFlight}.
 */

/** One running clone. `dismissed` flips when its dialog closes or its screen
 *  unmounts, so its settle speaks through a toast instead of the dialog. */
export interface ReviewCloneRun {
  dismissed: boolean;
}

const runs = new Map<string, ReviewCloneRun>();
const listeners = new Set<() => void>();
// Replaced on every change, so `useSyncExternalStore` sees a new snapshot only
// when the set itself changed.
let snapshot: ReadonlySet<string> = new Set();

function publish() {
  snapshot = new Set(runs.keys());
  for (const listener of listeners) listener();
}

/** The repository an item's clone would make: provider, the item URL's
 *  authority (its host when the URL has none) and the full repository path, the
 *  last two compared case-insensitively. The authority keeps a port the host
 *  field drops, so two servers on one host never share a run. */
export function reviewCloneKey(
  item: Pick<MyWorkItem, "provider" | "host" | "url" | "repoFullName">,
): string {
  const authority = urlAuthority(item.url) ?? item.host;
  return `${item.provider}|${authority.toLowerCase()}|${item.repoFullName.toLowerCase()}`;
}

/** Starts a run for `key`, or null when one is already in flight. */
export function beginReviewClone(key: string): ReviewCloneRun | null {
  if (runs.has(key)) return null;
  const run: ReviewCloneRun = { dismissed: false };
  runs.set(key, run);
  publish();
  return run;
}

/** Whether `key`'s clone is in flight, for handlers (render reads the hook). */
export function isReviewCloneInFlight(key: string): boolean {
  return runs.has(key);
}

export function endReviewClone(key: string): void {
  if (runs.delete(key)) publish();
}

export function dismissReviewClone(key: string): void {
  const run = runs.get(key);
  if (run) run.dismissed = true;
}

export function dismissAllReviewClones(): void {
  for (const run of runs.values()) run.dismissed = true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => snapshot;

/** The keys of the clones in flight. */
export function useReviewClonesInFlight(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getSnapshot);
}

/** Drops every run, for tests whose clones never settle. */
export function __resetReviewClonesForTests(): void {
  runs.clear();
  publish();
}
