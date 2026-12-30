// Runtime-import-free on purpose: scripts/conflict-banner-state.test.mjs loads this module
// under Node's type stripping, which resolves no path aliases. The statement-level
// type imports below are erased; an inline `import { type … }` would not be.
import type { RepoOp, RepoOpState } from "@/lib/git/types";
import type { StashReapplyMarker } from "@/lib/stores/stash-reapply-marker";

/** "update from master" / "pull" / "rebase onto main" / "switch to feature/x" —
 *  shared by the banner tail ("The {opPhrase} finished.") and the confirm body
 *  ("saved before the {opPhrase}"). */
export function opPhrase(
  m: Pick<
    StashReapplyMarker,
    "operationLabel" | "detail" | "detailPreposition"
  >,
): string {
  if (!m.detail) return m.operationLabel;
  return `${m.operationLabel} ${m.detailPreposition ?? "from"} ${m.detail}`;
}

export type StashBannerState =
  /** Render exactly what renders without a marker. */
  | { kind: "none" }
  | { kind: "conflicted"; lead: string; tail: string }
  | { kind: "resolved"; lead: string; tail: string; announcement: string };

/** The `RepoOpState` flags that name an operation. Derived, so a renamed field
 *  breaks here; `editPaused` and `rebaseStop` are excluded because they qualify
 *  `rebasing` rather than naming an op of their own. */
type RepoOpFlag = Exclude<keyof RepoOpState, "editPaused" | "rebaseStop">;

/** Which op the banner names. `RepoOpState`'s flags are independent booleans and
 *  the banner shows one op, so the precedence lives here rather than in a
 *  ternary chain that has to be re-read every time an op is added. */
const OP_BY_FLAG: readonly (readonly [RepoOpFlag, RepoOp])[] = [
  ["merging", "merge"],
  ["rebasing", "rebase"],
  ["cherryPicking", "cherry-pick"],
  ["reverting", "revert"],
];

/** Kept beside the deriver so the pure suite pins its precedence. At a rebase
 *  stopped on a merge instruction the backend reports stop kind "merge" unless
 *  it can prove MERGE_HEAD is not that step's own. The rebase commands conclude
 *  the step's own merge as the rebase intends (Continue keeps a recreated
 *  merge's author and, unless the rebase resets author dates, its date; a
 *  resolution equal to HEAD is recorded first, with that author only when the
 *  step's own merge is proven and its line names an original commit, else
 *  under the current user; Abort restores the branch), so
 *  "merge" names the rebase; a MERGE_HEAD proven foreign, or any MERGE_HEAD
 *  beside an unreadable done file, reports "other" and names the merge. */
export function activeRepoOp(opState: RepoOpState | undefined): RepoOp | null {
  if (opState?.rebasing && opState.rebaseStop === "merge") return "rebase";
  return OP_BY_FLAG.find(([flag]) => opState?.[flag])?.[1] ?? null;
}

/** The banner's one verb source: its status lines and its toasts read it. */
export const OP_VERBS: Record<RepoOp, string> = {
  merge: "Merging",
  rebase: "Rebasing",
  "cherry-pick": "Cherry-picking",
  revert: "Reverting",
};

const REBASE_STOPPED = "Rebase stopped — Continue or Abort.";

type RebaseStop = NonNullable<RepoOpState["rebaseStop"]>;

/** A `done` line is written before its step runs, so the exec copy can also
 *  show while that exec is still running; it never claims the step failed. */
const REBASE_STOP_TEXT: Record<RebaseStop, string> = {
  pick: `${OP_VERBS.rebase} · no conflicts left`,
  exec: "Rebase stopped after an exec step — Continue or Abort.",
  break: "Rebase paused at a break — Continue when you're ready.",
  edit: REBASE_STOPPED,
  merge: REBASE_STOPPED,
  am: REBASE_STOPPED,
  other: REBASE_STOPPED,
};

export function conflictCount(n: number): string {
  return `${n} conflict${n === 1 ? "" : "s"}`;
}

/** `opStatusText`'s line once no unmerged paths are left. A rebase stop this
 *  build doesn't know, or none yet, reads as plainly stopped. */
export function opStoppedText(
  op: RepoOp,
  rebaseStop: RepoOpState["rebaseStop"] | undefined,
): string {
  if (op !== "rebase") return `${OP_VERBS[op]} · no conflicts left`;
  return rebaseStop != null && Object.hasOwn(REBASE_STOP_TEXT, rebaseStop)
    ? REBASE_STOP_TEXT[rebaseStop]
    : REBASE_STOPPED;
}

/** The banner's status line while `op` is active, outside an edit pause. */
export function opStatusText(
  op: RepoOp,
  conflictedCount: number,
  rebaseStop: RepoOpState["rebaseStop"] | undefined,
): string {
  if (conflictedCount === 0) return opStoppedText(op, rebaseStop);
  return `${OP_VERBS[op]} · ${conflictCount(conflictedCount)}`;
}

export type BannerArgs = {
  op: RepoOp | null;
  conflictedCount: number;
  /** A rebase paused at an `edit` with nothing unmerged. */
  editPaused: boolean;
  rebaseStop: RepoOpState["rebaseStop"] | undefined;
  stash: StashBannerState;
};

