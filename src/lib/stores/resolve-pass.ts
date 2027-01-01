import { create } from "zustand";

interface ResolvePassState {
  /** The repository whose clean-up of conflict checkouts is over for this visit, or null. */
  endedFor: string | null;
  end: (repo: string) => void;
  clear: () => void;
}

/** Whether the clean-up pass of `useCleanupResolveWorktrees` has ended. What it leaves is what
 *  the list of kept checkouts shows, so that list is read only afterwards. The hook alone
 *  writes it. */
export const useResolvePass = create<ResolvePassState>((set) => ({
  endedFor: null,
  end: (repo) => set({ endedFor: repo }),
  clear: () => set({ endedFor: null }),
}));
