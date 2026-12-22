import {
  defaultRangeExtractor,
  type Range,
  useVirtualizer,
} from "@tanstack/react-virtual";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OptionValue } from "@/features/conversations/ProjectFieldValues";
import { clipTitleFromText } from "@/lib/clip-title";
import type { BoardItem, ProjectFieldDef } from "@/lib/git/types";
import { cn } from "@/lib/utils";
import { BoardCard } from "./BoardCard";
import type { BoardColumnModel } from "./board-model";
import { BoardDragCardSlot, BoardDropLine } from "./drag/BoardDragRoot";
import { slotLineY } from "./drag/drag-model";
import {
  BOARD_DROP_TARGET_CLASS,
  BOARD_DROP_TARGET_MOTION,
  useBoardDragColumn,
} from "./drag/use-board-drag-column";

/** A card's resting height — one title line, one meta line, and the row's own
 *  bottom gap. `measureElement` corrects every mounted card from there, so this
 *  only has to keep the first paint's scrollbar honest. */
const CARD_ESTIMATE = 74;

/** A column's width, shared with the loading skeleton so the real columns land
 *  in its place. Capped at the board, so a narrow one never cuts the header's
 *  card count. */
export const BOARD_COLUMN_WIDTH_CLASS = "w-76 max-w-full shrink-0";

/**
 * One board column: its header and a virtualized list of its cards.
 *
 * A leaf on purpose. `useVirtualizer` opts its component out of the React
 * Compiler's memoization, so it lives here rather than in the panel, and each
 * column's scroll position, measurements, and windowing stay independent of the
 * others (the HistoryPanel/CommitList split, and ChangesPanel's
 * `VirtualizedChangeList`).
 */
