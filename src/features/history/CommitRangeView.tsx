import { CaretDownIcon, CaretUpIcon } from "@phosphor-icons/react";
import {
  Fragment,
  type ReactNode,
  useDeferredValue,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { CommitAuthorAvatar } from "@/components/commit-author-avatar";
import {
  DetailRail,
  DetailRailFilterStatus,
  DetailRailRow,
} from "@/components/detail-rail";
import { DiffStat } from "@/components/diff-stat";
import { FileRowPath, FileTreeRows } from "@/components/file-tree-rows";
import { FlooredLabel } from "@/components/floored-label";
import { InfoNote } from "@/components/info-note";
import { RelativeTime } from "@/components/relative-time";
import { AvatarGroup } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  FILE_FILTER_SURFACES,
  type FileFilterSurface,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import {
  useFileListOrder,
  useFileListTree,
  useFoldHidden,
} from "@/components/use-file-list-tree";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import {
  detailNoticeMessage,
  refreshFailed,
  resolveDetailPane,
} from "@/features/conversations/remote-section-state";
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
import { clipTitleFromText } from "@/lib/clip-title";
import { presentError } from "@/lib/error-summary";
import { FOCUS_RESCUE_ATTR } from "@/lib/focus-rescue";
import {
  useCommitAuthorAvatarIndex,
  useRangeFileDiff,
  useRangeFiles,
} from "@/lib/git/queries";
import type { ChangeKind, CommitGroup, CommitSummary } from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { parseableDate } from "@/lib/time";
import { cn, PLACEHOLDER_FADE } from "@/lib/utils";
import { MetaLane, MetaSeparator } from "./commit-meta-row";
import {
  moreLabel,
  RANGE_FAILED,
  rangeCountLabel,
  rangeLines,
  shortHash,
} from "./commit-range-copy";
import { type RangeDiff, rangeFileRevs } from "./commit-range-revs";
import { FileRowActions } from "./FileRowActions";
import { useFileRowDialogs } from "./use-file-row-dialogs";
import { useInHeadHistory, useRepoHead } from "./use-head-history";

/** The read a shown range came from. */
export interface RangeRead {
  isError: boolean;
  isFetching: boolean;
  isPaused: boolean;
  refetch: () => unknown;
}

/** The range's file list with the read of the range itself joined in, so the two
 *  share one notice and one Retry, which reads again whatever failed. With no list
 *  loaded the screen says how that read went, never the range's. */
function useRangeContent(
  repoPath: string,
  range: RangeDiff,
  rangeRead: RangeRead | null,
) {
  const list = useRangeFiles(repoPath, range.from, range.to, {
    enabled: true,
    poll: false,
  });
  const joined = list.data === undefined ? null : rangeRead;
  return {
    data: list.data,
    error: list.error,
    isPending: list.isPending,
    isPlaceholderData: list.isPlaceholderData,
    isError: list.isError || joined?.isError === true,
    isFetching: list.isFetching || joined?.isFetching === true,
    isPaused: list.isPaused || joined?.isPaused === true,
    refetch: () => {
      if (list.isError) void list.refetch();
      if (rangeRead?.isError) void rangeRead.refetch();
    },
  };
}

/** The range view's loading frame, which its host draws too while it waits for
 *  what the selected commits come to. */
export function CommitRangeSkeleton() {
  return (
    <>
      {/* Outside the aria-busy subtree, which would withhold it. */}
      <span role="status" className="sr-only">
        Loading these commits…
      </span>
      <div aria-busy>
        <div className="flex flex-col gap-1 border-b px-4 py-3">
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-6 w-2/3" />
        </div>
        <div className="p-4">
          <Skeleton className="h-32 w-full" />
        </div>
      </div>
    </>
  );
}

/**
 * Several selected commits as one diff: from the oldest one's first parent to
 * the newest. The header says which commits that is, and a line above the files
 * points out those the selection and the diff don't share. Comments, the commit
 * menu and staging belong to one commit, so there are none here.
 */
export function CommitRangeView({
  repoPath,
  range,
  rangeRead = null,
  filterSurface,
  interactive,
}: {
  repoPath: string;
  range: RangeDiff;
  /** The read `range` came from, whose failed refresh the view says; null while
   *  the host's read is for a newer selection. */
  rangeRead?: RangeRead | null;
  /** The host pane whose file-filter text this view shares. */
  filterSurface: FileFilterSurface;
  /** False while the host holds the view inert under a newer selection: `inert`
   *  doesn't reach a portaled popup or the command palette, so the commit list
   *  closes and its action is withdrawn here. */
  interactive: boolean;
}) {
  const files = useRangeContent(repoPath, range, rangeRead);
  useCommitAuthorAvatarIndex(repoPath);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  // Two selections with the same ends are the same diff. Render-time state
  // adjustments, not effects: another range opens its own first file, and a
  // list closed by either never reopens by itself.
  const entity = `${range.from}..${range.to}`;
  const [lastEntity, setLastEntity] = useState(entity);
  if (entity !== lastEntity) {
    setLastEntity(entity);
    setSelectedPath(null);
    setListOpen(false);
  }
  if (!interactive && listOpen) setListOpen(false);
  const orderedFiles = useFileListOrder(files.data ?? []);
  const foldHidden = useFoldHidden(
    "commit-range",
    FILE_FILTER_SURFACES[filterSurface].scope,
    entity,
  );
  const filter = useFileListFilter({
    ...FILE_FILTER_SURFACES[filterSurface],
    files: orderedFiles,
    settled: files.data !== undefined && !files.isPlaceholderData,
    picked: selectedPath,
    onPick: setSelectedPath,
    defaultHidden: foldHidden,
  });
  const tree = useFileListTree({
    filter,
    kind: "commit-range",
    entity,
    onPick: setSelectedPath,
  });
  // See `useFileListFilter` for how it derives `openPath` across layout changes.
  const effectivePath = filter.openPath;
  // Diff off a deferred path so rapidly arrowing the file list only fetches +
  // renders the landed-on file; the highlight stays on effectivePath.
  const deferredPath = useDeferredValue(effectivePath);
  // The row a slot's file has in this range's own list. The deferred path can
  // still be the previous range's, and reading that one would "succeed" with an
  // empty diff.
  const rowOf = (path: string) =>
    files.isPlaceholderData
      ? undefined
      : files.data?.find((f) => f.path === path);
  const diffTarget = deferredPath
    ? keyedPaneView(repoPath, entity, deferredPath, deferredPath)
    : placeholderPaneView(entity);
  const diffSlots = useFileSlots(diffTarget);

  // The diff the file rows belong to; undefined while they are another range's.
  const rowsOf =
    files.data !== undefined && !files.isPlaceholderData ? entity : undefined;
  const headOid = useRepoHead(repoPath)?.oid ?? null;
  const inHistory = useInHeadHistory(
    repoPath,
    range.to,
    headOid,
    rowsOf !== undefined,
  );

  const pane = resolveDetailPane({
    pending: files.isPending,
    error: files.isError,
    hasData: files.data !== undefined,
    paused: files.isPaused,
    fetching: files.isFetching,
  });
  const failed = refreshFailed(files);
  // Retry resets the read to pending, swapping the error arm for the skeleton;
  // every arm renders in the same host div, so focus lands there.
  const { hostRef, retryRef } = useRetryFocusRescue(
    pane === "error" && files.isError,
  );
  // Degraded content is the same arm, so a failed or recovered refresh never
  // moves focus.
  const arm = pane === "content-degraded" ? "content" : pane;
  // An arm swap or another range that unmounts the focused node would drop
  // focus to <body>; land it on the host. Change-only, so a mount never takes
  // focus from elsewhere.
  const focusHost = useRef<HTMLDivElement | null>(null);
  const viewFrame = `${arm}:${entity}`;
  const lastViewFrame = useRef(viewFrame);
  useLayoutEffect(() => {
    if (lastViewFrame.current === viewFrame) return;
    lastViewFrame.current = viewFrame;
    if (document.activeElement === document.body)
      focusHost.current?.focus({ preventScroll: true });
  }, [viewFrame]);
  // True exactly when the early returns below take the error arm; they keep
  // their own conditions, which the detail-pane retention scan reads.
  const errorArm =
    pane !== "skeleton" &&
    pane !== "offline" &&
    !files.isPlaceholderData &&
    (pane === "error" || !files.data);
  // Drawn at the view's root, which outlives the rail its rows are in.
  const fileDialogs = useFileRowDialogs(repoPath, () => focusHost.current);
  const shell = (content: ReactNode) => (
    <div
      ref={(node) => {
        hostRef(node);
        focusHost.current = node;
      }}
      tabIndex={-1}
      className="flex h-full min-h-0 flex-col outline-none"
    >
      {/* Outside any aria-busy wrapper, in every arm. */}
      <DetailRailFilterStatus filter={filter.rail} blank={errorArm} />
      {content}
      {fileDialogs.drawn}
    </div>
  );

  // A placeholder list is another range's: its rows under this header would pass
  // one selection's files off as another's, so it draws nothing. The read is
  // local, so it never parks offline: that arm loads too.
  if (pane === "skeleton" || pane === "offline" || files.isPlaceholderData) {
    return shell(<CommitRangeSkeleton />);
  }
  if (pane === "error" || !files.data) {
    return shell(
      <DiffPlaceholder
        message={RANGE_FAILED}
        action={
          files.isError ? (
            <div className="flex flex-col items-center gap-2">
              <p className="max-w-md text-center text-xs">
                {presentError(files.error).summary}
              </p>
              <Button
                ref={retryRef}
                variant="outline"
                size="sm"
                className="cursor-pointer"
                onClick={() => void files.refetch()}
              >
                Retry
              </Button>
            </div>
          ) : undefined
        }
      />,
    );
  }
  // Mounted in every content render: its live region announces only text that
  // arrives after it is in the DOM.
  const notice = (
    <DegradedListNotice
      noun="this diff"
      degraded={pane === "content-degraded"}
      message={detailNoticeMessage({
        noun: "diff",
        isError: failed,
        stale: files.isPlaceholderData,
      })}
      onRetry={failed ? () => void files.refetch() : undefined}
      className="shrink-0 border-b px-4 py-1.5"
    />
  );
  const header = (
    <RangeHeader
      range={range}
      added={files.data.reduce((sum, f) => sum + f.added, 0)}
      deleted={files.data.reduce((sum, f) => sum + f.deleted, 0)}
      listOpen={listOpen && interactive}
      onListOpenChange={setListOpen}
      interactive={interactive}
    />
  );
  if (files.data.length === 0) {
    return shell(
      <>
        {header}
        <RangeNotes range={range} />
        {notice}
        <div className="min-h-0 flex-1">
          <DiffPlaceholder message="These commits add up to no changes." />
        </div>
      </>,
    );
  }

  // Never over a held slot, which carries its own dim: 0.8² reads as disabled.
  const diffDim =
    !diffSlots.holding && diffSlots.read.placeholder && "opacity-80";
  // Busy through a hold too, and through the blank a slow file promotes into.
  const diffBusy =
    Boolean(diffDim) || diffSlots.holding || diffSlots.read.loading;

  return shell(
    <>
      {header}
      <RangeNotes range={range} />
      {notice}
      <DetailRailRow>
        <DetailRail ariaLabel="Changed files" filter={tree.rail}>
          {/* overflow-hidden contains the list's natural height (vendored Root is
              `relative`-only) so a long list can't leak a window scrollbar. */}
          <ScrollArea className="min-h-0 flex-1 overflow-hidden">
            <FileRowActions
              repoPath={repoPath}
              openDialog={fileDialogs.open}
              view={{
                kind: "ready",
                version: {
                  rev: range.to,
                  // From the first commit, nothing is older.
                  olderRev: range.from === "" ? null : range.from,
                  source: "local",
                  deletedIn: "changes",
                },
              }}
              blameRev={range.to}
              workingTree={inHistory}
              rowsOf={rowsOf}
              onKeyDown={tree.onKeyDown}
            >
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
                    <DiffStat
                      added={file.added}
                      deleted={file.deleted}
                      isBinary={file.isBinary}
                      binaryKind={file.binaryKind}
                    />
                  </button>
                )}
              />
            </FileRowActions>
          </ScrollArea>
        </DetailRail>
        <main
          aria-busy={diffBusy}
          className={cn("min-w-0 flex-1", PLACEHOLDER_FADE, diffDim)}
        >
          <FileSlots slots={diffSlots} target={diffTarget}>
            {(view) =>
              view.kind === "file" ? (
                // Keyed on the range: a slot that re-targets to another one
                // would serve that range's diff under this header until its own
                // lands.
                <RangeFileDiffSlot
                  key={entity}
                  repoPath={repoPath}
                  range={range}
                  path={view.file}
                  kind={rowOf(view.file)?.kind}
                  reportRead={diffSlots.reportRead}
                />
              ) : (
                <DiffPlaceholder message="Select a file to see its changes" />
              )
            }
          </FileSlots>
        </main>
      </DetailRailRow>
    </>,
  );
}

