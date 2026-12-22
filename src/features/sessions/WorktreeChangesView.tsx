import { useQuery } from "@tanstack/react-query";
import { useDeferredValue, useState } from "react";
import {
  DetailRail,
  DetailRailFilterStatus,
  DetailRailRow,
} from "@/components/detail-rail";
import { FileRowPath, FileTreeRows } from "@/components/file-tree-rows";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  FILE_FILTER_SURFACES,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import {
  useFileListOrder,
  useFileListTree,
  useFoldHidden,
} from "@/components/use-file-list-tree";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { DiffSurface } from "@/features/diff/DiffSurfaceLazy";
import {
  FileSlots,
  keyedPaneView,
  placeholderPaneView,
  type SlotRead,
  useFileSlots,
  useSlotRead,
} from "@/features/diff/file-slot";
import {
  openStatusErrorDetails,
  StatusReadErrorState,
  StatusRefreshFailedStrip,
  statusReadFailed,
  useRetainedStatusError,
} from "@/features/repository/StatusReadError";
import { STATUS_READ_FAILED_REASON } from "@/features/repository/sync-controls-state";
import { gitDiffFile, gitStatus } from "@/lib/git/api";
import { useSessionFileDiff } from "@/lib/git/queries";
import type { ChangeKind, FileEntry } from "@/lib/git/types";
import { readViewDiff } from "@/lib/git/whitespace-diff";
import { useHideWhitespace } from "@/lib/settings/hide-whitespace";
import { cn } from "@/lib/utils";
import { mergeSamePathEntries } from "./worktree-entries";

/** The working-tree change a session turn is mid-way through making. */
function entryKind(e: FileEntry): ChangeKind {
  return e.unstaged ?? e.staged ?? "modified";
}

const KIND_LABEL: Record<ChangeKind, string> = {
  added: "new",
  untracked: "new",
  modified: "edit",
  typechange: "edit",
  deleted: "deleted",
  renamed: "renamed",
  copied: "copied",
  conflicted: "conflict",
};

/**
 * Read-only view of a worktree's *uncommitted* changes: what the agent has
 * written this turn before the checkpoint commit lands, or (`idle`) what a
 * session still holds with no turn running, with or without commits. Polls fast
 * while mounted, so you can watch the agent work. A running turn's view gives way
 * to the cumulative committed diff at the commit; an idle one stays until the edits
 * are committed or gone, the session is, or the user goes back to the committed
 * changes. Mirrors {@link BranchDiffView}'s layout but off working-tree status
 * rather than a branch comparison.
 */
