import { forgeFeatureReady, useForgeStatus } from "@/lib/git/queries";
import { latestRunMode, useLatestRun } from "@/lib/github/actions";
import { useUiStore } from "@/lib/stores/ui";
import { StatusIcon, statusLabel } from "./status";
import {
  useBranchOnRemote,
  useRunNotifyBranch,
  useRunNotifyEnabled,
} from "./useRunNotifications";

/**
 * Glanceable CI status for the current branch's latest run, in the repo header.
 * Renders no badge until gh is ready and a run exists; clicking jumps to the
 * Actions tab with that run selected. While this branch's answer loads, a repo
 * whose last check found runs keeps an empty icon-wide slot, so the badge's
 * arrival doesn't squeeze the branch name. While run notifications are on it
 * renders from the notifier's poll and polls nothing itself.
 */
export function BranchCiBadge({ repoPath }: { repoPath: string }) {
  const gh = useForgeStatus(repoPath);
  // Renders for any provider with CI read implemented — GitHub Actions or GitLab
  // pipelines; useLatestRun routes through the provider-neutral forge_ci_run_list.
  const ciReady = forgeFeatureReady(gh.data, "ci");
  const branch = useRunNotifyBranch(repoPath);
  // The remote list is only worth reading while CI is ready or still resolving:
  // the reserve below gates on the same two arms.
  const onRemote = useBranchOnRemote(repoPath, branch, ciReady || gh.isPending);
  const notifyEnabled = useRunNotifyEnabled(repoPath);
  const mode = latestRunMode(notifyEnabled);
  const latest = useLatestRun(repoPath, ciReady && onRemote, branch, mode);
  const setRepoTab = useUiStore((s) => s.setRepoTab);
  const selectRun = useUiStore((s) => s.selectRun);
  const markLinkHop = useUiStore((s) => s.markLinkHop);

  // Runs are listed by branch name, so a run counts only for a branch that exists
  // on a remote (a live upstream of the same name, or a same-named branch in the
  // cached remote list). A closed gate disables the read but keeps its last
  // answer cached, which would show a frozen run.
  const onRemoteBranch = branch !== null && onRemote;
  const reserveSlot = <span aria-hidden className="w-6.5 shrink-0" />;
  // Under a placeholder the data is another branch's run: it only decides
  // whether to reserve, never what renders; the slot holds while the read is
  // parked offline.
  if (latest.isPlaceholderData) {
    const reserve =
      latest.data != null && onRemoteBranch && (ciReady || gh.isPending);
    return reserve ? reserveSlot : null;
  }
  const run = latest.data;
  if (!run || !onRemoteBranch) return null;
  // A cached run waits in the slot until the forge status answers.
  if (!ciReady) return gh.isPending ? reserveSlot : null;

  return (
    <button
      type="button"
      // Header shrink cascade: in a wide header this badge (shrink-20) shrinks
      // at five times the branch label's rate (shrink-4), weighted by width,
      // until it reaches an icon-wide floor (padding + the size-3.5 icon), with
      // the name truncating inside it; in a compact one the name is hidden and
      // the automatic minimum is that same floor. The title keeps the meaning.
      className="flex shrink-20 items-center @4xl/repo-header:min-w-6.5 gap-1.5 rounded-none px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
      title={`${run.workflowName}: ${statusLabel(run.status, run.conclusion)} — view in Actions`}
      onClick={() => {
        markLinkHop();
        selectRun(run.id);
        setRepoTab("actions");
      }}
    >
      <StatusIcon
        status={run.status}
        conclusion={run.conclusion}
        className="size-3.5"
      />
      <span className="hidden min-w-0 max-w-32 truncate @4xl/repo-header:inline">
        {run.workflowName}
      </span>
    </button>
  );
}
