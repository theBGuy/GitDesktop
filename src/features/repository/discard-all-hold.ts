import type { RepoOpState } from "@/lib/git/types";
import { activeRepoOp } from "./conflict-banner-state";

/** Why "Discard all changes" is held: a sentence for a tooltip or a toast, and
 *  a hint for a menu item's label, which can't carry a tooltip. */
export interface DiscardAllHold {
  reason: string;
  hint: string;
}

const GIT_AM_HOLD: DiscardAllHold = {
  reason:
    "Can't discard all changes while git am is applying patches. Finish it, or run git am --abort in a terminal first.",
  hint: " (finish or abort git am in a terminal first)",
};

/** Null while nothing holds it. A state never read, or one the backend couldn't
 *  read and reports as idle, holds nothing: the backend refuses by itself.
 *  Conflicts with no operation behind them don't count, since discarding is a
 *  way out of those.
 *  KEEP IN STEP with `discard_all_refusal` in `src-tauri/src/git/ops.rs`: the
 *  same sentences, and the same operation named when several flags are set. */
export function discardAllHold(
  opState: RepoOpState | undefined,
): DiscardAllHold | null {
  const op = activeRepoOp(opState);
  if (op === null) return null;
  if (op === "rebase" && opState?.rebaseStop === "am") return GIT_AM_HOLD;
  return {
    reason: `Can't discard all changes while a ${op} is in progress. Finish or abort it first.`,
    hint: ` (finish or abort the ${op} first)`,
  };
}
