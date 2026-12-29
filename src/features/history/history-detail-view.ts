import type { CommitRange } from "@/lib/git/types";
import type { CommitPicks } from "@/lib/stores/ui";
import {
  RANGE_FAILED,
  rangeCountLabel,
  rangeLines,
  rangeLineText,
} from "./commit-range-copy";
import type { RangeDiff } from "./commit-range-revs";

/** Several picked commits, and how far the pane has got with them. */
export interface PickedCommits {
  /** Full ids, newest first. */
  hashes: readonly string[];
  /** See `CommitPicks.unbroken`. */
  unbroken: CommitPicks["unbroken"];
  /** When the user stopped picking, on the monotonic clock; null until then. */
  restedAt: number | null;
  /** What they come to, as last read, once it could be painted: the view stays up
   *  through a later re-read. For fixed ids only a change to the history itself,
   *  such as deepening a shallow clone, brings another answer to take its place. */
  answer: CommitRange | null;
}

/** What the pane can show as itself. A null `hash` is the resting state; `note`
 *  is the line above it that says why there is no single diff. */
export type PaneView =
  | { kind: "commit"; hash: string | null; note: string | null }
  | { kind: "range"; range: RangeDiff };

/** History's detail pane across renders. Transitions run in render, so each
 *  returns the same object when nothing changed. */
export interface PaneState {
  /** The repository visit it belongs to (`useRepoVisitKey`). */
  visit: string;
  /** Null while fewer than two commits are picked. */
  picked: PickedCommits | null;
  /** The view on screen, which stays there while newer picks wait for theirs;
   *  null while the loading frame or the failed arm is on screen instead. */
  view: PaneView | null;
  /** The commit the commit view shows, or last showed before another view took
   *  its place; null while none is mounted. */
  commitHash: string | null;
  /** The commit view's `round`: another number each time it comes back, from
   *  under a view that took its place, with nothing of its own to go on from:
   *  for another commit, or for one whose reads failed. */
  round: number;
  /** What a screen reader is told about several picked commits: empty while the
   *  user picks, so the next line is new even when it reads the same. */
  announced: string;
}

type NoDiffReason = "gaps" | "notLoaded" | "unrelated";

const NO_DIFF: Record<NoDiffReason, string> = {
  gaps: "there are others between them.",
  notLoaded: "one of them isn't in the loaded list.",
  unrelated: "the newest doesn't build on the oldest.",
};

const SHOWN_INSTEAD = {
  picked: " Showing the last one you picked.",
  /** The shown commit isn't among the picks: a click toggled it off, or a new log
   *  answer dropped it. */
  toggledOff: " Showing the last one you clicked.",
  none: "",
} as const;

/** Why `hashes` have no single diff, and which commit is shown instead. */
function noDiffNote(
  reason: NoDiffReason,
  hashes: readonly string[],
  hash: string | null,
): string {
  const shown =
    hash === null ? "none" : hashes.includes(hash) ? "picked" : "toggledOff";
  return `No single diff for these ${hashes.length} commits: ${NO_DIFF[reason]}${SHOWN_INSTEAD[shown]}`;
}

export function startPane(visit: string): PaneState {
  return {
    visit,
    picked: null,
    view: null,
    commitHash: null,
    round: 0,
    announced: "",
  };
}

// Never by joining the ids: two lists must not meet in one string.
const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/** The state for the live picks: another selection starts waiting again, and
 *  another repository visit starts over. */
export function followPicks(
  state: PaneState,
  visit: string,
  picks: CommitPicks | null,
): PaneState {
  const now = state.visit === visit ? state : startPane(visit);
  if (picks === null || picks.hashes.length < 2)
    return now.picked === null ? now : { ...now, picked: null };
  const { hashes, unbroken } = picks;
  if (
    now.picked !== null &&
    now.picked.unbroken === unbroken &&
    sameIds(now.picked.hashes, hashes)
  )
    return now;
  return { ...now, picked: { hashes, unbroken, restedAt: null, answer: null } };
}

/** The view the selection asks for, or null while its answer isn't in. */
function viewOf(
  picked: PickedCommits | null,
  hash: string | null,
): PaneView | null {
  if (picked === null) return { kind: "commit", hash, note: null };
  if (!picked.unbroken)
    return {
      kind: "commit",
      hash,
      note: noDiffNote(
        picked.unbroken === null ? "notLoaded" : "gaps",
        picked.hashes,
        hash,
      ),
    };
  if (picked.answer === null) return null;
  if (picked.answer.kind === "unrelated")
    return {
      kind: "commit",
      hash,
      note: noDiffNote("unrelated", picked.hashes, hash),
    };
  return { kind: "range", range: picked.answer };
}

