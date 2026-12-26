import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { maybeFireSync } from "@/lib/automations/sync";
import { gitBranchTips } from "@/lib/git/api";
import { branchTipPairs, tipInPairs } from "@/lib/git/branch-tip-pairs";
import { useLocalPrs } from "@/lib/pulls/queries";
import { useSettings } from "@/lib/settings/queries";
import { settingsDoubt } from "@/lib/settings/trust";

/**
 * Watches each OPEN LOCAL PR's head branch for new commits and fires a `pr-sync`
 * automation event when a head advances. Polls all open local PRs' head tips in
 * one `git_branch_tips` call — fast (10 s) and fires the moment you commit. (For
 * remote PRs, `usePrNotifications` watches the GitHub head OID, which also covers
 * heads that aren't local — forks / pushed elsewhere.) `maybeFireSync` debounces
 * by head; the runner gates whether to actually re-review. Mount once per repo.
 * Both the poll and the dispatch are paused while AI features are hidden, and until
 * settings that are the user's have been read.
 */
export function useWatchPrHeads(repoPath: string) {
  // This poll exists only to feed automations, so it stops entirely while they pause,
  // and cached tips can't dispatch. `maybeFireSync` counts a head as fired also when the
  // runner skips it with AI hidden, so nothing reaches it before the runner would act.
  const { data: settings } = useSettings();
  const automationsOn =
    settings !== undefined && !settings.hideAi && !settingsDoubt(settings);
  const prs = useLocalPrs(repoPath);
  const openPrs = useMemo(
    () => (prs.data ?? []).filter((p) => p.status === "open"),
    [prs.data],
  );
  const headBranches = useMemo(
    () => [...new Set(openPrs.map((p) => p.head))].sort(),
    [openPrs],
  );
  // A new turn at each mount and each change of what is watched, a return to it included. In
  // the tips' key it keeps out what was read or asked before: a head may have moved since. A
  // cache time of 0 wouldn't, since a poll still under way is joined again.
  const watched = JSON.stringify([automationsOn, repoPath, headBranches]);
  const newTurn = () => ({ watched, id: crypto.randomUUID() });
  const [turn, setTurn] = useState(newTurn);
  if (turn.watched !== watched) setTurn(newTurn());

  const tips = useQuery({
    queryKey: ["branch-tips", repoPath, headBranches, turn.id],
    queryFn: () => gitBranchTips(repoPath, headBranches).then(branchTipPairs),
    enabled: Boolean(repoPath) && headBranches.length > 0 && automationsOn,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    // The read rejects when git fails, and the next poll is its retry.
    retry: false,
    // A local git read: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });

  // Once per completed poll, not once per answer: an equal answer keeps `data`'s identity,
  // and a head that the runner gave back unlooked-at waits for the next run of this.
  useEffect(() => {
    if (!automationsOn) return;
    const data = tips.data;
    if (!data || tips.dataUpdatedAt === 0) return;
    for (const pr of openPrs) {
      const head = tipInPairs(data, pr.head);
      if (!head) continue;
      maybeFireSync({
        repoPath,
        kind: "local",
        ref: pr.id,
        currentHeadSha: head,
        base: pr.base,
        head: pr.head,
        title: pr.title,
        body: pr.body,
        commitSubjects: [],
      });
    }
  }, [tips.data, tips.dataUpdatedAt, openPrs, repoPath, automationsOn]);
}
