import { create } from "zustand";

interface ResolvePassState {
  /** The repository whose clean-up of conflict checkouts is over for this visit, or null. */
  endedFor: string | null;
}

/** Whether the clean-up of `useCleanupResolveWorktrees` has ended. What it leaves is what the
 *  list of kept checkouts shows, so that list is read only afterwards. Only the functions below
 *  write it. */
export const useResolvePass = create<ResolvePassState>(() => ({
  endedFor: null,
}));

/** One stay in a repository, from its opening until another one or none is on screen. */
export interface ResolveVisit {
  readonly repo: string;
  /** Its own pass was run or skipped, and none follows it. */
  passDone: () => void;
  end: () => void;
}

// Here and not in the hook: a pass outlives the hook that began it, and it still removes
// checkouts then.
let onScreen: { repo: string; isPassDone: boolean } | null = null;
const running = new Set<{ repo: string }>();

/** The one place that decides `endedFor`. Every change of the two above ends in it. A pass is known
 *  by the path of the checkout on screen, so two worktrees of one repository don't wait for each
 *  other. That costs nothing: a pass takes only what has no row in the list. */
function decide() {
  const repo = onScreen?.isPassDone ? onScreen.repo : "";
  const isOver =
    repo !== "" && ![...running].some((pass) => pass.repo === repo);
  useResolvePass.setState({ endedFor: isOver ? repo : null });
}

/** `isPassDone`: an earlier visit's pass counts for this one too. */
export function beginResolveVisit(
  repo: string,
  isPassDone: boolean,
): ResolveVisit {
  const visit = { repo, isPassDone };
  onScreen = visit;
  decide();
  return {
    repo,
    passDone: () => {
      visit.isPassDone = true;
      decide();
    },
    end: () => {
      if (onScreen === visit) onScreen = null;
      decide();
    },
  };
}

/** Call the answer once the pass has settled, whatever became of its hook. */
export function beginResolvePass(repo: string): () => void {
  const pass = { repo };
  running.add(pass);
  decide();
  return () => {
    running.delete(pass);
    decide();
  };
}