/** The commit whose details and files the pane waits for, or null when what is
 *  asked for needs no such wait. One waits while a range is on screen, and while
 *  nothing is but a commit view is there to come back, even for the commit that
 *  view had: it may have left before that one's reads were in, and brought back
 *  at once it would show the one before. With none mounted and nothing on screen
 *  to keep, a new one starts loading by itself. */
export function awaitedCommit(
  { picked, view, commitHash }: PaneState,
  hash: string | null,
): string | null {
  const wanted = viewOf(picked, hash);
  if (wanted?.kind !== "commit" || wanted.hash === null) return null;
  if (view === null) return commitHash === null ? null : wanted.hash;
  return view.kind === "range" ? wanted.hash : null;
}

function sameView(a: PaneView | null, b: PaneView): boolean {
  if (a === null || a.kind !== b.kind) return false;
  if (a.kind === "range") return b.kind === "range" && a.range === b.range;
  return b.kind === "commit" && a.hash === b.hash && a.note === b.note;
}

function viewText(view: PaneView): string {
  if (view.kind === "commit") return view.note ?? "";
  const { range } = view;
  return [rangeCountLabel(range), ...rangeLines(range).map(rangeLineText)].join(
    ". ",
  );
}

/** What this render's reads have answered. */
export interface PaneReads {
  /** What the followed picks come to, never others, once it can be painted. */
  answer: CommitRange | null;
  /** The picks' read failed with nothing loaded. */
  failed: boolean;
  /** The painted range's own file list; null while neither is settled. */
  files: "loaded" | "failed" | null;
  /** The awaited commit's details and files (`awaitedCommit`): "failed" when
   *  either has nothing to show; null while either is still out. */
  commit: "loaded" | "failed" | null;
}

/** What is on screen when it isn't `state.view` as itself. */
export interface PaneStep {
  state: PaneState;
  /** The view is an older selection's, on screen until the newer one's is in. */
  held: boolean;
  /** The failed arm is on screen. */
  failed: boolean;
  /** What the newer selection waits for. */
  waitsFor: "picks" | "commit" | null;
  /** With no view on screen, the commit being loaded and the line above it. */
  loading: Extract<PaneView, { kind: "commit" }> | null;
}

/** The state once this render's reads are in. */
export function settlePane(
  before: PaneState,
  hash: string | null,
  reads: PaneReads,
): PaneStep {
  // The read's answer is the same object from one render to the next until a new
  // read lands, so this settles in one step.
  const picked =
    before.picked !== null &&
    reads.answer !== null &&
    reads.answer !== before.picked.answer
      ? { ...before.picked, answer: reads.answer }
      : before.picked;
  const state = picked === before.picked ? before : { ...before, picked };
  const wanted = viewOf(picked, hash);
  const awaited = awaitedCommit(state, hash);
  const ready = awaited === null || reads.commit !== null ? wanted : null;
  const failed = wanted === null && reads.failed;
  const view = (() => {
    if (failed) return null;
    return ready === null || sameView(state.view, ready) ? state.view : ready;
  })();
  const held = ready === null && view !== null;
  const announced = (() => {
    if (picked === null || picked.restedAt === null) return "";
    if (failed) return RANGE_FAILED;
    if (wanted === null || held) return state.announced;
    if (wanted.kind === "commit" || reads.files === "loaded")
      return viewText(wanted);
    return reads.files === "failed" ? RANGE_FAILED : state.announced;
  })();
  const commitHash = view?.kind === "commit" ? view.hash : state.commitHash;
  // The same commit keeps its round, and with it its open file and drafts.
  const startsOver =
    ready !== null &&
    awaited !== null &&
    (awaited !== state.commitHash || reads.commit === "failed");
  const round = startsOver ? state.round + 1 : state.round;
  const same =
    view === state.view &&
    commitHash === state.commitHash &&
    round === state.round &&
    announced === state.announced;
  return {
    state: same ? state : { ...state, view, commitHash, round, announced },
    held,
    failed,
    waitsFor: (() => {
      if (ready !== null || failed) return null;
      return wanted === null ? "picks" : "commit";
    })(),
    loading: view === null && wanted?.kind === "commit" ? wanted : null,
  };
}

/** `rested` stopped changing at `at`; a no-op once newer picks took over. */
export function restPicks(
  state: PaneState,
  rested: PickedCommits,
  at: number,
): PaneState {
  return state.picked === rested
    ? { ...state, picked: { ...rested, restedAt: at } }
    : state;
}

/** Takes `view`, held too long, off the screen for good. */
export function dropHeld(state: PaneState, view: PaneView): PaneState {
  return state.view === view ? { ...state, view: null } : state;
}
