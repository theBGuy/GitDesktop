import { normPath } from "@/lib/git/path";
import { useUserWorktrees } from "@/lib/git/queries";
import { useRepoAlias, useSettings } from "@/lib/settings/queries";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";

export interface OpenRepoLabel {
  /** The alias, else the main folder's name even inside a linked worktree, else the store's repoName, else "Repository". */
  label: string;
  /** The open checkout's folder name when it is a linked worktree and both list entries resolved; else null. */
  worktreeName: string | null;
  /** What the picker highlights: the main row's own spelling inside a linked worktree, falling back to the checkout; else repoPath. */
  pickerCurrentPath: string | null;
}

/** How the open repository is named wherever it is shown: the header picker
 *  and the tab strip read this one derivation so they never disagree. */
export function useOpenRepoLabel(): OpenRepoLabel {
  const repoName = useUiStore((s) => s.repoName);
  const repoPath = useUiStore((s) => s.repoPath);
  // In a linked worktree `repoPath` names the worktree FOLDER, so the label
  // would forget which repository you're in: line 1 keeps the repo, the
  // worktree drops to a subtitle. Unconditional: this is a cheap local
  // `git worktree list`.
  const worktrees = useUserWorktrees(repoPath ?? "");
  const worktreeList = worktrees.data ?? [];
  const activeNorm = normPath(repoPath ?? "");
  const currentWt = worktreeList.find((w) => normPath(w.path) === activeNorm);
  const mainWt = worktreeList.find((w) => w.isMain);
  const inLinkedWorktree = Boolean(currentWt && !currentWt.isMain);
  const settings = useSettings();
  // The alias lookup and the picker's highlight both compare paths by exact
  // string, but git prints forward slashes while the app stores native
  // separators — so resolve the main worktree to its recents row's own spelling
  // before handing it to either.
  const mainRow =
    inLinkedWorktree && mainWt
      ? settings.data?.recentRepos.find(
          (r) => normPath(r.path) === normPath(mainWt.path),
        )
      : undefined;
  const mainRepoPath =
    inLinkedWorktree && mainWt ? (mainRow?.path ?? mainWt.path) : repoPath;
  // The highlight falls back to the CHECKOUT's path when the main workspace has
  // no recents row: a worktree opened via the picker is itself a row, and that
  // row lighting up beats highlighting nothing.
  const pickerCurrentPath =
    inLinkedWorktree && mainWt ? (mainRow?.path ?? repoPath) : repoPath;
  const alias = useRepoAlias(mainRepoPath);

  const label =
    alias ??
    (inLinkedWorktree && mainWt
      ? repoNameFromPath(mainWt.path)
      : (repoName ?? "Repository"));
  // Both sides must resolve — line 1 names the repo from `mainWt` — so a still
  // loading or failed worktree query renders the plain single line.
  const worktreeName =
    inLinkedWorktree && currentWt && mainWt
      ? repoNameFromPath(currentWt.path)
      : null;

  return { label, worktreeName, pickerCurrentPath };
}
