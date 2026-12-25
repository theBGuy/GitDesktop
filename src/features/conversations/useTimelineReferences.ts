import { useForgeStatus } from "@/lib/git/queries";
import { useLensState } from "@/lib/repo-lens/queries";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";

/** How a timeline's reference chips open. Both keys are required, so a caller can't
 *  leave one out without saying so. */
export interface TimelineReferences {
  /** Opens a reference in the app; undefined when no number can be trusted there. */
  onOpenRef: ((kind: "pr" | "issue", number: number) => void) | undefined;
  /** The viewed repo's `owner/name`, which tells a same-repo reference apart. */
  selfRepo: string | undefined;
}

/**
 * The reference wiring both activity timelines share. `ForgeStatus.repo` is the
 * ORIGIN slug, so a same-repo verdict holds only under the origin lens: off it, a
 * reference in the fork matches the slug while its number resolves against the
 * upstream repo. Both values are withheld there, so a chip keeps its owner/name
 * prefix and opens on GitHub instead. They are withheld too while a lens input is
 * pending, when "origin" is only a default; a failed one counts as origin, as it does
 * for the whole view. The lens is resolved here so a view can't pass a wrong one.
 */
export function useTimelineReferences(repoPath: string): TimelineReferences {
  const { lens, answered } = useLensState(repoPath);
  const selfRepo = useForgeStatus(repoPath).data?.repo ?? undefined;
  const repoName = useUiStore((s) => s.repoName);
  const openPr = useUiStore((s) => s.openPr);
  const openIssue = useUiStore((s) => s.openIssue);

  // The store's navigators mark their own Back hop and align the list's state tab
  // with the referenced item, which is as often closed as open.
  function openRef(kind: "pr" | "issue", number: number) {
    const name = repoName ?? repoNameFromPath(repoPath);
    if (kind === "pr") {
      openPr({
        kind: "remote",
        repoPath,
        repoName: name,
        ref: String(number),
        section: null,
      });
      return;
    }
    openIssue({ repoPath, repoName: name, number });
  }

  return answered && lens === "origin"
    ? { onOpenRef: openRef, selfRepo }
    : { onOpenRef: undefined, selfRepo: undefined };
}