/** The commit count with its list, then who wrote the commits, the first and
 *  the last one, and the line totals. As tall as one commit's header. */
function RangeHeader({
  range,
  added,
  deleted,
  listOpen,
  onListOpenChange,
  interactive,
}: {
  range: RangeDiff;
  added: number;
  deleted: number;
  listOpen: boolean;
  onListOpenChange: (open: boolean) => void;
  interactive: boolean;
}) {
  // Here, not in the view: there is a list to open only where this is drawn.
  useHotkeyAction(
    "list-diff-commits",
    () => onListOpenChange(true),
    interactive,
  );
  const moreAuthors = moreLabel(range.authorTotal, range.authors.length);
  return (
    <header className="flex shrink-0 flex-col gap-1 border-b px-4 py-3">
      <h2 className="flex text-sm font-medium">
        <RangeCommitList
          range={range}
          open={listOpen}
          onOpenChange={onListOpenChange}
        />
      </h2>
      <MetaLane>
        <span className="relative flex min-w-0 items-center gap-2 pl-5">
          <MetaSeparator />
          <AvatarGroup className="-space-x-1">
            {range.authors.map((author) => (
              <CommitAuthorAvatar
                key={JSON.stringify([author.name, author.email])}
                name={author.name}
                email={author.email}
              />
            ))}
          </AvatarGroup>
          <span className="flex min-w-0">
            <span className="min-w-0 truncate" onMouseEnter={clipTitleFromText}>
              {range.authors.map((author) => author.name).join(", ")}
            </span>
            {moreAuthors ? (
              <span className="shrink-0 whitespace-pre"> {moreAuthors}</span>
            ) : null}
          </span>
        </span>
        <span className="relative min-w-0 pl-5">
          <MetaSeparator />
          <RangeEnd commit={range.oldest} /> to{" "}
          <RangeEnd commit={range.newest} />
        </span>
        <DiffStat
          added={added}
          deleted={deleted}
          className="ml-auto flex shrink-0 items-center gap-2 pl-2"
        />
      </MetaLane>
    </header>
  );
}

