import {
  ArrowClockwiseIcon,
  CaretDownIcon,
  CaretRightIcon,
  ListChecksIcon,
} from "@phosphor-icons/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import { refreshFailed } from "@/features/conversations/remote-section-state";
import { presentError } from "@/lib/error-summary";
import { useTodoScan } from "@/lib/git/queries";
import type { TodoScanItem } from "@/lib/git/types";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { useListFilter } from "@/lib/stores/list-filters";
import { echoingScrollToFn, useListScroll } from "@/lib/stores/list-scroll";
import { useUiStore } from "@/lib/stores/ui";
import {
  ARIA_DISABLED_CLASS,
  heldButtonRender,
} from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";
import { MarkerChip } from "./MarkerChip";
import { DEFAULT_MARKERS, TODO_SCAN_CAP } from "./markers";

/** A flattened row in the virtualized list: a per-file header or a TODO item.
 *  One flat list keeps virtualization, cross-group arrow-key nav, and grouping
 *  in a single index space (the ChangesPanel recipe). */
type FlatRow =
  | { type: "header"; path: string; count: number }
  | { type: "item"; item: TodoScanItem };

/** DOM key for an item row (also its selection identity). */
function itemKey(item: TodoScanItem): string {
  return `${item.path}:${item.line}`;
}

/** Row identity, shared by the virtualizer's size cache and the React key so the
 *  two can't disagree about which row an index holds. */
function rowKeyOf(row: FlatRow): string {
  return row.type === "header" ? `h:${row.path}` : `i:${itemKey(row.item)}`;
}