export const BoardColumn = memo(function BoardColumn({
  column,
  columnIndex,
  activeIndex,
  activeItemId,
  cursorItemId,
  selectedIds,
  selectionSize,
  busyItemId,
  openingItemId,
  peekItemId,
  tabStopIndex,
  focusNonce,
  repoSlug,
  ghHost,
  chipFields,
  onCardFocus,
  onPeekChange,
  onOpen,
}: {
  column: BoardColumnModel;
  columnIndex: number;
  /** The keyboard cursor's row in THIS column, or null when it sits elsewhere:
   *  the slot a focus claim scrolls to and focuses. */
  activeIndex: number | null;
  /** WHICH card {@link activeIndex} means, when the caller can say. A focus claim
   *  resolves the index against the DOM, and an optimistic reorder lands a frame
   *  or two after the cursor moves — so the node at that index can still be the
   *  neighbour the moved card just swapped past. Null keeps the index-only
   *  behaviour for callers whose cursor moves are pure navigation. */
  activeItemId: string | null;
  /** The cursor's card when it is in THIS column, by identity — what wears the
   *  accent with nothing selected. Apart from {@link activeIndex} because a
   *  rollback can slide a neighbour into the cursor's slot. */
  cursorItemId: string | null;
  /** The board's selection, by item id. The RAW set rather than the pruned one:
   *  a card this column draws is in one exactly when it is in the other, and the
   *  raw set keeps a stable identity between selection changes, which is what this
   *  memoized column's shallow compare needs. */
  selectedIds: ReadonlySet<string>;
  /** How many cards are selected board-wide, after pruning. A primitive for the
   *  memo, and the gate on the cards' tick: a singleton is the cursor rather than a
   *  set the user built, so it stays tick-free. */
  selectionSize: number;
  /** The card a write is changing in place, wherever it is on the board — the
   *  item ID rather than an index, since this column may not hold it at all. A
   *  primitive on purpose: this component is memoized, and the comparison is the
   *  default shallow one. */
  busyItemId: string | null;
  /** The card whose open has outlasted the wait threshold, board-wide; a
   *  primitive for the same memo reason. It shows as busy, never disabled. */
  openingItemId: string | null;
  /** The card whose details peek is open, board-wide — one at a time, and the same
   *  id-not-index shape {@link busyItemId} keeps, for the same memo reason. */
  peekItemId: string | null;
  /** The board's single tab stop, when it is in this column. */
  tabStopIndex: number | null;
  /** Bumped once per arrow press. The only thing that may move DOM focus. */
  focusNonce: number;
  repoSlug: string | null;
  ghHost: string | null;
  /** The active view's visible fields, passed straight to the cards; empty with
   *  no view. Identity-stable, like every other prop this memoized column takes. */
  chipFields: ProjectFieldDef[];
  onCardFocus: (columnIndex: number, index: number, itemId: string) => void;
  onPeekChange: (itemId: string | null) => void;
  onOpen: (item: BoardItem) => void;
}) {
  // State-backed, never a ref: with a plain RefObject the virtualizer captures
  // `null` in its mount effect and never re-reads, so `getVirtualItems()` stays
  // empty and the column paints blank under a full-height scrollbar.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const items = column.items;
  // Re-minted per item SEQUENCE, which the `[items]` dep is: the virtualizer
  // keys its measurement projection on this callback's IDENTITY, so a stale one
  // paints a card into the previous occupant's measured slot after a regroup.
  const getItemKey = useCallback(
    (index: number) => items[index]?.itemId ?? index,
    [items],
  );
  // The board's single tab stop has to stay MOUNTED or Tab can't get into the
  // board at all: scroll it past the overscan window by hand and the only
  // tabbable card unmounts with it. A roving tab stop over a virtualized list
  // needs the window itself to carry that guarantee, as the Changes list's
  // does; MyWorkScreen sidesteps it by keeping focus on a combobox input.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const window = defaultRangeExtractor(range);
      if (tabStopIndex === null || window.includes(tabStopIndex)) return window;
      // Ascending, like the default's own output: the rows are absolutely
      // positioned, but keeping DOM order in step with index order keeps the
      // measurement projection and a reader's traversal honest.
      return [...window, tabStopIndex].sort((a, b) => a - b);
    },
    [tabStopIndex],
  );
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollEl,
    estimateSize: () => CARD_ESTIMATE,
    getItemKey,
    rangeExtractor,
    overscan: 8,
  });
  // The drag seam reads every row, mounted or not: a measured row where the
  // virtualizer has one, the estimate before it does.
  const itemIds = useMemo(() => items.map((item) => item.itemId), [items]);
  const rowAt = useCallback(
    (index: number) => {
      const row = virtualizer.measurementsCache[index];
      return row === undefined
        ? { start: index * CARD_ESTIMATE, size: CARD_ESTIMATE }
        : { start: row.start, size: row.size };
    },
    [virtualizer],
  );
  const drag = useBoardDragColumn({
    columnId: column.id,
    scrollEl,
    itemIds,
    rowAt,
  });
  const dropLine =
    drag.lineIndex === null ? null : (
      <BoardDropLine y={slotLineY(drag.lineIndex, itemIds.length, rowAt)} />
    );

  // Focus follows the KEYBOARD only. The ref starts at the nonce this column
  // mounted with, so neither an <Activity> show replaying this effect nor a
  // regroup remounting the column can claim focus the user never asked for.
  // Scroll first: under virtualization the target card may not be mounted yet,
  // so the focus claim gets a few frames before it gives up.
  // Fully declared rather than suppressed: `scrollEl` is state and belongs in
  // the deps anyway, and `useVirtualizer` returns one instance held in its own
  // `useState` initialiser, so the virtualizer is referentially stable and
  // listing it can't re-run this. The nonce guard makes any extra run a no-op.
  const appliedNonce = useRef(focusNonce);
  useEffect(() => {
    // Recorded on EVERY run, the early returns included. A column that sat
    // inactive through an arrow press would otherwise keep the pre-press nonce
    // and spend it later: clicking a card here — a DRAFT card, say, whose click
    // hands focus to its popup — makes this column active, finds the stale
    // mismatch, and yanks focus back out of the popup a frame later.
    const unseen = appliedNonce.current !== focusNonce;
    appliedNonce.current = focusNonce;
    if (activeIndex === null || !unseen) return;
    virtualizer.scrollToIndex(activeIndex, { align: "auto" });
    let frame = 0;
    // Enough frames for an optimistic reorder to reach the DOM: its splice lands
    // behind an awaited `cancelQueries` and then a notify-batched render, so the
    // right card can be two macrotask hops away rather than one frame.
    let tries = 6;
    const claim = () => {
      tries -= 1;
      const card = scrollEl?.querySelector<HTMLElement>(
        `[data-card-index="${activeIndex}"]`,
      );
      // A node at the right index carrying the WRONG card counts as not rendered
      // yet: the rows are keyed by item id, so a pending reorder leaves the
      // neighbour answering to this index until the splice commits. Focusing it
      // would land the user on the card their own move just swapped past — so the
      // retries run out in silence instead, leaving focus where it is with the
      // cursor already correct.
      if (
        card &&
        (activeItemId === null || card.dataset.itemId === activeItemId)
      ) {
        card.focus();
        // Both axes: the card's own column scrolls vertically, and the board
        // region it sits in scrolls horizontally.
        card.scrollIntoView({ block: "nearest", inline: "nearest" });
        return;
      }
      if (tries === 0) return;
      frame = requestAnimationFrame(claim);
    };
    frame = requestAnimationFrame(claim);
    return () => cancelAnimationFrame(frame);
  }, [activeIndex, activeItemId, focusNonce, scrollEl, virtualizer]);

  const countLabel = `${items.length} ${items.length === 1 ? "item" : "items"}`;
  return (
    <section
      data-column-index={columnIndex}
      data-board-drop-target={drag.tinted ? "" : undefined}
      className={cn(
        BOARD_COLUMN_WIDTH_CLASS,
        "flex flex-col border bg-muted/20",
        BOARD_DROP_TARGET_MOTION.className,
        drag.tinted && BOARD_DROP_TARGET_CLASS,
      )}
      style={BOARD_DROP_TARGET_MOTION.style}
    >
      <h3 className="flex items-center gap-1.5 border-b px-2 py-1.5 text-xs font-medium">
        {column.color === null ? (
          <span className="min-w-0 truncate" onMouseEnter={clipTitleFromText}>
            {column.label}
          </span>
        ) : (
          <OptionValue name={column.label} color={column.color} />
        )}
        <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
          {items.length}
        </span>
      </h3>
      {/* Fixed height (`min-h-0 flex-1`), never `max-h`: an unbounded scroll
          container makes `getTotalSize()` 0 and the cards vanish. A native
          scroll div, not ScrollArea, whose viewport doesn't hand its element to
          `getScrollElement()`. */}
      {/* One listbox PER COLUMN, named by its header: a single board-wide grid
          would have to own all the rows, which the per-column virtualizers can't
          give it. An empty column drops the role rather than putting a bare
          paragraph inside a listbox — the heading above still names it. */}
      <div
        ref={setScrollEl}
        role={items.length === 0 ? undefined : "listbox"}
        aria-label={
          items.length === 0 ? undefined : `${column.label}, ${countLabel}`
        }
        // Stated whether or not a selection is live: the board can always take
        // one, and a listbox that only claimed to be multi-selectable once the
        // user had already built a set would announce the capability too late.
        aria-multiselectable={items.length === 0 ? undefined : true}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {items.length === 0 ? (
          <>
            {/* The empty column has no spacer to draw the drop line in, and
                its scroll div stays unpositioned, so the line gets its own
                zero-height box at the top of the body. */}
            {dropLine !== null && (
              <div role="presentation" className="relative h-0">
                {dropLine}
              </div>
            )}
            <p className="px-2 py-3 text-center text-[11px] text-muted-foreground">
              No items
            </p>
          </>
        ) : (
          <div
            // Presentation like the row wrapper below it: the spacer is the
            // other div standing between the listbox and its options, and
            // marking only one of the two leaves the chain broken.
            role="presentation"
            className="relative w-full"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
          >
            {virtualizer.getVirtualItems().map((vi) => {
              // With NOTHING selected the cursor's own card wears the accent, which
              // is the board exactly as it was before selections existed; the
              // moment a real selection exists, membership alone decides.
              //
              // The redacted test mirrors `pruneSelection`, which drops such a card
              // from the LIVE selection: a card the board re-read as redacted while
              // it was selected would otherwise keep its accent and its
              // `aria-selected` while every verb had already stopped counting it.
              // Per-card content read rather than a prop, so the memo identity the
              // raw `selectedIds` buys is untouched.
              const selectable = items[vi.index].content.kind !== "redacted";
              const selected =
                (selectable && selectedIds.has(items[vi.index].itemId)) ||
                (selectionSize === 0 &&
                  items[vi.index].itemId === cursorItemId);
              return (
                <div
                  key={items[vi.index].itemId}
                  data-index={vi.index}
                  ref={virtualizer.measureElement}
                  // Presentation wrapper so the virtualizer's positioning div
                  // doesn't sit between the listbox and its options.
                  role="presentation"
                  // The gap rides the measured ROW, never the spacer: padding on
                  // the spacer wouldn't move its absolutely-positioned children,
                  // and the first row carries the top gap itself.
                  className={cn(
                    "absolute top-0 left-0 w-full px-1.5 pb-1.5",
                    vi.index === 0 && "pt-1.5",
                  )}
                  style={{ transform: `translateY(${vi.start}px)` }}
                >
                  <BoardDragCardSlot
                    itemId={items[vi.index].itemId}
                    disabled={!selectable}
                  >
                    <BoardCard
                      item={items[vi.index]}
                      index={vi.index}
                      setSize={items.length}
                      columnIndex={columnIndex}
                      selected={selected}
                      checked={selected && selectionSize >= 2}
                      busy={
                        items[vi.index].itemId === busyItemId ||
                        items[vi.index].itemId === openingItemId
                      }
                      peek={items[vi.index].itemId === peekItemId}
                      rovingTab={vi.index === tabStopIndex ? 0 : -1}
                      repoSlug={repoSlug}
                      ghHost={ghHost}
                      chipFields={chipFields}
                      onFocus={onCardFocus}
                      onPeekChange={onPeekChange}
                      onOpen={onOpen}
                    />
                  </BoardDragCardSlot>
                </div>
              );
            })}
            {dropLine}
          </div>
        )}
      </div>
    </section>
  );
});