function RangeEnd({ commit }: { commit: CommitSummary }) {
  return (
    // One box, not a run of text: Safari 18's line breaker lets an unbreakable
    // run overflow its row by the width of a space inside it.
    <span className="inline-block whitespace-nowrap">
      <span className="font-mono text-foreground">
        {shortHash(commit.hash)}
      </span>
      {parseableDate(commit.date) ? (
        <>
          {" "}
          <RelativeTime date={commit.date} />
        </>
      ) : null}
    </span>
  );
}

/** Where the selection and the diff differ, a line each. Every commit named
 *  keeps its id and the start of its subject, so the names and "and N more" add
 *  up at any width: they share the lead's row where there is room to cut them
 *  there, else they take a row of their own once they don't fit whole. The
 *  narrowest panes keep less of each subject, so the tail still fits. */
function RangeNotes({ range }: { range: RangeDiff }) {
  return rangeLines(range).map((line) => (
    <InfoNote key={line.group} className="@container/range-note shrink-0">
      <span className="flex flex-wrap @xl/range-note:flex-nowrap">
        <span className="shrink-0 whitespace-pre">{line.lead}</span>
        {/* No min-w-0: it would drop the names' floors. */}
        <span className="flex">
          {line.named.map((commit, i) => (
            <Fragment key={commit.hash}>
              {i > 0 ? <span className="whitespace-pre">, </span> : null}
              <FlooredLabel
                text={`${shortHash(commit.hash)} ${commit.subject}`.trimEnd()}
                floorClassName="max-w-[13ch] @max-xs/range-note:max-w-[10ch]"
                className="text-foreground"
              />
            </Fragment>
          ))}
          {line.tail ? (
            <span className="shrink-0 whitespace-pre">{line.tail}</span>
          ) : null}
        </span>
      </span>
    </InfoNote>
  ));
}

