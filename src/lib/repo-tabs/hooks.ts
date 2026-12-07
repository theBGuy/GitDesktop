import { useQuery } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { normPath } from "@/lib/git/path";
import { peekRepoIdentity } from "@/lib/git/repo-identity";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import { useUiStore } from "@/lib/stores/ui";
import { type RepoTabEntry, tabWithIdentity } from "./list";
import {
  getRepoTabs,
  loadRepoTabs,
  onRepoTabsChange,
  onRepoTabsLoadSettled,
  repoTabsLoadSettled,
} from "./store";

export function useRepoTabs(): readonly RepoTabEntry[] {
  return useSyncExternalStore(onRepoTabsChange, getRepoTabs);
}

/** repoTabsLoadSettled(), reactive. Mounting it joins or starts the load, and
 *  while mounted a window focus and each repository open call it again, which
 *  reads anew only after a failed read: a loaded list returns at once and a read
 *  in flight is joined. */
export function useRepoTabsLoaded(): boolean {
  useEffect(() => {
    void loadRepoTabs();
    const retry = () => {
      void loadRepoTabs();
    };
    window.addEventListener("focus", retry);
    const offOpen = useUiStore.subscribe((s, prev) => {
      if (s.repoPath !== null && s.repoPath !== prev.repoPath) retry();
    });
    return () => {
      window.removeEventListener("focus", retry);
      offOpen();
    };
  }, []);
  return useSyncExternalStore(onRepoTabsLoadSettled, repoTabsLoadSettled);
}

/** The open repository's tab, and whether that answer is final for the path.
 *  Every read is keyed on the live `repoPath`, so nothing from a path the user
 *  left can answer: the identity query observer is what re-renders once the
 *  open path resolves, and the session memo only covers the first frame. */
function useOpenRepoTab(): {
  repoPath: string | null;
  tab: RepoTabEntry | null;
  decided: boolean;
} {
  const repoPath = useUiStore((s) => s.repoPath);
  const tabs = useRepoTabs();
  const read = useQuery(repoIdentityQueryOptions(repoPath));
  if (repoPath === null) return { repoPath, tab: null, decided: true };
  const at = normPath(repoPath);
  const byPath = tabs.find((t) => normPath(t.path) === at);
  const identity = read.data ?? peekRepoIdentity(repoPath);
  const byIdentity =
    identity === undefined ? undefined : tabWithIdentity(tabs, identity);
  const tab = byPath ?? byIdentity ?? null;
  // An errored identity read is settled: the open repository then has no tab.
  const decided =
    byPath !== undefined || identity !== undefined || read.isError;
  return { repoPath, tab, decided };
}

/** The tab of the open repository: main-path match, then identity. null when it has
 *  none, none is open, or its identity is not known yet. Never a previous tab. */
export function useCurrentTab(): RepoTabEntry | null {
  return useOpenRepoTab().tab;
}

/** True when no repository is open. Otherwise false until repoTabsLoadSettled() is true
 *  (the BOUNDED signal: a hung store open still turns it true at REPO_TABS_LOAD_BOUND_MS)
 *  and the open repository's tab is decided: matched by path, or its identity known,
 *  or its identity read failed. */
export function useCurrentTabSettled(): boolean {
  const { repoPath, decided } = useOpenRepoTab();
  const loaded = useSyncExternalStore(
    onRepoTabsLoadSettled,
    repoTabsLoadSettled,
  );
  if (repoPath === null) return true;
  return loaded && decided;
}
