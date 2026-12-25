import {
  CheckCircleIcon,
  SparkleIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Spinner } from "@/components/ui/spinner";
import { useFocusOnControlsSwap } from "@/features/diff/use-hidden-trigger-focus";
import {
  CONFLICT_ACTIONS_CLASS,
  CONFLICT_BODY_CLASS,
  CONFLICT_BRANCH_CLASS,
  CONFLICT_EDITOR_CLASS,
  CONFLICT_LIST_CLASS,
  CONFLICT_LIST_STATE_CLASS,
  CONFLICT_SCROLL_CLASS,
  CONFLICT_VIEW_CLASS,
  useRevealSelectedRow,
} from "@/features/pulls/conflict-layout";
import { ConflictFileView } from "@/features/repository/ConflictFileView";
import { ConflictResolveView } from "@/features/repository/ConflictResolveView";
import { useWalkSelfHeal } from "@/features/repository/use-walk-self-heal";
import { PREFILTER_READ_REASON } from "@/lib/git/conflict-prefilter";
import { normPath } from "@/lib/git/path";
import {
  PR_WRITES_KEY,
  pendingWriteMatching,
  remoteResolveRunNow,
  useAbortRemotePrResolve,
  useFinishRemotePrResolve,
  usePendingRepoWrites,
  useRepoStatus,
} from "@/lib/git/queries";
import type { FileEntry, RemoteLens } from "@/lib/git/types";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import {
  ACT_PENDING_REASON,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { toastErrorFrom } from "@/lib/origin-toast";
import { useAiEnabled, useReviewConfigured } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import { landedIn } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { cn } from "@/lib/utils";

const baseName = (path: string) => path.split("/").pop() || path;

/** The one wording for discarding a resolution — the banner's Discard and this
 *  surface's both ask through it, so the two prompts can't drift apart. */
export const DISCARD_RESOLVE_CONFIRM = {
  title: "Discard this resolution?",
  body: "The hidden worktree is deleted — your branch, working tree, and the pull request are untouched.",
  confirmLabel: "Discard resolution",
  confirmVariant: "destructive",
} as const;

const DISCARD_REFUSED = {
  "finish-resolve":
    "The resolution is being finished, so nothing was discarded.",
  "abort-resolve": "The resolution is already being discarded.",
} as const;

/** Matches the writes on `worktreePath` in either spelling: a fresh resolution carries
 *  the path as minted, the lookup git's listing of it. */
const onWorktree = (worktreePath: string) => {
  const path = normPath(worktreePath);
  return (v: { worktreePath: string }) => normPath(v.worktreePath) === path;
};

/** Whether a Discard of `worktreePath` stops because its finish or another discard
 *  runs, saying so. Asked at the press and again after the question: the discard
 *  deletes the worktree under a running commit. */
export function refuseDiscardWhileRunning(
  queryClient: QueryClient,
  repoPath: string,
  worktreePath: string,
): boolean {
  const run = remoteResolveRunNow(
    queryClient,
    repoPath,
    onWorktree(worktreePath),
  );
  if (run === null) return false;
  toast.info(DISCARD_REFUSED[run]);
  return true;
}

/** Shared by the render derivation and the selection effect so both classify a
 *  conflict the same way. */
const conflictedEntries = (entries: FileEntry[]) =>
  entries.filter(
    (e) => e.unstaged === "conflicted" || e.staged === "conflicted",
  );

/**
 * The isolated-worktree conflict-resolution surface for a REMOTE pull request. The
 * merge of the base into the PR's head lives in a hidden detached worktree — the
 * user's branch and working tree are untouched — and finishing pushes the resolved
 * head back to the pull request. Mirrors the Changes tab scoped to that worktree:
 * the conflicted-file list sits beside the shared conflict editor in a wide pane
 * and above it in a narrow one.
 *
 * The conflict machinery is `repoPath`-parameterized, so `ConflictFileView` /
 * `ConflictResolveView` and `useRepoStatus` just take the worktree path.
 */
export function ResolveRemotePrView({
  repoPath,
  number,
  head,
  base,
  worktreePath,
  worktreeId,
  lens,
  aiPaths,
  onDone,
}: {
  repoPath: string;
  number: number;
  head: string;
  base: string;
  worktreePath: string;
  worktreeId: string;
  lens: RemoteLens;
  /** Conflicts to hand straight to an AI walk when this surface opens — set only by
   *  an AI-seeded entry, so the walk is armed here rather than by the caller. */
  aiPaths?: string[];
  /** Leave the takeover — the worktree is gone (finished or discarded). */
  onDone: () => void;
}) {
  const status = useRepoStatus(worktreePath);
  const queryClient = useQueryClient();
  const finish = useFinishRemotePrResolve(repoPath);
  const abort = useAbortRemotePrResolve(repoPath);
  // This worktree's own finish and discard, from the cache: the run outlives the
  // instance that started it.
  const prWrites = usePendingRepoWrites(PR_WRITES_KEY[0], repoPath);
  const onThisWorktree = onWorktree(worktreePath);
  const finishing =
    pendingWriteMatching(prWrites, "finish-resolve", onThisWorktree) !==
    undefined;
  const aborting =
    pendingWriteMatching(prWrites, "abort-resolve", onThisWorktree) !==
    undefined;
  const aiEnabled = useAiEnabled();
  const reviewConfigured = useReviewConfigured();
  // Same AI-resolution store the Changes tab drives: `activePath` decides whether
  // the selected file shows the AI streaming view or the manual editor, and
  // `startAll` kicks off a "resolve all" walk. The walk is scoped to the tree it
  // started in (`scopePath`), so surfaces of any other tree ignore it and it
  // survives a tab peek; a repo switch still clears it.
  const startAll = useConflictResolve((s) => s.startAll);
  const activePath = useConflictResolve((s) => s.activePath);
  const scopePath = useConflictResolve((s) => s.scopePath);
  const retireWalk = useConflictResolve((s) => s.retire);
  const prefilterHold = useConflictResolve(
    (s) => s.prefiltering === worktreePath,
  );
  // Only this worktree's walk drives this surface.
  const walkActive = scopePath === worktreePath ? activePath : null;

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  // A user file pick, noted first so a pending continuation (a markdown
  // `#N` lookup) strands; the automatic selections stay silent.
  const pickPath = (path: string) => {
    useUiStore.getState().noteUserInteraction();
    setSelectedPath(path);
  };

  // The one place a walk is armed for this tree. Any walk already scoped here is
  // left over from an earlier visit, so it's cleared before the seed — otherwise
  // re-entering a still-living worktree (including via "resolve manually") would
  // resume a stale run. Keyed on the path (not a bare once-flag) so `<Activity>`
  // show replays no-op and a peeked walk keeps its place, while a real re-entry
  // re-arms. A discarded worktree's walk needs no disarm: its path carries a fresh
  // uuid (`gd-pr-resolve-…-<uuid>`) that never comes back.
  const initedFor = useRef<string | null>(null);
  useEffect(() => {
    if (initedFor.current === worktreePath) return;
    initedFor.current = worktreePath;
    const walk = useConflictResolve.getState();
    if (walk.scopePath === worktreePath) walk.stop();
    if (aiPaths && aiPaths.length > 0) {
      startAll(aiPaths, worktreePath, { seeded: true });
    }
  }, [aiPaths, startAll, worktreePath]);

  const conflicted = conflictedEntries(status.data?.entries ?? []);
  const conflictedPaths = conflicted.map((e) => e.path);
  useWalkSelfHeal(
    worktreePath,
    status.data && !status.isPlaceholderData ? conflictedPaths : null,
  );

  // Keep a valid selection: default to the first conflict, and drop it once that
  // file is resolved (leaves the list). Following `walkActive` lets an AI
  // "resolve all" run visibly walk the list as each file completes.
  useEffect(() => {
    const paths = conflictedEntries(status.data?.entries ?? []).map(
      (e) => e.path,
    );
    if (walkActive && paths.includes(walkActive)) {
      setSelectedPath(walkActive);
      return;
    }
    setSelectedPath((cur) => {
      if (cur && paths.includes(cur)) return cur;
      return paths[0] ?? null;
    });
  }, [walkActive, status.data]);

  const remaining = conflictedPaths.length;
  // Gated on a SUCCESSFUL read: an errored status query (a worktree that vanished
  // underneath us) leaves no entries, which would otherwise read as "all resolved".
  const done = status.isSuccess && remaining === 0;
  // The conflict pane's landing, outside it: each pane hands focus here as it
  // unmounts, and focus on <body> lands here when the all-resolved line swaps in.
  const paneSinkRef = useRef<HTMLSpanElement>(null);
  useFocusOnControlsSwap(done, paneSinkRef);
  const listRef = useRevealSelectedRow(selectedPath);
  const canResolveWithAi = aiEnabled && reviewConfigured && remaining > 0;
  const busy = finishing || aborting;
  // Finish pushes, so it holds offline rather than park — a parked push would
  // keep `busy` set, holding Discard too, until the connection returns.
  const offlineHold = useOfflineHold();

  // Both continuations ride the awaited promise, never per-call mutate callbacks:
  // finishing or discarding leaves this takeover, and an `<Activity>` tab hide tears
  // the observer down mid-write — react-query drops per-call callbacks once an
  // observer has no listeners, so `onDone()` would never fire and the surface would
  // sit over a worktree the backend had already consumed.
  async function onFinish() {
    if (refuseWhileOffline()) return;
    if (remoteResolveRunNow(queryClient, repoPath, onThisWorktree) !== null)
      return;
    retireWalk(worktreePath);
    try {
      const outcome = await finish.mutateAsync({
        number,
        lens,
        head,
        worktreePath,
        worktreeId,
      });
      if (outcome.status === "pushed") {
        toast.success(
          `Conflicts resolved${landedIn(repoPath).away} — pushed ${head}`,
        );
        onDone();
        return;
      }
      // Unreachable by contract: finish either pushes or errors — it never hands
      // back conflicts (that shape belongs to the local sibling's rebase path).
      // Surfaced rather than swallowed, so a contract drift can't pass silently.
      toastErrorFrom(
        repoPath,
        new Error("The resolve finished with an unexpected result."),
      );
    } catch (e) {
      toastErrorFrom(repoPath, e);
    }
  }

  async function onAbort() {
    if (refuseDiscardWhileRunning(queryClient, repoPath, worktreePath)) return;
    if (!(await useConfirm.getState().ask(DISCARD_RESOLVE_CONFIRM))) return;
    if (refuseDiscardWhileRunning(queryClient, repoPath, worktreePath)) return;
    retireWalk(worktreePath);
    try {
      await abort.mutateAsync({ worktreePath });
      toast.success(`Resolution discarded${landedIn(repoPath).away}`);
      onDone();
    } catch (e) {
      toastErrorFrom(repoPath, e);
    }
  }

  const activeIndex = selectedPath ? conflictedPaths.indexOf(selectedPath) : -1;
  const onListKeyDown = listKeyboardNav({
    items: conflicted,
    activeIndex,
    rowKey: (e) => e.path,
    onActivate: (entry) => pickPath(entry.path),
  });

  return (
    <div className={CONFLICT_VIEW_CLASS}>
      <div className={CONFLICT_SCROLL_CLASS} data-conflict-scroll>
        {/* Header: names the merge direction and where the result lands, with the
            batch AI action, Discard, and Finish (gated on zero remaining conflicts). */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b px-3 py-2 text-xs">
          <span className="flex min-w-0 items-start gap-1.5 text-warning">
            <WarningIcon className="mt-px size-3.5 shrink-0" />
            {/* Wraps rather than truncates — this sentence is the only place the
                direction and the push are stated, so it can never be cut off. */}
            <span className="min-w-0">
              Merging <span className={CONFLICT_BRANCH_CLASS}>{base}</span> into{" "}
              <span className={CONFLICT_BRANCH_CLASS}>{head}</span> — finishing
              pushes the result to the pull request.
            </span>
          </span>
          <div className={CONFLICT_ACTIONS_CLASS}>
            {canResolveWithAi && (
              <DisabledReasonButton
                size="xs"
                variant="ghost"
                disabled={busy || prefilterHold}
                reason={(() => {
                  switch (true) {
                    case prefilterHold:
                      return PREFILTER_READ_REASON;
                    case busy:
                      return ACT_PENDING_REASON;
                    default:
                      return undefined;
                  }
                })()}
                onClick={() => startAll(conflictedPaths, worktreePath)}
              >
                {prefilterHold ? (
                  <Spinner aria-hidden data-icon="inline-start" />
                ) : (
                  <SparkleIcon data-icon="inline-start" />
                )}
                {remaining === 1 ? "Resolve with AI" : "Resolve all with AI"}
              </DisabledReasonButton>
            )}
            <DisabledReasonButton
              variant="outline"
              size="xs"
              disabled={busy}
              reason={busy ? ACT_PENDING_REASON : undefined}
              onClick={() => void onAbort()}
            >
              Discard
            </DisabledReasonButton>
            <DisabledReasonButton
              size="xs"
              disabled={busy || remaining > 0 || !!offlineHold}
              reason={(() => {
                switch (true) {
                  case busy:
                    return ACT_PENDING_REASON;
                  case remaining > 0:
                    return "Resolve every conflict first";
                  default:
                    return offlineHold;
                }
              })()}
              onClick={() => void onFinish()}
            >
              {/* The label carries the state; an unhidden spinner would name the
                  button "Loading Finish …". */}
              {finishing && <Spinner aria-hidden data-icon="inline-start" />}
              Finish &amp; push
            </DisabledReasonButton>
          </div>
        </div>

        {/* Body: conflicted-file list + the selected file's conflict editor. */}
        <div className={CONFLICT_BODY_CLASS}>
          <div
            ref={listRef}
            className={cn(
              CONFLICT_LIST_CLASS,
              done && CONFLICT_LIST_STATE_CLASS,
            )}
            onKeyDown={onListKeyDown}
            role="listbox"
            aria-label="Conflicted files"
          >
            {done ? (
              <div className="flex items-start gap-1.5 p-3 text-xs text-muted-foreground">
                <CheckCircleIcon className="mt-px size-3.5 shrink-0 text-success" />
                <span>
                  All conflicts resolved — Finish to push the updated branch.
                </span>
              </div>
            ) : (
              conflicted.map((entry) => {
                const active = entry.path === selectedPath;
                return (
                  <button
                    key={entry.path}
                    type="button"
                    data-row={entry.path}
                    role="option"
                    aria-selected={active}
                    onClick={() => pickPath(entry.path)}
                    className={cn(
                      "flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs outline-none",
                      active
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-muted/60 focus-visible:bg-muted/60",
                    )}
                    title={entry.path}
                  >
                    <WarningIcon className="size-3.5 shrink-0 text-warning" />
                    <span className="min-w-0 flex-1 truncate">
                      {baseName(entry.path)}
                    </span>
                  </button>
                );
              })
            )}
          </div>
          <div className={CONFLICT_EDITOR_CLASS}>
            <span ref={paneSinkRef} tabIndex={-1} className="sr-only" />
            {done ? (
              <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
                All conflicts resolved — Finish to push the updated branch.
              </div>
            ) : selectedPath ? (
              walkActive === selectedPath ? (
                <ConflictResolveView
                  key={selectedPath}
                  repoPath={worktreePath}
                  path={selectedPath}
                  focusSink={paneSinkRef}
                />
              ) : (
                <ConflictFileView
                  key={selectedPath}
                  repoPath={worktreePath}
                  path={selectedPath}
                  focusSink={paneSinkRef}
                />
              )
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