export function WorktreeChangesView({
  repoPath,
  idle = false,
  paused = false,
}: {
  repoPath: string;
  /** No turn is running in this worktree. */
  idle?: boolean;
  /** Start no read: the worktree is being removed. */
  paused?: boolean;
}) {
  const status = useQuery({
    queryKey: ["session-worktree-status", repoPath] as const,
    queryFn: () => gitStatus(repoPath),
    enabled: !paused,
    refetchInterval: 1500,
    // Local reads must not park on react-query's default "online" mode offline;
    // the same holds for every `networkMode` in this file.
    networkMode: "always",
  });
  const retainedError = useRetainedStatusError({
    repoPath,
    error: status.error ?? status.failureReason,
  });
  // Anything the agent touched: it writes into the working tree (unstaged) and
  // creates new (untracked) files. A commit git refused leaves every edit staged.
  const entries = mergeSamePathEntries(status.data?.entries ?? []).filter(
    (e) => e.unstaged || e.staged,
  );
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const orderedEntries = useFileListOrder(entries);
  const foldHidden = useFoldHidden(
    "worktree",
    FILE_FILTER_SURFACES.session.scope,
    repoPath,
  );
  const filter = useFileListFilter({
    ...FILE_FILTER_SURFACES.session,
    files: orderedEntries,
    settled: status.data !== undefined,
    picked: selectedPath,
    onPick: setSelectedPath,
    defaultHidden: foldHidden,
  });
  const tree = useFileListTree({
    filter,
    kind: "worktree",
    entity: repoPath,
    onPick: setSelectedPath,
  });
  const readFailed = statusReadFailed(status);
  // The error block unmounts when the first good read lands. Only when focus
  // was inside it then and fell to <body> does the landing above the view
  // take it.
  const { hostRef: landingRef, retryRef: errorBlockRef } =
    useRetryFocusRescue(readFailed);
  // A poll emptying the list unmounts the whole row, where the rail's own
  // rescue can't run: the landing span takes focus only when focus sat inside
  // the row's wrapper as that wrapper detached and is now on <body>.
  const railShown = !readFailed && !status.isPending && entries.length > 0;
  const { hostRef: railLandingRef, retryRef: railRowRef } =
    useRetryFocusRescue(railShown);
  // First in every arm so the regions stay mounted across them: each announces
  // only text that arrives after it is in the DOM.
  const statusLiveRegion = (
    <>
      <span role="status" className="sr-only">
        {readFailed ? STATUS_READ_FAILED_REASON : null}
      </span>
      <DetailRailFilterStatus filter={filter.rail} blank={readFailed} />
    </>
  );

  // See `useFileListFilter` for how it derives `openPath` across layout changes.
  const effectivePath = filter.openPath;
  const deferredPath = useDeferredValue(effectivePath);
  // The file's diff swaps through the pane's two-slot hold. Its poll is a
  // background refetch: it never holds or dims, and new text unsettles the
  // shown file only for the rebuild's row gap.
  const diffTarget = deferredPath
    ? keyedPaneView(repoPath, repoPath, deferredPath, deferredPath)
    : placeholderPaneView(repoPath);
  const diffSlots = useFileSlots(diffTarget);

  // Ahead of the skeleton, on the sticky gate.
  if (readFailed) {
    return (
      <>
        {statusLiveRegion}
        <div className="flex h-full flex-col">
          <StatusReadErrorState
            compact
            error={status.error ?? status.failureReason ?? retainedError}
            onRetry={() => void status.refetch()}
            repoPath={repoPath}
            rescueRef={errorBlockRef}
          />
        </div>
      </>
    );
  }
  if (status.isPending) {
    return (
      <>
        {statusLiveRegion}
        <div className="space-y-3 p-4">
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-32 w-full" />
        </div>
      </>
    );
  }
  const landing = (
    <span
      ref={(node) => {
        landingRef(node);
        railLandingRef(node);
      }}
      role="group"
      aria-label="Changes"
      tabIndex={-1}
      className="outline-none"
    />
  );
  const refreshStrip = (
    <StatusRefreshFailedStrip
      degraded={status.isError}
      onRetry={() => void status.refetch()}
      onDetails={() => openStatusErrorDetails(status.error)}
    />
  );
  if (entries.length === 0) {
    return (
      <>
        {statusLiveRegion}
        <div className="flex h-full flex-col">
          {landing}
          {refreshStrip}
          <div className="min-h-0 flex-1">
            <DiffPlaceholder
              message={
                idle
                  ? "No uncommitted changes in this session's worktree."
                  : "The agent is working — no file changes yet this turn."
              }
            />
          </div>
        </div>
      </>
    );
  }

  const onFilesKeyDown = tree.onKeyDown;

  return (
    <>
      {statusLiveRegion}
      <div className="flex h-full flex-col">
        {landing}
        {refreshStrip}
        <header className="flex items-center gap-2 border-b px-4 py-3 text-xs">
          <span className="font-medium">Working changes</span>
          <span className="text-muted-foreground">
            {idle ? "· uncommitted" : "· uncommitted this turn"}
          </span>
          <span className="flex-1" />
          <span className="text-muted-foreground">
            {entries.length} file{entries.length === 1 ? "" : "s"}
          </span>
        </header>

        <div ref={railRowRef} className="contents">
          <DetailRailRow>
            <DetailRail ariaLabel="Changed files" filter={tree.rail}>
              {/* overflow-hidden contains the list's natural height (vendored Root is
                `relative`-only) so a long file list can't leak a window scrollbar. */}
              <ScrollArea className="min-h-0 flex-1 overflow-hidden">
                <div onKeyDown={onFilesKeyDown}>
                  <FileTreeRows
                    tree={tree}
                    renderFile={(file, slot) => (
                      <button
                        type="button"
                        data-path={file.path}
                        aria-current={effectivePath === file.path || undefined}
                        className={cn(
                          "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs",
                          effectivePath === file.path
                            ? "bg-accent text-accent-foreground"
                            : "hover:bg-muted/60",
                        )}
                        style={slot.style}
                        onClick={() => setSelectedPath(file.path)}
                      >
                        <FileRowPath
                          path={file.path}
                          tree={slot.tree}
                          className="flex-1 font-mono"
                        />
                        <span className="shrink-0 text-muted-foreground">
                          {KIND_LABEL[entryKind(file)]}
                        </span>
                      </button>
                    )}
                  />
                </div>
              </ScrollArea>
            </DetailRail>
            <main className="min-w-0 flex-1">
              <FileSlots
                slots={diffSlots}
                target={diffTarget}
                busy={diffSlots.holding || diffSlots.read.loading}
              >
                {(view) =>
                  view.kind === "file" ? (
                    <WorktreeFileDiffSlot
                      repoPath={repoPath}
                      path={view.file}
                      entry={entries.find((e) => e.path === view.file)}
                      paused={paused}
                      reportRead={diffSlots.reportRead}
                    />
                  ) : (
                    <DiffPlaceholder message="Select a file to see its changes" />
                  )
                }
              </FileSlots>
            </main>
          </DetailRailRow>
        </div>
      </div>
    </>
  );
}

