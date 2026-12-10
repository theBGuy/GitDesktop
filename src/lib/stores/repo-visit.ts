import { useState } from "react";
import { useUiStore } from "./ui";

/**
 * Names the repository visit a panel renders: the store's `repoVisit` and the
 * panel's `repoPath`. A panel kept mounted under `<Activity>` may never render
 * a switch away and back (hidden, it renders late if at all, so both moves can
 * land before it does), while every landing that applies the cross-repository
 * reset advances the visit, so per-visit state keys on this, never on
 * `repoPath` alone. The path stays in it so a prop move with no landing still
 * counts as a new visit.
 */
export function useRepoVisitKey(repoPath: string): string {
  const visit = useUiStore((s) => s.repoVisit);
  return `${visit}\n${repoPath}`;
}

/**
 * Runs `reset` in the render that first sees another `useRepoVisitKey`, so the
 * panel's per-visit state is cleared before the new visit's first commit and
 * never paints over it (React's adjust-state-while-rendering pattern). React
 * re-renders before committing, so `reset` runs once per new key in the render
 * React keeps. `reset` may only call the calling component's own state
 * setters: no ref, store or DOM write, since a render can be discarded and run
 * again.
 */
export function useRepoVisitReset(repoPath: string, reset: () => void): void {
  const key = useRepoVisitKey(repoPath);
  const [seen, setSeen] = useState(key);
  if (seen !== key) {
    setSeen(key);
    reset();
  }
}
