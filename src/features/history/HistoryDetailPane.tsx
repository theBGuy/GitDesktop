import { GitCommitIcon } from "@phosphor-icons/react";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { HeldFrame, heldParentProps } from "@/components/held-frame";
import { InfoNote } from "@/components/info-note";
import { usePanelActive } from "@/components/panel-portal";
import { Button } from "@/components/ui/button";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import {
  detailNoticeMessage,
  refreshFailed,
} from "@/features/conversations/remote-section-state";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { TabPanel } from "@/features/repository/TabPanel";
import { ENTITY_HOLD_BOUND_MS } from "@/lib/entity-hold";
import { presentError } from "@/lib/error-summary";
import { focusIsLost } from "@/lib/focus-lost";
import {
  useCommitDetails,
  useCommitFiles,
  useCommitRange,
  useRangeFiles,
} from "@/lib/git/queries";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import type { CommitPicks } from "@/lib/stores/ui";
import { CommitDetailSkeleton, CommitDetailView } from "./CommitDetailView";
import { CommitRangeSkeleton, CommitRangeView } from "./CommitRangeView";
import { RANGE_FAILED } from "./commit-range-copy";
import {
  awaitedCommit,
  dropHeld,
  followPicks,
  type PaneStep,
  type PickedCommits,
  restPicks,
  settlePane,
  startPane,
} from "./history-detail-view";
import { useSelectionRest } from "./use-selection-rest";

/** Whether a read has its own answer or failed: a placeholder is neither. */
const isSettled = (read: {
  data: unknown;
  isPlaceholderData: boolean;
  isError: boolean;
}) => (read.data !== undefined && !read.isPlaceholderData) || read.isError;

/** The pane's state for this render, with the reads the picks ask for once the
 *  user has stopped picking, and a commit's own while its view waits for them. */
function useHistoryPane(
  repoPath: string,
  hash: string | null,
  picks: CommitPicks | null,
) {
  const visit = useRepoVisitKey(repoPath);
  const [stored, setPane] = useState(() => startPane(visit));
  const followed = followPicks(stored, visit, picks);

  const rested =
    followed.picked?.unbroken && followed.picked.restedAt !== null
      ? followed.picked.hashes
      : null;
  const read = useCommitRange(repoPath, rested);
  const found = read.data?.kind === "range" ? read.data : null;
  // The range view reads the same key, so it opens on rows already there.
  const files = useRangeFiles(
    repoPath,
    found?.from ?? null,
    found?.to ?? null,
    { enabled: true, poll: false },
  );
  // The keys the commit view itself reads, so it finds the answers there.
  const awaited = awaitedCommit(followed, hash);
  const details = useCommitDetails(repoPath, awaited);
  const commitFiles = useCommitFiles(repoPath, awaited);

  const step = settlePane(followed, hash, {
    answer: found === null || isSettled(files) ? (read.data ?? null) : null,
    failed: refreshFailed(read) && read.data === undefined,
    files: (() => {
      if (found === null || !isSettled(files)) return null;
      return files.data === undefined ? "failed" : "loaded";
    })(),
    commit: (() => {
      if (awaited === null || !isSettled(details) || !isSettled(commitFiles))
        return null;
      return details.data === undefined || commitFiles.data === undefined
        ? "failed"
        : "loaded";
    })(),
  });
  const { state, held, waitsFor } = step;
  if (state !== stored) setPane(state);

  const { picked, view } = state;
  const onRest = useCallback((waited: PickedCommits) => {
    const at = performance.now();
    setPane((s) => restPicks(s, waited, at));
  }, []);
  useSelectionRest(picked?.restedAt === null ? picked : null, onRest);

  // A held view stays while the user picks, however long, and then for at most
  // the bound: from the rest, or from the first commit asked for, however many
  // follow. A layout effect, so a bound that passed while the tab was hidden
  // drops the view before the shown frame paints.
  const askedAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const now = performance.now();
    askedAt.current = waitsFor === "commit" ? (askedAt.current ?? now) : null;
    if (!held) return;
    const starts = [picked?.restedAt, askedAt.current].filter(
      (at) => typeof at === "number",
    );
    if (starts.length === 0) return;
    const drop = () => setPane((s) => (view === null ? s : dropHeld(s, view)));
    const left = Math.min(...starts) + ENTITY_HOLD_BOUND_MS - now;
    if (left <= 0) {
      drop();
      return;
    }
    const bound = window.setTimeout(drop, left);
    return () => window.clearTimeout(bound);
  }, [held, waitsFor, picked, view]);

  return { ...step, failure: step.failed ? read.error : null, read };
}

/** Names what is on screen, for the focus landing. */
function paintOf({ state: { view }, failed, loading }: PaneStep): string {
  if (view === null) {
    if (failed) return "failed";
    return loading === null ? "loading" : "loading-commit";
  }
  if (view.kind === "range") return "range";
  return view.hash === null ? "resting" : "commit";
}

const FRAME = "flex h-full min-h-0 flex-col";

