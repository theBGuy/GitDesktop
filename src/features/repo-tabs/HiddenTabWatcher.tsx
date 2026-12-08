import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useRunNotifications } from "@/features/actions/useRunNotifications";
import { usePrNotifications } from "@/features/repository/usePrNotifications";
import { forgeStatusOptions, repoStatusOptions } from "@/lib/git/queries";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import type { RepoStatus } from "@/lib/git/types";
import { tabInstanceListed } from "@/lib/repo-tabs/store";
import {
  dropWatcher,
  HIDDEN_TAB_CI_POLL_MS,
  HIDDEN_TAB_COUNT_POLL_MS,
  noteWatcherPoll,
} from "@/lib/repo-tabs/watch";
import { useAiEnabled } from "@/lib/settings/queries";
import {
  AI_NOTIFICATION_KINDS,
  useNotifications,
} from "@/lib/stores/notifications";
import { dockTaskRuns, useTaskRunStore } from "@/lib/stores/taskRun";
import {
  clearTabMark,
  getTabBoundary,
  setTabMark,
  useTabBoundary,
} from "./tab-marks";
import { tabDotCounts } from "./tab-model";

/** Forge status has no interval of its own and its retry path is the window-focus
 *  pass, which never comes while the user works elsewhere: a failed probe would
 *  silence a hidden tab's notifiers until then. */
const FORGE_STATUS_RETRY_MS = 60_000;

// Module-level, so the narrowed result keeps its reference between polls.
function countAndHead(s: RepoStatus) {
  return {
    // A path listed twice (a staged deletion beside its untracked copy) is one
    // changed file.
    count: new Set(s.entries.map((entry) => entry.path)).size,
    branch: s.branch.name,
    upstream: Boolean(s.branch.upstream),
  };
}

function identitiesOf(results: readonly { data?: string }[]) {
  return results.map((r) => r.data);
}

/**
 * One hidden tab's background watcher: a slow changed-file count of `folder`, that
 * folder's PR and CI notifications, the PR-poll proof background sync reads, and
 * the tab's marks. Every mark write is pinned to the tab instance listed when it
 * mounted, and its marks and coverage end with it. Renders nothing.
 */
export function HiddenTabWatcher({
  identity,
  folder,
  mainPath,
}: {
  identity: string;
  folder: string;
  mainPath: string;
}): null {
  const [listed] = useState(() => tabInstanceListed(identity));

  // One observer at 30 s, paused only while the page is hidden; the next poll is
  // the retry.
  const status = useQuery({
    ...repoStatusOptions(folder),
    refetchInterval: HIDDEN_TAB_COUNT_POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
    select: countAndHead,
  });
  const count = status.isError ? null : (status.data?.count ?? null);
  useRunNotifications(folder, {
    head:
      status.data === undefined
        ? undefined
        : { branch: status.data.branch, upstream: status.data.upstream },
    pollMs: HIDDEN_TAB_CI_POLL_MS,
  });

  const { polledAt, hasPrSync, hasPrOpen } = usePrNotifications(folder);
  // A disabled poll (polledAt 0) proves nothing, so its coverage ends at once.
  useEffect(() => {
    if (polledAt > 0)
      noteWatcherPoll(
        identity,
        polledAt,
        { prSync: hasPrSync, prOpen: hasPrOpen },
        folder,
      );
    else dropWatcher(identity);
  }, [identity, polledAt, hasPrSync, hasPrOpen, folder]);
  useEffect(() => () => dropWatcher(identity), [identity]);

  useQuery({
    ...forgeStatusOptions(folder),
    refetchInterval: (query) =>
      query.state.status === "error" ? FORGE_STATUS_RETRY_MS : false,
    refetchIntervalInBackground: true,
  });

  const rows = useNotifications();
  const aiEnabled = useAiEnabled();
  const boundary = useTabBoundary(identity);
  const finished = useTaskRunStore(dockTaskRuns).filter(
    (run) => run.status === "exited",
  );
  const runIdentities = useQueries({
    queries: finished.map((run) => repoIdentityQueryOptions(run.folder)),
    combine: identitiesOf,
  });

  // The boundary is read when the effect runs, never from this render: a host that
  // moved it in the same commit ran its cleanup before this effect.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `boundary` re-runs the write when the stored boundary moves; the write reads it fresh
  useEffect(() => {
    const at = getTabBoundary(identity);
    const dot =
      at === undefined
        ? { unread: 0, tasksFinished: 0 }
        : tabDotCounts({
            identity,
            folders: [mainPath, folder],
            since: at.at,
            ackedRuns: at.ackedRuns,
            rows,
            hiddenKinds: aiEnabled ? null : AI_NOTIFICATION_KINDS,
            runs: finished.map((run, i) => ({
              token: run.token,
              identity: runIdentities[i],
            })),
          });
    setTabMark(identity, listed, { count, ...dot });
  }, [
    identity,
    listed,
    mainPath,
    folder,
    count,
    rows,
    aiEnabled,
    boundary,
    finished,
    runIdentities,
  ]);
  useEffect(() => () => clearTabMark(identity), [identity]);

  return null;
}