export function CodeTodosPanel({
  repoPath,
  active,
}: {
  repoPath: string;
  active: boolean;
}) {
  const selectedTodo = useUiStore((s) => s.selectedTodo);
  const setSelectedTodo = useUiStore((s) => s.setSelectedTodo);

  const [filterText, setFilterText] = useListFilter(repoPath, "todosSearch");
  // The marker chips turned OFF, so the default (none stored) is all on.
  const [markersOff] = useListFilter(repoPath, "todoMarkersOff");
  const toggleListFilterValue = useUiStore((s) => s.toggleListFilterValue);
  // Collapsed file groups, keyed by path.
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  // Native scroll element held in STATE (not a ref) so attaching it re-renders
  // and the virtualizer re-initializes with the real node — a plain ref stays
  // null at the virtualizer's mount effect and no rows paint. See
  // docs/list-virtualization.md.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);

  // The marker chips drive the SCAN, not a post-cap client filter: passing only
  // the enabled markers means the TODO_SCAN_CAP hit cap applies to the markers
  // you care about, so narrowing to BUG can't hide BUGs the cap already dropped.
  // Derived in DEFAULT_MARKERS order so the query key (which includes `markers`)
  // is stable regardless of toggle order — per-set results just cache. All-off
  // is guarded below: the Rust side rejects an empty markers vec.
  const markers = useMemo(
    () => DEFAULT_MARKERS.filter((m) => !markersOff.includes(m)),
    [markersOff],
  );
  const noMarkers = markers.length === 0;

  // Heavy git-grep scan; the tab-active gate is a backstop (a hidden <Activity>
  // already holds no query observers, same as InsightsPanel), and at least one
  // marker must be selected (an empty vec errors server-side).
  const scan = useTodoScan(
    repoPath,
    markers,
    TODO_SCAN_CAP,
    active && !noMarkers,
  );
  const allItems = scan.data?.items ?? [];

  // The only client-side filter now is the free-text match on comment text OR
  // path (case-insensitive); marker selection is already applied by the scan.
  const needle = filterText.trim().toLowerCase();
  const visibleItems = useMemo(
    () =>
      needle
        ? allItems.filter(
            (it) =>
              it.text.toLowerCase().includes(needle) ||
              it.path.toLowerCase().includes(needle),
          )
        : allItems,
    [allItems, needle],
  );

  // Group the visible items by path (items already arrive path-grouped), then
  // flatten to header + item rows, dropping the rows of collapsed groups so they
  // leave both the DOM and the arrow-key nav registry.
  const { flatRows, navItems } = useMemo(() => {
    const groups: { path: string; items: TodoScanItem[] }[] = [];
    for (const it of visibleItems) {
      const last = groups[groups.length - 1];
      if (last && last.path === it.path) last.items.push(it);
      else groups.push({ path: it.path, items: [it] });
    }
    const rows: FlatRow[] = [];
    const nav: TodoScanItem[] = [];
    for (const g of groups) {
      rows.push({ type: "header", path: g.path, count: g.items.length });
      if (!collapsed.has(g.path)) {
        for (const item of g.items) {
          rows.push({ type: "item", item });
          nav.push(item);
        }
      }
    }
    return { flatRows: rows, navItems: nav };
  }, [visibleItems, collapsed]);

  // The virtualizer keys its measurement projection on `getItemKey`'s IDENTITY,
  // so this is re-minted per row sequence rather than per render — `flatRows` is
  // memo-stable, making it the sequence's only input.
  const getItemKey = useCallback(
    (index: number) => {
      const row = flatRows[index];
      return row ? rowKeyOf(row) : index;
    },
    [flatRows],
  );
  const scrollRef = useRef<ReturnType<typeof useListScroll> | null>(null);
  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollEl,
    scrollToFn: echoingScrollToFn(scrollRef),
    estimateSize: (i) => (flatRows[i].type === "header" ? 28 : 32),
    // Key by row identity, not index: the filter and collapsing a group permute
    // headers and items through the same indexes, and an index key hands a 28px
    // header the height measured for the 32px item row that sat there before.
    getItemKey,
    overscan: 16,
  });
  // Collapsed groups are no filter, so a collapse never moves the list. `reveal` goes
  // through the virtualizer, since the highlighted row may have no DOM node.
  const filterScroll = {
    key: JSON.stringify([needle, markers]),
    drawn: scan.data !== undefined,
    reveal: () => {
      if (activeFlatIndex < 0) return false;
      virtualizer.scrollToIndex(activeFlatIndex, { align: "auto" });
      return true;
    },
  };
  // The scroller exists only with rows, so they are drawn whenever it is found.
  const scroll = useListScroll({
    repoPath,
    tab: "code-todos",
    scroller: () => scrollEl,
    ready: true,
    scrollTo: (top) => virtualizer.scrollToOffset(top),
    filter: filterScroll,
  });
  useLayoutEffect(() => {
    scrollRef.current = scroll;
  });

  const activeKey = selectedTodo
    ? `${selectedTodo.path}:${selectedTodo.line}`
    : null;
  const activeNavIndex = activeKey
    ? navItems.findIndex((it) => itemKey(it) === activeKey)
    : -1;
  // Flat index of the active row, so we can keep it scrolled into view under
  // virtualization (its DOM node may not be mounted). Selection stays visible
  // via the row's `bg-accent` styling + `aria-selected`; row focus doesn't move.
  const activeFlatIndex = activeKey
    ? flatRows.findIndex(
        (r) => r.type === "item" && itemKey(r.item) === activeKey,
      )
    : -1;

  // The ChangesPanel recipe: pass `rowKey` so the focus ring tracks the active
  // row (and keydown keeps firing from a focused row), AND scroll it into view
  // from an effect on the active FLAT index below — under virtualization the
  // focused row's DOM node may be unmounted, so `listKeyboardNav`'s own
  // scrollIntoView isn't enough on its own. The neighbouring row is almost
  // always already within the overscan window, so its `.focus()` lands.
  const onListKeyDown = listKeyboardNav({
    items: navItems,
    activeIndex: activeNavIndex,
    rowKey: itemKey,
    onActivate: (item) =>
      setSelectedTodo({
        path: item.path,
        line: item.line,
        marker: item.marker,
        text: item.text,
      }),
  });

  // Brings the active row into view once per selection, if the first list drawn under it
  // holds the row, and once per unfold of its group (`toggleGroup`). Never for a rescan
  // that shifts the row or brings it (back): the user may have scrolled away.
  const activeDrawn = activeFlatIndex >= 0;
  const shown = useRef<{ key: string | null; done: boolean }>({
    key: null,
    done: false,
  });
  // A restored offset takes the place of the selection's reveal, drawn or not. Read on
  // every commit, as `returning` holds for one; never the mount commit, where it is
  // unreliable, since the scroller reaches the hook through state.
  useLayoutEffect(() => {
    if (scroll.returning()) shown.current = { key: activeKey, done: true };
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the virtualizer is read live; scroll on active change
  useEffect(() => {
    if (shown.current.key !== activeKey)
      shown.current = { key: activeKey, done: false };
    // No list is drawn without its scroller; one just removed is still in the state.
    if (!scrollEl?.isConnected || shown.current.done) return;
    shown.current.done = true;
    if (!activeDrawn) return;
    virtualizer.scrollToIndex(activeFlatIndex, { align: "auto" });
  }, [activeKey, activeDrawn, scrollEl]);

  function toggleMarker(marker: string) {
    toggleListFilterValue(repoPath, "todoMarkersOff", marker);
  }

  function toggleGroup(path: string) {
    // Only for a row this unfold draws, never one a later rescan brings back.
    if (
      collapsed.has(path) &&
      visibleItems.some((it) => it.path === path && itemKey(it) === activeKey)
    )
      shown.current.done = false;
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  const busy = scan.isFetching;
  // A failed rescan keeps the loaded TODOs under a notice; only a scan with
  // nothing loaded says it couldn't scan, and "No TODO comments found" comes
  // only from a scan that answered empty.
  const failed = refreshFailed(scan);
  const loadFailed = scan.data === undefined && failed;
  const rescanFailed = scan.data !== undefined && failed;
  // Retry resets the scan to loading, unmounting itself; focus lands on the root.
  const { hostRef, retryRef } = useRetryFocusRescue(loadFailed && !noMarkers);

  return (
    <div
      ref={hostRef}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      {/* Pre-mounted, never under aria-busy: a live region created together
          with its text announces unreliably. */}
      <div role="status" className="sr-only">
        {loadFailed && !noMarkers
          ? `Couldn't scan for TODOs. ${presentError(scan.error).summary}`
          : ""}
      </div>
      <div className="flex flex-wrap items-center gap-1 border-b p-2">
        {DEFAULT_MARKERS.map((marker) => {
          const on = !markersOff.includes(marker);
          return (
            <Button
              key={marker}
              variant={on ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={on}
              className="font-mono"
              onClick={() => toggleMarker(marker)}
            >
              {marker}
            </Button>
          );
        })}
        <Button
          variant="ghost"
          size="icon-sm"
          className={cn("ml-auto", ARIA_DISABLED_CLASS)}
          aria-label="Rescan for TODOs"
          // Busy stays focusable, so a keyboard press never drops focus to
          // <body>. No markers only ever arises from a chip press, with focus
          // on the chip, so that state keeps a plain disabled.
          disabled={busy || noMarkers}
          focusableWhenDisabled={!noMarkers}
          render={heldButtonRender(busy && !noMarkers)}
          onClick={() => scan.refetch()}
        >
          <ArrowClockwiseIcon className={cn(busy && "animate-spin")} />
        </Button>
      </div>
      <div className="border-b p-2">
        <Input
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder="Filter by text or path"
          className="h-7"
          autoComplete="off"
        />
      </div>
      <DegradedListNotice
        noun="TODOs"
        degraded={rescanFailed && !noMarkers}
        message={
          // Loaded TODOs, not filtered ones: a filter matching nothing still
          // sits over the last loaded results.
          allItems.length > 0
            ? "Couldn't rescan for TODOs — showing the last loaded results."
            : "Couldn't rescan for TODOs."
        }
        retryLabel="Retry scanning for TODOs"
        onRetry={rescanFailed ? () => void scan.refetch() : undefined}
        className="shrink-0 border-b px-3 py-1.5"
      />

      {noMarkers ? (
        <p className="px-3 py-8 text-center text-xs text-muted-foreground">
          Select a marker above to scan.
        </p>
      ) : loadFailed ? (
        <div className="p-4 text-center text-xs">
          <p className="font-medium text-destructive">
            Couldn't scan for TODOs.
          </p>
          <p className="mt-1 text-muted-foreground">
            {presentError(scan.error).summary}
          </p>
          <Button
            ref={retryRef}
            variant="outline"
            size="xs"
            className="mt-3"
            onClick={() => scan.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : scan.data === undefined ? (
        <div className="space-y-2 p-3">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-7 w-full" />
          ))}
        </div>
      ) : allItems.length === 0 ? (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ListChecksIcon />
            </EmptyMedia>
            <EmptyTitle>No TODO comments found</EmptyTitle>
            <EmptyDescription>
              Nothing in the working tree matches {markers.join(", ")}.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {scan.data?.truncated && (
            <p className="border-b bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
              Showing the first {TODO_SCAN_CAP.toLocaleString()} matches —
              deselect markers to scan fewer, or filter the text below.
            </p>
          )}
          {flatRows.length === 0 ? (
            <p className="px-3 py-8 text-center text-xs text-muted-foreground">
              No matches for this filter.
            </p>
          ) : (
            // Native overflow scroll container (not the Base-UI ScrollArea) so the
            // virtualizer's getScrollElement gets the real scrollable node; a
            // fixed-height flex child so getTotalSize resolves.
            // See docs/list-virtualization.md.
            <div
              ref={setScrollEl}
              onKeyDown={onListKeyDown}
              className="min-h-0 flex-1 overflow-y-auto"
              role="listbox"
              aria-label="Code TODOs"
            >
              <div
                className="relative w-full"
                style={{ height: `${virtualizer.getTotalSize()}px` }}
              >
                {virtualizer.getVirtualItems().map((vi) => {
                  const row = flatRows[vi.index];
                  return (
                    <div
                      key={rowKeyOf(row)}
                      data-index={vi.index}
                      ref={virtualizer.measureElement}
                      className="absolute top-0 left-0 w-full"
                      style={{ transform: `translateY(${vi.start}px)` }}
                    >
                      {row.type === "header" ? (
                        <button
                          type="button"
                          onClick={() => toggleGroup(row.path)}
                          aria-expanded={!collapsed.has(row.path)}
                          className="flex w-full cursor-pointer items-center gap-1 px-3 py-1 text-left text-xs text-muted-foreground hover:text-foreground"
                        >
                          {collapsed.has(row.path) ? (
                            <CaretRightIcon className="size-3 shrink-0" />
                          ) : (
                            <CaretDownIcon className="size-3 shrink-0" />
                          )}
                          <PathText path={row.path} className="font-mono" />
                          <span className="shrink-0 tabular-nums">
                            ({row.count})
                          </span>
                        </button>
                      ) : (
                        <TodoRow
                          item={row.item}
                          active={itemKey(row.item) === activeKey}
                          onSelect={() =>
                            setSelectedTodo({
                              path: row.item.path,
                              line: row.item.line,
                              marker: row.item.marker,
                              text: row.item.text,
                            })
                          }
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function TodoRow({
  item,
  active,
  onSelect,
}: {
  item: TodoScanItem;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      // `data-row` = the key listKeyboardNav focuses/scrolls; role="option" +
      // aria-selected give the row its listbox semantics so the active row is
      // conveyed to assistive tech — never the accent color alone.
      data-row={itemKey(item)}
      role="option"
      aria-selected={active}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-2 px-3 py-1 text-left text-xs",
        active ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
      )}
    >
      <MarkerChip marker={item.marker} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        {item.text || (
          <span className="text-muted-foreground">(no description)</span>
        )}
      </span>
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {item.line}
      </span>
    </button>
  );
}