/**
 * History's detail pane: one commit, several as one diff, or neither. While the
 * user picks a run, the view already there stays, dimmed and inert, and no range
 * is read until they stop; picks with a gap go to the store's commit without that
 * wait. `hash` and `picks` must come from one deferred value, or one selection's
 * picks meet another's commit.
 */
export function HistoryDetailPane({
  repoPath,
  hash,
  picks,
}: {
  repoPath: string;
  hash: string | null;
  picks: CommitPicks | null;
}) {
  // Picks an earlier mount of History left, which its list drops as it shows:
  // read as given, they would paint for the frame the deferred value lags.
  const [leftover] = useState(picks);
  const pane = useHistoryPane(
    repoPath,
    hash,
    picks === leftover ? null : picks,
  );
  const { held, loading, failure, read } = pane;
  const { picked, view, commitHash, round, announced } = pane.state;
  const isPanelActive = usePanelActive();
  const paint = paintOf(pane);
  const showsCommit = paint === "commit";
  const note = (view?.kind === "commit" ? view : loading)?.note ?? null;
  // Judged by the answer on screen, which outlasts the read's own data. A held
  // view's own read is gone: this one is for the newer picks. Mounted under every
  // commit view, since a live region announces only text that arrives after it.
  const readNotice = (
    <SelectionReadNotice
      failed={
        !held &&
        view?.kind === "commit" &&
        picked?.answer?.kind === "unrelated" &&
        refreshFailed(read)
      }
      onRetry={() => void read.refetch()}
    />
  );

  const { hostRef, retryRef } = useRetryFocusRescue(paint === "failed");
  const host = useRef<HTMLDivElement | null>(null);
  const lastPaint = useRef(paint);
  useLayoutEffect(() => {
    if (lastPaint.current === paint) return;
    lastPaint.current = paint;
    if (focusIsLost()) host.current?.focus({ preventScroll: true });
  }, [paint]);

  return (
    <div
      ref={(node) => {
        hostRef(node);
        host.current = node;
      }}
      tabIndex={-1}
      data-focus-rescue=""
      // History's rewritten-row landing treats focus here as an app move.
      data-commit-detail-focus-host=""
      className="flex h-full min-h-0 flex-col outline-none"
    >
      {/* Outside the held frame and its aria-busy parent, which would withhold it. */}
      <span role="status" className="sr-only">
        {announced}
      </span>
      <div className="min-h-0 flex-1" {...heldParentProps(held)}>
        {/* Hidden, never unmounted, under another view: a comment being written
            and the open file live in the instance. */}
        {commitHash === null ? null : (
          <TabPanel active={isPanelActive && showsCommit}>
            <HeldFrame holding={held && showsCommit} className={FRAME}>
              {showsCommit ? <NoDiffNote note={note} /> : null}
              {readNotice}
              <div className="min-h-0 flex-1">
                <CommitDetailView
                  repoPath={repoPath}
                  hash={commitHash}
                  filterSurface="history"
                  interactive={!held && showsCommit}
                  round={round}
                />
              </div>
            </HeldFrame>
          </TabPanel>
        )}
        {showsCommit ? null : (
          <HeldFrame holding={held} className={FRAME}>
            {paint === "loading" ? <CommitRangeSkeleton /> : null}
            {loading === null ? null : (
              <>
                <NoDiffNote note={note} />
                <CommitDetailSkeleton />
              </>
            )}
            {failure === null ? null : (
              <DiffPlaceholder
                message={RANGE_FAILED}
                action={
                  <div className="flex flex-col items-center gap-2">
                    <p className="max-w-md text-center text-xs">
                      {presentError(failure).summary}
                    </p>
                    <Button
                      ref={retryRef}
                      variant="outline"
                      size="sm"
                      className="cursor-pointer"
                      onClick={() => void read.refetch()}
                    >
                      Retry
                    </Button>
                  </div>
                }
              />
            )}
            {view?.kind === "commit" ? (
              <>
                <NoDiffNote note={note} />
                {readNotice}
                <div className="min-h-0 flex-1">
                  <DiffPlaceholder
                    icon={GitCommitIcon}
                    message="Select a commit to see its changes"
                  />
                </div>
              </>
            ) : null}
            {view?.kind === "range" ? (
              <CommitRangeView
                repoPath={repoPath}
                range={view.range}
                rangeRead={held ? null : read}
                filterSurface="history"
                interactive={!held}
              />
            ) : null}
          </HeldFrame>
        )}
      </div>
    </div>
  );
}

/** Says that what the picked commits come to couldn't be read again. */
function SelectionReadNotice({
  failed,
  onRetry,
}: {
  failed: boolean;
  onRetry: () => void;
}) {
  return (
    <DegradedListNotice
      noun="this selection"
      degraded={failed}
      message={detailNoticeMessage({
        noun: "selection",
        isError: failed,
        stale: false,
      })}
      onRetry={failed ? onRetry : undefined}
      className="shrink-0 border-b px-4 py-1.5"
    />
  );
}

/** The line over the commit shown in place of the picked commits' diff. */
function NoDiffNote({ note }: { note: string | null }) {
  return note === null ? null : (
    <InfoNote className="shrink-0">{note}</InfoNote>
  );
}
