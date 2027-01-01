import { create } from "zustand";
import { isAppError } from "@/lib/tauri/invoke";
import { useUiStore } from "./ui";

/** A reapply that conflicted, recorded so the banner can name its cause and offer
 *  the kept backup stash once every conflict is resolved. */
export interface StashReapplyMarker {
  /** The ui store's repoPath spelling at record time. */
  repoPath: string;
  /** Full hex object id of the kept backup stash entry (40, or 64 in SHA-256 repos). */
  stashSha: string;
  /** The backup holds versions that were staged. */
  holdsStaged: boolean;
  /** Lower-case operation word ("pull", "update", "merge", "rebase", "switch"). */
  operationLabel: string;
  /** Optional target phrase, e.g. "master", "origin/main", "feature/x". */
  detail?: string;
  /** Joins detail to the label. Default "from"; rebase passes "onto", switch "to". */
  detailPreposition?: string;
  /** Date.now() at record time — the freshness gate's anchor. The marker is
   *  recorded after the compound's `onSettled` invalidation fired, whose default
   *  `cancelRefetch` restarts any status/stash-count fetch in flight mid-compound,
   *  so a read stamped later than this carries post-compound data. The one gap: a
   *  FIRST-ever fetch started mid-compound dedupes instead of restarting, and could
   *  land later carrying pre-pop data — it needs a repo view that never read status
   *  or stash count before running the compound. */
  recordedAt: number;
}

/** One repository's offer sits in `marker` or, while a discard runs there, in `held`: never
 *  in both, so no screen can offer to drop what may be the only copy left. */
interface StashReapplyMarkerState {
  /** The last reapply that conflicted, until its backup stash is dropped or kept: the one
   *  field a screen may read. In memory only: a restart falls back to the banner's generic
   *  conflict copy. */
  marker: StashReapplyMarker | null;
  /** The marker of a repository where a discard runs. Only this store reads it. */
  held: StashReapplyMarker | null;
  /** How many discards run, by repository path; none has no entry. */
  discards: ReadonlyMap<string, number>;
  /** How many discards ended other than refused, by repository path. It only grows. */
  ended: ReadonlyMap<string, number>;
  /** Takes `marker` only while `endedBefore`, `discardsEndedIn` read right before its
   *  compound started, still holds: a discard that ended since can have left the backup as
   *  the only copy. An earlier marker there then goes as well. */
  record: (marker: StashReapplyMarker, endedBefore: number) => void;
  clear: () => void;
  /** Retires `repoPath`'s marker: a later stash or reapply in that repo makes it
   *  describe the wrong event (and its backup no longer sits on top). */
  clearFor: (repoPath: string) => void;
  /** Retires the marker of a stash that is gone from `repoPath`'s list. */
  clearStash: (repoPath: string, stashSha: string) => void;
  /** `withoutDropOffer`'s two ends. Each is one update: a state in between would show. */
  beginDiscard: (repoPath: string) => void;
  endDiscard: (repoPath: string, refused: boolean) => void;
}

/** What `s` keeps once the markers that `isStale` names are gone. */
const without = (
  s: StashReapplyMarkerState,
  isStale: (marker: StashReapplyMarker) => boolean,
) => ({
  marker: s.marker && isStale(s.marker) ? null : s.marker,
  held: s.held && isStale(s.held) ? null : s.held,
});

export const useStashReapplyMarker = create<StashReapplyMarkerState>()(
  (set) => {
    const plusOne = (counts: ReadonlyMap<string, number>, repoPath: string) =>
      new Map(counts).set(repoPath, (counts.get(repoPath) ?? 0) + 1);
    return {
      marker: null,
      held: null,
      discards: new Map(),
      ended: new Map(),
      record: (marker, endedBefore) =>
        set((s) => {
          const { repoPath } = marker;
          if ((s.ended.get(repoPath) ?? 0) !== endedBefore)
            return without(s, (m) => m.repoPath === repoPath);
          return s.discards.has(repoPath)
            ? { marker: null, held: marker }
            : { marker, held: null };
        }),
      clear: () => set({ marker: null }),
      clearFor: (repoPath) =>
        set((s) => without(s, (m) => m.repoPath === repoPath)),
      clearStash: (repoPath, stashSha) =>
        set((s) =>
          without(s, (m) => m.repoPath === repoPath && m.stashSha === stashSha),
        ),
      beginDiscard: (repoPath) =>
        set((s) => ({
          discards: plusOne(s.discards, repoPath),
          ...(s.marker?.repoPath === repoPath && {
            marker: null,
            held: s.marker,
          }),
        })),
      endDiscard: (repoPath, refused) =>
        set((s) => {
          const discards = new Map(s.discards);
          const others = (discards.get(repoPath) ?? 1) - 1;
          if (others > 0) discards.set(repoPath, others);
          else discards.delete(repoPath);
          const ended = refused ? s.ended : plusOne(s.ended, repoPath);
          const counts = { discards, ended };
          if (s.held?.repoPath !== repoPath) return counts;
          if (!refused) return { ...counts, held: null };
          return others > 0
            ? counts
            : { ...counts, marker: s.held, held: null };
        }),
    };
  },
);

/** The number `record` asks for: read it right before a stash-and-reapply starts. */
export const discardsEndedIn = (repoPath: string): number =>
  useStashReapplyMarker.getState().ended.get(repoPath) ?? 0;

/** Runs Discard all changes with `repoPath`'s drop offer out of sight, since the backup can
 *  be the only copy left from its first file on. Only a discard refused before it began
 *  (`invalidArgument`, `busy`) lets the offer return, once no other one runs there. */
export async function withoutDropOffer<T>(
  repoPath: string,
  discard: () => Promise<T>,
): Promise<T> {
  const { beginDiscard, endDiscard } = useStashReapplyMarker.getState();
  let refused = false;
  beginDiscard(repoPath);
  try {
    return await discard();
  } catch (e) {
    refused =
      isAppError(e) && (e.kind === "invalidArgument" || e.kind === "busy");
    throw e;
  } finally {
    endDiscard(repoPath, refused);
  }
}

// In-memory per-repo state in a separate store: ui.ts's CROSS_REPO_RESET cannot
// reach it, so it clears itself on any repo change. The two counts stay: a discard
// or a reapply goes on, and the user can come back to its repository.
useUiStore.subscribe((s, prev) => {
  if (s.repoPath === prev.repoPath) return;
  const { marker, held } = useStashReapplyMarker.getState();
  if (marker || held) {
    useStashReapplyMarker.setState({ marker: null, held: null });
  }
});
