import { useRunNotifications } from "@/features/actions/useRunNotifications";
import { useCleanupResolveWorktrees } from "@/features/pulls/useCleanupResolveWorktrees";
import { useWatchPrHeads } from "@/features/pulls/useWatchPrHeads";
import { useUiStore } from "@/lib/stores/ui";
import { usePrNotifications } from "./usePrNotifications";
import { useRepoVisibilityProbe } from "./useRepoVisibilityProbe";

/**
 * The open repository's pollers and start-up sweeps, one instance across repository
 * switches. Mounted beside the repository screen while it is shown, never inside the
 * part the user guide keeps: each takes a mount for a fresh start (a poll's baseline,
 * the branch tips it may act on, a sweep's one run). With a kept baseline, everything
 * that happened under the guide would be reported at once. Renders nothing.
 */
export function RepositoryWatchers() {
  const repoPath = useUiStore((s) => s.repoPath);
  // OS notifications for PR/check and workflow-run events while this repo is open.
  usePrNotifications(repoPath ?? "");
  useRunNotifications(repoPath ?? "");
  // Auto re-review open LOCAL PRs whose head branch gets new commits — pr-sync,
  // gated by the runner's opt-in + the heads that mode already covered. (Remote PR
  // heads come from usePrNotifications above and the background sync poller.)
  useWatchPrHeads(repoPath ?? "");
  // Reclaim any local-PR resolve worktrees leaked by a crash mid-resolve (runs
  // once per repo, after the local-PR list loads so active ones are spared).
  useCleanupResolveWorktrees(repoPath ?? "");
  // Refresh the repo's stored visibility badge on every open (fire-and-forget).
  useRepoVisibilityProbe(repoPath);
  return null;
}