/** Planned pauses and a resolved reapply read as info; the rest as warnings. */
export function opInfoTone(a: BannerArgs): boolean {
  const breakPaused =
    a.op === "rebase" && a.conflictedCount === 0 && a.rebaseStop === "break";
  return (
    a.editPaused ||
    breakPaused ||
    (a.op === null && a.stash.kind === "resolved")
  );
}

export type BannerStatus =
  | { kind: "text"; text: string }
  | { kind: "reapply"; lead: string; tail: string };

export function bannerStatus(a: BannerArgs): BannerStatus {
  if (a.editPaused) {
    return {
      kind: "text",
      text: "Rebase paused — amend this commit's changes in Changes, then Continue",
    };
  }
  if (a.op) {
    return {
      kind: "text",
      text: opStatusText(a.op, a.conflictedCount, a.rebaseStop),
    };
  }
  if (a.stash.kind !== "none") {
    return { kind: "reapply", lead: a.stash.lead, tail: a.stash.tail };
  }
  // Unmerged paths with no op to continue (a stash pop or apply, `switch -m`),
  // so the line says where they get resolved.
  const n = a.conflictedCount;
  return {
    kind: "text",
    text: `${conflictCount(n)} — resolve ${n === 1 ? "it" : "them"} in the changes list.`,
  };
}

const RESOLVED_TAIL =
  "Drop the backup stash if your changes look right, or keep it in View stashes.";
const RESOLVED_STAGED_TAIL =
  "The backup stash still holds what you had staged. Drop it if your changes look right, or keep it in View stashes.";

const NONE = { state: { kind: "none" }, clearMarker: false } as const;

/** What the conflict banner says about a recorded stash reapply. Every
 *  marker-derived decision reads only status and stash-count data stamped after
 *  the marker (`> recordedAt`): before that the cached reads are pre-compound, so
 *  a 0 stash count would clear the marker at once and 0 conflicts would flash
 *  the Drop offer. */
export function deriveStashBannerState(args: {
  marker: StashReapplyMarker | null;
  repoPath: string;
  opActive: boolean;
  conflictedCount: number;
  /** useRepoStatus(repo).dataUpdatedAt (0 = never fetched). */
  statusUpdatedAt: number;
  stashCount: number | undefined;
  stashCountUpdatedAt: number;
}): { state: StashBannerState; clearMarker: boolean } {
  const { marker, conflictedCount: n } = args;
  // The store's own repoPath subscription clears a foreign marker.
  if (!marker || marker.repoPath !== args.repoPath) return NONE;
  const countFresh = args.stashCountUpdatedAt > marker.recordedAt;
  // Nothing left to offer or explain once the stash list is empty.
  if (countFresh && args.stashCount === 0) {
    return { state: { kind: "none" }, clearMarker: true };
  }
  if (args.opActive) return NONE;
  const statusFresh = args.statusUpdatedAt > marker.recordedAt;
  if (!statusFresh) return NONE;
  if (n > 0) {
    return {
      state: {
        kind: "conflicted",
        lead: `Reapplying your stashed changes · ${conflictCount(n)}`,
        tail: `The ${opPhrase(marker)} finished. Resolve ${n === 1 ? "it" : "them"} in the changes list; your changes are also kept in a backup stash.`,
      },
      clearMarker: false,
    };
  }
  if (!countFresh || args.stashCount === undefined || args.stashCount <= 0) {
    return NONE;
  }
  const tail = marker.holdsStaged ? RESOLVED_STAGED_TAIL : RESOLVED_TAIL;
  return {
    state: {
      kind: "resolved",
      lead: "Reapplying your stashed changes · all conflicts resolved",
      tail,
      announcement: `All conflicts resolved. ${tail}`,
    },
    clearMarker: false,
  };
}

/** The conflict ordinal a per-region accept lands on in the post-write file:
 *  the region that took the accepted one's place, else the new last one; null
 *  when no regions remain. */
export function landingOrdinal(accepted: number, count: number): number | null {
  return count <= 0 ? null : Math.min(accepted, count - 1);
}

/** Keys that scroll a conflict pane. One pressed inside it while a write's
 *  landing is pending means the user took the pane over: the landing yields. */
export const PANE_SCROLL_KEYS: ReadonlySet<string> = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

// Twins of src-tauri/src/git/conflict.rs's conflict_path_refusal sentence and
// its CONFLICT_LINKED_LEAF reason, and of ConflictFileView's own declarations;
// scripts/conflict-walk-refusal.test.mjs pins all three congruent.
export const CONFLICT_PATH_REFUSAL_PREFIX = "Can't resolve the conflict in";
export const CONFLICT_LINKED_LEAF_TAIL =
  " — it's a symbolic link. Nothing was changed.";

/** A backend path-gate refusal, which no retry can heal, or null for any other
 *  failure. `linkedLeaf` matches the whole sentence tail, so a linked-ancestor
 *  reason never reads as a link at the path itself. */
export function conflictPathRefusal(
  kind: string,
  summary: string,
): { summary: string; linkedLeaf: boolean } | null {
  if (kind !== "invalidArgument") return null;
  if (!summary.startsWith(CONFLICT_PATH_REFUSAL_PREFIX)) return null;
  return { summary, linkedLeaf: summary.endsWith(CONFLICT_LINKED_LEAF_TAIL) };
}
