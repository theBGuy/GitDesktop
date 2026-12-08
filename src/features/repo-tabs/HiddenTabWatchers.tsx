import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { normPath } from "@/lib/git/path";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import { useReopenHint } from "@/lib/last-checkout/hint";
import {
  useCurrentTab,
  useCurrentTabSettled,
  useRepoTabs,
} from "@/lib/repo-tabs/hooks";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";
import {
  WATCH_IDENTITY_RECHECK_MS,
  WATCH_START_STAGGER_MS,
} from "@/lib/repo-tabs/watch";
import { useSettings } from "@/lib/settings/queries";
import { dockTaskRuns, useTaskRunStore } from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import { HiddenTabWatcher } from "./HiddenTabWatcher";
import {
  ensureTabBoundary,
  moveTabBoundary,
  useLatchedWatchedTabs,
} from "./tab-marks";
import { tabViews } from "./tab-model";

/** Every repository's finished dock runs as of now: a boundary acknowledges
 *  them, so only runs finishing after it light a dot. */
function ackedRunsNow(): ReadonlySet<number> {
  return new Set(
    dockTaskRuns(useTaskRunStore.getState())
      .filter((run) => run.status === "exited")
      .map((run) => run.token),
  );
}

/** The keys allowed to start, admitting at most one per WATCH_START_STAGGER_MS in
 *  the order given, so a launch never starts every watcher's reads at once. A
 *  key that leaves `keys` is forgotten and waits its turn again if it returns. */
function useStaggeredStarts(keys: readonly string[]): ReadonlySet<string> {
  const [admitted, setAdmitted] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const lastStartAt = useRef(Number.NEGATIVE_INFINITY);
  const current = new Set(keys);
  if ([...admitted].some((key) => !current.has(key)))
    setAdmitted(new Set([...admitted].filter((key) => current.has(key))));
  const next = keys.find((key) => !admitted.has(key)) ?? null;
  // Keyed on the next key alone: when it stops being watched the timer is
  // cleared, so a fire only ever admits a key that is still watched.
  useEffect(() => {
    if (next === null) return;
    const admit = () => {
      lastStartAt.current = Date.now();
      setAdmitted((prior) => new Set(prior).add(next));
    };
    const wait = lastStartAt.current + WATCH_START_STAGGER_MS - Date.now();
    if (wait <= 0) {
      admit();
      return;
    }
    const timer = setTimeout(admit, wait);
    return () => clearTimeout(timer);
  }, [next]);
  return admitted;
}

/** Whether `read` answered `identity` (normPath-equal); an errored or pending
 *  read never does. */
function answers(
  read: { data?: string; isError: boolean },
  identity: string,
): boolean {
  return (
    !read.isError &&
    read.data !== undefined &&
    normPath(read.data) === normPath(identity)
  );
}

/** One watched tab's folder: the reopen hint's worktree while it holds the tab's
 *  repository, else the tab's main folder while that does, else none. Both reads
 *  re-check every WATCH_IDENTITY_RECHECK_MS, page hidden or not, so a folder that
 *  changed hands stops being read under this tab within one identity memo window
 *  plus one re-check while re-checks answer. A failing re-check keeps the last
 *  confirmed answer until the first re-check after the read's grace (two memo
 *  windows) runs out. A folder whose common git directory is now elsewhere
 *  answers its re-check with the new one, so the grace only carries a folder
 *  whose reads fail; a repository replaced in place at the same path keeps the
 *  identity, which is that directory's path. */
function TabWatch({
  tab,
  rowPath,
  repoPath,
}: {
  tab: RepoTabEntry;
  rowPath: string;
  repoPath: string | null;
}): ReactNode {
  const hint = useReopenHint(rowPath, repoPath, false);
  const hintPath = hint?.path ?? null;
  // A cached answer naming another repository re-reads on mount: a tab healed
  // to a new identity mounts here anew, and its re-read skips the query's stale
  // window (the resolver's memo can still answer it).
  const recheck = (query: { state: { data?: string } }) =>
    query.state.data !== undefined &&
    normPath(query.state.data) !== normPath(tab.identity)
      ? "always"
      : true;
  const hintRead = useQuery({
    ...repoIdentityQueryOptions(hintPath),
    refetchInterval: WATCH_IDENTITY_RECHECK_MS,
    refetchIntervalInBackground: true,
    refetchOnMount: recheck,
  });
  const mainRead = useQuery({
    ...repoIdentityQueryOptions(tab.path),
    refetchInterval: WATCH_IDENTITY_RECHECK_MS,
    refetchIntervalInBackground: true,
    refetchOnMount: recheck,
  });
  // A null hint's read is disabled and stays pending for good: only a real
  // hint is waited on.
  if (hintPath !== null && hintRead.isPending) return null;
  let folder: string;
  if (hintPath !== null && answers(hintRead, tab.identity)) folder = hintPath;
  else if (answers(mainRead, tab.identity)) folder = tab.path;
  else return null;
  return (
    <HiddenTabWatcher
      key={normPath(folder)}
      identity={tab.identity}
      folder={folder}
      mainPath={tab.path}
    />
  );
}

/**
 * The background watchers of the hidden repository tabs: the first
 * HIDDEN_TAB_WATCH_CAP tabs that aren't the open repository's, in strip order,
 * one tab's watch (its folder resolution) admitted per WATCH_START_STAGGER_MS;
 * tabs admitted earlier whose identity reads settle together start their
 * watchers together. Also keeps each tab's dot boundary: set when the tab is
 * first listed, moved to now whenever it stops being current. Mounted at App
 * level, outside every `<Activity>` boundary, since a hidden panel runs no
 * effects. Renders only watchers.
 */
export function HiddenTabWatchers(): ReactNode {
  const tabs = useRepoTabs();
  const current = useCurrentTab();
  const settled = useCurrentTabSettled();
  const recents = useSettings().data?.recentRepos;
  const repoPath = useUiStore((s) => s.repoPath);
  const currentIdentity = current?.identity ?? null;
  // The store's own array: the latch compares tab objects by reference.
  const { watched } = useLatchedWatchedTabs(tabs, currentIdentity, settled);
  const started = useStaggeredStarts(
    watched.map((tab) => normPath(tab.identity)),
  );

  useEffect(() => {
    const boundary = { at: Date.now(), ackedRuns: ackedRunsNow() };
    for (const tab of tabs) ensureTabBoundary(tab.identity, boundary);
  }, [tabs]);
  useEffect(() => {
    if (currentIdentity === null) return;
    return () =>
      moveTabBoundary(currentIdentity, {
        at: Date.now(),
        ackedRuns: ackedRunsNow(),
      });
  }, [currentIdentity]);

  const rowPaths = new Map(
    tabViews(tabs, recents).map((view) => [
      normPath(view.identity),
      view.rowPath,
    ]),
  );
  return watched.map((tab) => {
    const key = normPath(tab.identity);
    return started.has(key) ? (
      <TabWatch
        key={key}
        tab={tab}
        rowPath={rowPaths.get(key) ?? tab.path}
        repoPath={repoPath}
      />
    ) : null;
  });
}