/** One file's working-tree diff in the pane's slot, on its own polled read. */
function WorktreeFileDiffSlot({
  repoPath,
  path,
  entry,
  paused,
  reportRead,
}: {
  repoPath: string;
  path: string;
  /** The file's row; undefined once a poll dropped it under a held slot. */
  entry: FileEntry | undefined;
  paused: boolean;
  reportRead: (read: SlotRead) => void;
}) {
  const untracked = entry?.unstaged === "untracked";
  // A staged edit is invisible to the index → working tree read, so that file is
  // read from HEAD. Except beside an untracked record (deleted from the index, back
  // on disk): there a HEAD read shows only the deletion.
  const staged = untracked ? null : (entry?.staged ?? null);
  const fromHead = staged !== null;
  const headDiff = useSessionFileDiff(
    repoPath,
    path,
    "HEAD",
    fromHead && !paused,
    true,
  );
  // Otherwise the unstaged (index → working tree) diff, on its own polling query (not
  // the shared `useFileDiff`) so it keeps refreshing as the agent re-edits the SAME
  // file: the shared key has no content hash, so it would serve a stale cached diff
  // for the whole turn.
  const hide = useHideWhitespace();
  const worktreeDiff = useQuery({
    queryKey: [
      "session-worktree-diff",
      repoPath,
      path,
      untracked,
      hide,
    ] as const,
    queryFn: () =>
      readViewDiff(hide, (iw) =>
        gitDiffFile(repoPath, path, false, untracked, iw),
      ),
    enabled: !fromHead && !paused,
    refetchInterval: 1500,
    networkMode: "always",
  });
  const diff = fromHead ? headDiff : worktreeDiff;
  useSlotRead(reportRead, diff);
  // The old side the text was read against; none for a file it doesn't have.
  let oldRev: string | undefined = ":0";
  if (untracked || staged === "added") oldRev = undefined;
  else if (fromHead) oldRev = "HEAD";
  return (
    <DiffSurface
      filePath={path}
      diff={diff}
      repoPath={repoPath}
      imageRevs={{ old: "HEAD", new: null }}
      contentRevs={{ oldRev, newRev: null }}
    />
  );
}