const GROUPS = [
  { key: "selected", heading: (n: number) => `${n} you selected` },
  { key: "notSelected", heading: (n: number) => `${n} you didn't select` },
  {
    key: "leftOut",
    heading: (n: number) => `${n} you selected, not in this diff`,
  },
] as const;

/** The count and the read-only list it opens. Headings show only when the
 *  selection and the diff differ. */
function RangeCommitList({
  range,
  open,
  onOpenChange,
}: {
  range: RangeDiff;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const count = rangeCountLabel(range);
  const ids = useId();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const headings = range.notSelected.total > 0 || range.leftOut.total > 0;
  const Caret = open ? CaretUpIcon : CaretDownIcon;
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        ref={trigger}
        render={
          <button
            type="button"
            className="-mx-1 flex cursor-pointer items-center gap-1.5 px-1 outline-none hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring aria-expanded:bg-muted"
          />
        }
      >
        {count}
        <Caret aria-hidden className="size-3 text-muted-foreground" />
      </PopoverTrigger>
      {/* The popup is the scroller and takes focus itself, so the arrows, Page
          Up and Down, Home and End scroll it: no row in it takes focus. */}
      <PopoverContent
        ref={scroller}
        initialFocus={scroller}
        // The count by name, since an open from the palette has another opener.
        // A hold closes the list with the count inert, where focus can't return:
        // it goes to the pane that holds the view.
        finalFocus={() =>
          trigger.current
            ?.closest("[inert]")
            ?.parentElement?.closest<HTMLElement>(`[${FOCUS_RESCUE_ATTR}]`) ??
          trigger.current ??
          true
        }
        aria-label={count}
        align="start"
        className="relative max-h-[min(24rem,var(--available-height))] w-140 gap-0 divide-y overflow-y-auto p-0"
      >
        {GROUPS.map(({ key, heading }) => {
          const group: CommitGroup = range[key];
          if (group.total === 0) return null;
          const more = moreLabel(group.total, group.commits.length);
          return (
            <section key={key} className="py-1.5">
              {headings ? (
                <h3
                  id={`${ids}-${key}`}
                  className="px-3 py-1 text-[11px] text-muted-foreground"
                >
                  {heading(group.total)}
                </h3>
              ) : null}
              <ul aria-labelledby={headings ? `${ids}-${key}` : undefined}>
                {group.commits.map((commit) => (
                  <RangeCommitRow key={commit.hash} commit={commit} />
                ))}
              </ul>
              {more ? (
                <p className="px-3 py-1.5 text-muted-foreground">{more}</p>
              ) : null}
            </section>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

function RangeCommitRow({ commit }: { commit: CommitSummary }) {
  return (
    <li className="flex items-baseline gap-2.5 px-3 py-1.5">
      <span className="shrink-0 font-mono text-muted-foreground">
        {shortHash(commit.hash)}
      </span>
      <span
        className="min-w-0 flex-1 truncate"
        onMouseEnter={clipTitleFromText}
      >
        {commit.subject}
      </span>
      <span className="flex max-w-1/2 shrink-0 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate" onMouseEnter={clipTitleFromText}>
          {commit.author}
        </span>
        {parseableDate(commit.date) ? (
          <span className="shrink-0 whitespace-pre">
            , <RelativeTime date={commit.date} />
          </span>
        ) : null}
      </span>
    </li>
  );
}

/** One file's diff in the range's pane slot, on its own read. */
function RangeFileDiffSlot({
  repoPath,
  range,
  path,
  kind,
  reportRead,
}: {
  repoPath: string;
  range: RangeDiff;
  path: string;
  /** The file's kind in this range's own list; undefined while that list
   *  doesn't hold it, which holds the read. */
  kind: ChangeKind | undefined;
  reportRead: (read: SlotRead) => void;
}) {
  const diff = useRangeFileDiff(repoPath, range.from, range.to, path, {
    enabled: kind !== undefined,
    poll: false,
  });
  useSlotRead(reportRead, diff);
  const revs = kind === undefined ? undefined : rangeFileRevs(range, kind);
  return (
    <DiffSurface
      filePath={path}
      diff={diff}
      repoPath={repoPath}
      imageRevs={revs?.imageRevs}
      contentRevs={revs?.contentRevs}
    />
  );
}
