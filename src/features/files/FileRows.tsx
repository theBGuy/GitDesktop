import { useVirtualizer } from "@tanstack/react-virtual";
import {
  memo,
  type Ref,
  type RefObject,
  useCallback,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { hiddenNote } from "@/features/diff/cap-diff";
import { SnapshotMark } from "@/features/diff/snapshot-mark";
import { inView, revealElement, wholeInView } from "@/features/find/find-dom";
import type { LineMatches } from "@/features/find/find-text";
import {
  FIND_MARK_CLASS,
  FIND_MARK_CURRENT_CLASS,
} from "@/features/find/highlight-registry";
import { COPY_FAILED, writeClipboard } from "@/lib/clipboard";
import { isEditableTarget } from "@/lib/hotkeys/binding";
import { cn } from "@/lib/utils";
import {
  comparePositions,
  keptLine,
  type LinePosition,
  movedBlock,
  textBetween,
} from "./line-positions";
import { displayLine } from "./line-runs";
import { hiddenMark, rowSegments, type SegmentMark } from "./row-segments";
import {
  comesBefore,
  type DomPoint,
  drawnEnd,
  heldPoint,
  LINE_TEXT_ATTR,
  pointIn,
  positionIn,
  rowsInView,
} from "./selection-dom";
import type { FileColors } from "./use-file-colors";
import type { FileText } from "./viewed-file";

/** Whole pixels: WebKit cuts scroll offsets to whole ones under zoom. The class repeats it. */
const ROW_PX = 18;
const ROW_TEXT_CLASS = "text-[11px] leading-[18px]";

/** Rows drawn past either edge of the view, or fewer that wrap, up to the same height: a letter
 *  that fills long lines puts thousands of marks in each. */
const OVERSCAN = 24;

/** More than any drawable file has lines, so no two texts share a row key. */
const KEYS_PER_TEXT = 100_000_000;

/** On whatever draws the current match: its text, or the note of the line that hides it. */
const CURRENT_ATTR = "data-find-current";

const MARK_CLASS: Record<SegmentMark, string> = {
  match: FIND_MARK_CLASS,
  current: FIND_MARK_CURRENT_CLASS,
};

/** The matches on screen, with the text they were found in. */
export interface FileMarks {
  lines: readonly string[];
  matches: LineMatches;
  current: number;
}

/** A match to bring into view once the rows that mark it are drawn. */
export interface WantedMatch {
  matches: LineMatches;
  index: number;
}

/** A line to show; `seq` tells two jumps to one line apart. */
export interface LineJump {
  line: number;
  seq: number;
}

export interface FileRowsHandle {
  selectAll(): void;
  /** Selects whole lines from the keyboard, or moves the far end by one. */
  extendSelection(by: 1 | -1): void;
  /** Takes the selection to an end of the file. The browser would put its end outside the rows,
   *  where it only stands for the ones in view. */
  extendToEdge(edge: "start" | "end"): void;
  /** The marked line while its row is in view, else the one at the top of the view. */
  readingLine(): number;
  /** Whether the match last made current, on `line`, is in view or the list is still on its way
   *  there. After a search without a match no mark says where in the line it was, so its row
   *  answers. */
  isShowing(line: number): boolean;
}

/** Both ends of a selection, as places in the file. */
interface Places {
  anchor: LinePosition;
  focus: LinePosition;
}

interface End extends DomPoint {
  at: LinePosition;
  outside: boolean;
}

/** The live selection's ends, each with the DOM point it was read from. */
interface Ends {
  anchor: End;
  focus: End;
}

/** A number that rises whenever `value` becomes another one. */
function useGeneration(value: unknown): number {
  const [seen, setSeen] = useState({ value, count: 0 });
  if (seen.value === value) return seen.count;
  const next = { value, count: seen.count + 1 };
  setSeen(next);
  return next.count;
}

/** The same text in memory of its own: WebKit keeps the whole file for as long as a drawn slice of
 *  it lives, also after the dialog closes. */
const ownCopy = (text: string): string => JSON.parse(JSON.stringify(text));

const drawnLength = (line: string) => displayLine(line).text.length;

/** The whole of the lines from `near` to `far`, in either order. */
function wholeLines(
  lines: readonly string[],
  near: number,
  far: number,
): Places {
  const start = (line: number) => ({ line, column: 0 });
  const end = (line: number) => ({ line, column: drawnLength(lines[line]) });
  return far >= near
    ? { anchor: start(near), focus: end(far) }
    : { anchor: end(near), focus: start(far) };
}

const samePlaces = (a: Places, b: Places) =>
  comparePositions(a.anchor, b.anchor) === 0 &&
  comparePositions(a.focus, b.focus) === 0;

/** The lines the keys selected: where they began, and the one the next press moves. */
interface KeyedLines {
  near: number;
  far: number;
}

/** Whether a selection in `lines` is the one the keys made, not a later one by the mouse. */
const isKeyed = (
  keyed: KeyedLines | null,
  places: Places,
  lines: readonly string[],
): keyed is KeyedLines =>
  keyed !== null &&
  keyed.near < lines.length &&
  keyed.far < lines.length &&
  samePlaces(places, wholeLines(lines, keyed.near, keyed.far));

interface RowProps {
  index: number;
  top: number;
  line: string;
  count: number;
  numberWidth: string;
  colors: FileColors;
  marks: FileMarks | null;
  marked: boolean;
  measure: (node: HTMLElement | null) => void;
  onMarkLine: (line: number) => void;
}

const FileRow = memo(function FileRow({
  index,
  top,
  line,
  count,
  numberWidth,
  colors,
  marks,
  marked,
  measure,
  onMarkLine,
}: RowProps) {
  const { text, hidden } = displayLine(line);
  const matches = marks?.matches ?? null;
  const current = marks?.current ?? -1;
  const segments = rowSegments(
    colors.runsFor(index),
    text.length,
    matches,
    index,
    current,
  );
  const inHidden =
    hidden > 0 ? hiddenMark(matches, index, text.length, current) : null;
  const number = index + 1;
  return (
    <div
      ref={measure}
      data-index={index}
      role="listitem"
      aria-setsize={count}
      aria-posinset={number}
      // A direction of its own: a control character in one line can't turn the next, or a number.
      dir="ltr"
      className={cn(
        // Weaker in the dark themes: a comment falls under 4.5:1 on more of it.
        "absolute left-0 flex w-full items-start hover:bg-muted/40 dark:hover:bg-muted/20",
        hidden > 0 && "flex-wrap",
        // Two lines and no tint: the code's own colors fall under 4.5:1 on one.
        marked &&
          "shadow-[inset_0_1px_0_var(--primary),inset_0_-1px_0_var(--primary)]",
      )}
      // Not a transform: Chromium leaves those out when it looks for the row nearest to a drag that
      // left the rows, and then takes the first one mounted.
      style={{ top }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label={marked ? `Line ${number}, marked` : `Line ${number}`}
        // Drawn by the class, so a copy never holds it. Not `select-none`: a drag that ends on such
        // a box is given a line far from it.
        data-number={marked ? `→ ${number}` : number}
        // The press never moves focus into a row, which a scroll takes away.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => onMarkLine(number)}
        className={cn(
          "box-content shrink-0 cursor-pointer pr-2 text-right whitespace-pre before:content-[attr(data-number)]",
          marked
            ? "bg-accent font-bold text-accent-foreground"
            : "text-muted-foreground hover:text-foreground",
        )}
        style={{ width: numberWidth }}
      />
      <span
        {...{ [LINE_TEXT_ATTR]: "" }}
        className="min-w-0 flex-1 pr-3 [overflow-wrap:anywhere] whitespace-pre-wrap"
      >
        {segments.length === 0 ? (
          // Gives a click on an empty line a place to land, and adds no text.
          <br />
        ) : (
          segments.map((segment, i) => (
            <span
              key={i}
              className={
                segment.mark ? MARK_CLASS[segment.mark] : segment.className
              }
              style={
                segment.color || segment.italic || segment.bold
                  ? {
                      color: segment.color,
                      fontStyle: segment.italic ? "italic" : undefined,
                      fontWeight: segment.bold ? "bold" : undefined,
                    }
                  : undefined
              }
              {...{
                [CURRENT_ATTR]: segment.mark === "current" ? "" : undefined,
              }}
            >
              {ownCopy(segment.text)}
            </span>
          ))
        )}
      </span>
      {hidden > 0 ? (
        <span
          // Not `select-none`: a drag that ends on such a box is given a line far from it.
          className="basis-full pr-3 text-muted-foreground"
          style={{ paddingLeft: `calc(${numberWidth} + 0.5rem)` }}
        >
          <span
            className={inHidden ? MARK_CLASS[inHidden] : undefined}
            {...{ [CURRENT_ATTR]: inHidden === "current" ? "" : undefined }}
          >
            {`${hiddenNote(hidden)}${CUT_NOTE[inHidden ?? "none"]}`}
          </span>
        </span>
      ) : null}
    </div>
  );
});

const CUT_NOTE: Record<SegmentMark | "none", string> = {
  none: "",
  match: ", with a match there",
  current: ", the current match is there",
};

/**
 * A text's rows, drawn as they come into view, and the browser's own selection over them. The
 * selection stands on DOM nodes that come, go and are repainted, so its two rows stay mounted, its
 * ends are read ahead of each repaint and put back after it, and a copy is built from the text.
 * A leaf of its own: `useVirtualizer` keeps its component out of the React Compiler.
 */
export function FileRows({
  file,
  colors,
  marks,
  wantedMatch,
  markedLine,
  jump,
  scroller,
  popupRef,
  handleRef,
  onMarkLine,
}: {
  file: FileText;
  colors: FileColors;
  marks: FileMarks | null;
  wantedMatch: RefObject<WantedMatch | null>;
  /** Counted from 1, as drawn. */
  markedLine: number | null;
  jump: LineJump | null;
  scroller: HTMLElement | null;
  /** The dialog around the rows, whose focus says whose a Select all is. */
  popupRef: RefObject<HTMLElement | null>;
  handleRef: Ref<FileRowsHandle>;
  onMarkLine: (line: number) => void;
}) {
  const { text, lines } = file;
  const rowsRef = useRef<HTMLDivElement>(null);
  const textGeneration = useGeneration(lines);
  const colorGeneration = useGeneration(colors);
  const markGeneration = useGeneration(marks);

  // ------------------------------------------------------- the rows that stay
  const [pins, setPins] = useState<readonly [number, number] | null>(null);
  /** After a new text: the line the pane holds still. What will be drawn around it is mounted a
   *  commit ahead of the scroll there, since the list goes wrong by the rows it first measures
   *  while it is on its way. */
  const [heldLine, setHeldLine] = useState<LineJump | null>(null);
  const kept = new Set(pins ?? []);
  if (heldLine) {
    const rowsShown = Math.ceil((scroller?.clientHeight ?? 0) / ROW_PX);
    const from = heldLine.line - OVERSCAN;
    const to = heldLine.line + rowsShown + OVERSCAN;
    for (let line = Math.max(0, from); line <= to; line++) kept.add(line);
  }
  // A line kept from a longer text is past the end of this one, and the list throws on it.
  const keptRows = [...kept]
    .filter((line) => line < lines.length)
    .sort((a, b) => a - b);

  /** The list itself, for the range it asks for, perhaps while the hook makes it. */
  const list = useRef<{
    measurementsCache: readonly { size: number }[];
  } | null>(null);
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scroller,
    estimateSize: () => ROW_PX,
    overscan: OVERSCAN,
    // One function per text: another one makes the list place every row again (13 to 20 ms at
    // 1,500,000 lines).
    getItemKey: useCallback(
      (index: number) => textGeneration * KEYS_PER_TEXT + index,
      [textGeneration],
    ),
    // In line order, which the browser's selection needs of the DOM.
    rangeExtractor: ({ startIndex, endIndex, overscan, count }) => {
      const heights = list.current?.measurementsCache;
      const past = (edge: number, step: 1 | -1, last: number) => {
        let at = edge;
        let height = 0;
        for (let rows = 0; rows < overscan && at !== last; rows++) {
          if (height >= overscan * ROW_PX) break;
          at += step;
          height += heights?.[at]?.size ?? ROW_PX;
        }
        return at;
      };
      const from = past(startIndex, -1, 0);
      const to = past(endIndex, 1, count - 1);
      const range = [];
      for (let i = from; i <= to; i++) range.push(i);
      return [
        ...keptRows.filter((line) => line < from),
        ...range,
        ...keptRows.filter((line) => line > to),
      ];
    },
  });

  list.current = virtualizer;

  // ----------------------------------------------------------- the selection
  const ends = useRef<Ends | null>(null);
  /** Between a press and its release: where the pointer is, the selection's places before it, and
   *  whether it changed them. A press on the scrollbar doesn't, but a repaint reports the selection
   *  again under it. */
  const press = useRef<{
    y: number;
    at: Places | null;
    selects: boolean;
  } | null>(null);
  /** A selection waiting for the commit that mounts its rows. */
  const waiting = useRef<Places | null>(null);
  /** The lines the keys selected: a selected empty line is a collapsed selection. */
  const keyed = useRef<KeyedLines | null>(null);
  /** The lines a Select all took, whose copy alone takes the final line break. Its places don't
   *  tell: lines can be selected from end to end, and in a file of one line break its two ends are
   *  one place, as a caret's are. */
  const allOf = useRef<readonly string[] | null>(null);

  const allPlaces = (): Places | null => {
    const last = lines.length - 1;
    return last < 0 ? null : wholeLines(lines, 0, last);
  };

  /** Whether the browser selected everything it could, from a place before the rows. Its end is
   *  usually in the last mounted row, since nothing after the list can be selected. */
  const isSelectAll = (rows: Element, selection: Selection): boolean => {
    if (selection.isCollapsed) return false;
    if (!popupRef.current?.contains(document.activeElement)) return false;
    const range = selection.getRangeAt(0);
    const from = heldPoint(range.startContainer, range.startOffset);
    if (rows.contains(from.node) || !comesBefore(rows, from)) return false;
    const to = heldPoint(range.endContainer, range.endOffset);
    const at = positionIn(rows, to);
    if (at === null) return !comesBefore(rows, to);
    const last = rows.lastElementChild;
    return last !== null && comparePositions(at, drawnEnd(last)) >= 0;
  };

  /** Which edge of the rows' box a drag that selects is past. The browsers pick a row for it that
   *  can be far from the view, and don't move on while the list scrolls under a still pointer. */
  const draggedPast = (): "top" | "bottom" | null => {
    if (!press.current?.selects || !scroller) return null;
    const box = scroller.getBoundingClientRect();
    if (press.current.y < box.top) return "top";
    return press.current.y > box.bottom ? "bottom" : null;
  };

  /** The live selection, when an end of it is in these rows. While a pointer selects (`held`), an
   *  end outside stands for the rows in view now, never for the ones it stood for before. */
  const readSelectionAs = (held: boolean): Ends | "all" | null => {
    const rows = rowsRef.current;
    const selection = document.getSelection();
    if (!rows || !scroller || !selection || selection.rangeCount === 0)
      return null;
    const { anchorNode, focusNode } = selection;
    if (!anchorNode || !focusNode || isEditableTarget(document.activeElement))
      return null;
    if (!held && isSelectAll(rows, selection)) return "all";
    const points = {
      anchor: heldPoint(anchorNode, selection.anchorOffset),
      focus: heldPoint(focusNode, selection.focusOffset),
    };
    const inside = {
      anchor: positionIn(rows, points.anchor),
      focus: positionIn(rows, points.focus),
    };
    if (!inside.anchor && !inside.focus) return null;
    const endOf = (which: keyof Ends): End => {
      const point = points[which];
      const own = inside[which];
      const past = held && which === "focus" ? draggedPast() : null;
      if (own && !past) return { ...point, at: own, outside: false };
      const was = ends.current?.[which];
      if (
        !held &&
        was?.outside &&
        was.node === point.node &&
        was.offset === point.offset
      )
        return was;
      const view = rowsInView(rows, scroller);
      const other = inside[which === "anchor" ? "focus" : "anchor"];
      const at = view
        ? (past ? past === "top" : comesBefore(rows, point))
          ? { line: drawnEnd(view.first).line, column: 0 }
          : drawnEnd(view.last)
        : (was?.at ?? own ?? (other as LinePosition));
      return { ...point, at, outside: true };
    };
    return { anchor: endOf("anchor"), focus: endOf("focus") };
  };

  const placesOf = (now: Ends | "all" | null): Places | null => {
    if (now === "all") return allPlaces();
    return now && { anchor: now.anchor.at, focus: now.focus.at };
  };

  const readSelection = (): Ends | "all" | null => {
    const { current: pressed } = press;
    if (pressed && !pressed.selects) {
      const places = placesOf(readSelectionAs(false));
      const isSame =
        places && pressed.at
          ? samePlaces(places, pressed.at)
          : places === pressed.at;
      if (!isSame) {
        pressed.selects = true;
        keyed.current = null;
        allOf.current = null;
      }
    }
    return readSelectionAs(pressed?.selects ?? false);
  };

  const pin = (places: Places | null) => {
    const at = places && [places.anchor.line, places.focus.line];
    if (pins?.[0] === at?.[0] && pins?.[1] === at?.[1]) return;
    setPins(at && [at[0], at[1]]);
  };

  /** Puts the browser's selection on the rows; false while one of them isn't mounted. */
  const writeSelection = ({ anchor, focus }: Places): boolean => {
    const rows = rowsRef.current;
    const from = rows && pointIn(rows, anchor);
    const to = rows && pointIn(rows, focus);
    const selection = document.getSelection();
    if (!from || !to || !selection) return false;
    if (
      selection.anchorNode !== from.node ||
      selection.anchorOffset !== from.offset ||
      selection.focusNode !== to.node ||
      selection.focusOffset !== to.offset
    )
      selection.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
    ends.current = {
      anchor: { ...from, at: anchor, outside: false },
      focus: { ...to, at: focus, outside: false },
    };
    return true;
  };

  /** A selection of the pane's own under a press isn't one the press made. */
  const keepPress = (places: Places | null) => {
    if (press.current && !press.current.selects) press.current.at = places;
  };

  const select = (places: Places) => {
    keepPress(places);
    waiting.current = writeSelection(places) ? null : places;
    pin(places);
  };

  const selectAll = () => {
    const all = allPlaces();
    if (!all) return;
    select(all);
    keyed.current = { near: 0, far: lines.length - 1 };
    allOf.current = lines;
  };

  /** The selection's two places, the whole file's for a Select all of the browser's. */
  const selectedPlaces = (): Places | null => placesOf(readSelection());

  const dropSelection = () => {
    keepPress(null);
    document.getSelection()?.removeAllRanges();
    ends.current = null;
    pin(null);
  };

  const onSelectionChange = useEffectEvent(() => {
    const now = readSelection();
    if (now === "all") {
      selectAll();
      return;
    }
    const places = placesOf(now);
    if (places && draggedPast()) {
      select(places);
      return;
    }
    waiting.current = null;
    ends.current = now;
    const all = places && allPlaces();
    if (!all || !samePlaces(places, all)) allOf.current = null;
    pin(places);
  });

  const onPointerDown = useEffectEvent((e: PointerEvent) => {
    if (e.button !== 0) return;
    press.current = null;
    const at = selectedPlaces();
    press.current = { y: e.clientY, at, selects: false };
    // A caret put where a Select all or the keys' empty line stands changes nothing, so no event
    // would tell of it. A press beside the text keeps both, and so does one on a longer selection,
    // which may leave it as it is.
    const isOnePlace = !at || comparePositions(at.anchor, at.focus) === 0;
    if (
      isOnePlace &&
      e.target instanceof Element &&
      e.target.closest("[data-line-text]")
    ) {
      allOf.current = null;
      keyed.current = null;
    }
  });

  const onPointerMove = useEffectEvent((e: PointerEvent) => {
    if (press.current) press.current.y = e.clientY;
  });

  // The rows go by under a drag held past an edge, and its end goes with them.
  const onScroll = useEffectEvent(() => {
    if (!draggedPast()) return;
    const now = readSelection();
    if (now && now !== "all")
      select({ anchor: now.anchor.at, focus: now.focus.at });
  });

  // An end left outside the rows would slide with the next scroll, so the release puts it on one.
  const onPointerUp = useEffectEvent(() => {
    if (!press.current) return;
    const now = readSelection();
    press.current = null;
    if (now === null || now === "all") return;
    if (now.anchor.outside || now.focus.outside)
      select({ anchor: now.anchor.at, focus: now.focus.at });
  });

  // Of the pointer, or of the press by what can keep its release from coming: a drag of the selected
  // text, or the context menu that Ctrl with the main button opens on a Mac.
  const onPressEnd = useEffectEvent(() => {
    press.current = null;
  });

  // On the document: a drag that began on the title leaves focus outside the pane.
  const onCopy = useEffectEvent((e: ClipboardEvent) => {
    const wasAll = readSelection() === "all";
    const places = selectedPlaces();
    if (!places) return;
    const isCaret = comparePositions(places.anchor, places.focus) === 0;
    const all = allOf.current === lines ? allPlaces() : null;
    // Only a Select all takes the final line break: told by place, selected lines would gain or
    // lose it as the file changes below them.
    const isWholeFile = wasAll || (all !== null && samePlaces(places, all));
    if (isCaret && !isWholeFile) return;
    const forward = comparePositions(places.anchor, places.focus) <= 0;
    const from = forward ? places.anchor : places.focus;
    const last = forward ? places.focus : places.anchor;
    // The end of a cut line's drawn text stands for the whole line where it ends the selection.
    const { length } = lines[last.line] ?? "";
    const to =
      last.column >= drawnLength(lines[last.line] ?? "")
        ? { line: last.line, column: length }
        : last;
    const copied = isWholeFile ? text : textBetween(text, from, to);
    if (copied === "") return;
    e.preventDefault();
    writeClipboard(copied).then(
      () => {
        if (copied.includes("\0"))
          toast.success(
            "Copied. Some programs stop pasting at the first NUL character.",
          );
      },
      () => toast.error(COPY_FAILED),
    );
  });

  const onLeave = useEffectEvent(() => {
    if (ends.current) document.getSelection()?.removeAllRanges();
    ends.current = null;
    waiting.current = null;
    press.current = null;
    keyed.current = null;
    allOf.current = null;
    setPins(null);
  });

  useLayoutEffect(() => {
    const doc = document;
    doc.addEventListener("selectionchange", onSelectionChange);
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("pointermove", onPointerMove, true);
    doc.addEventListener("pointerup", onPointerUp, true);
    doc.addEventListener("pointercancel", onPressEnd, true);
    doc.addEventListener("dragstart", onPressEnd, true);
    doc.addEventListener("contextmenu", onPressEnd, true);
    doc.addEventListener("copy", onCopy);
    return () => {
      doc.removeEventListener("selectionchange", onSelectionChange);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("pointermove", onPointerMove, true);
      doc.removeEventListener("pointerup", onPointerUp, true);
      doc.removeEventListener("pointercancel", onPressEnd, true);
      doc.removeEventListener("dragstart", onPressEnd, true);
      doc.removeEventListener("contextmenu", onPressEnd, true);
      doc.removeEventListener("copy", onCopy);
      onLeave();
    };
  }, []);

  useLayoutEffect(() => {
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller?.removeEventListener("scroll", onScroll);
  }, [scroller]);

  const topLineInView = (): number => readTop()?.line ?? 0;

  /** The line the list is scrolling to: its row is drawn only some frames later. */
  const arriving = useRef<{ line: number } | null>(null);
  const scrollToLine = (line: number, settled?: (reached: boolean) => void) => {
    const arrival = { line };
    arriving.current = arrival;
    virtualizer.scrollToIndex(line, {
      align: "center",
      onSettled: (reached) => {
        if (arriving.current === arrival) arriving.current = null;
        settled?.(reached);
      },
    });
  };

  const isRowShowing = (line: number): boolean => {
    if (arriving.current?.line === line) return true;
    const rows = rowsRef.current;
    const view = rows && scroller && rowsInView(rows, scroller);
    return (
      !!view &&
      drawnEnd(view.first).line <= line &&
      line <= drawnEnd(view.last).line
    );
  };

  const readingLine = (): number => {
    const marked = markedLine === null ? null : markedLine - 1;
    return marked !== null && isRowShowing(marked) ? marked : topLineInView();
  };

  useImperativeHandle(handleRef, () => ({
    selectAll,
    extendSelection(by) {
      const last = lines.length - 1;
      const own = selectedPlaces();
      const held = keyed.current;
      let next: Places;
      let far: number;
      if (own && isKeyed(held, own, lines)) {
        far = Math.min(last, Math.max(0, held.far + by));
        keyed.current = { near: held.near, far };
        next = wholeLines(lines, held.near, far);
      } else if (own && comparePositions(own.anchor, own.focus) !== 0) {
        const { anchor } = own;
        const reached = (line: number): LinePosition => {
          if (line < 0) return { line: 0, column: 0 };
          const at = Math.min(line, last);
          const column = at >= anchor.line ? drawnLength(lines[at]) : 0;
          return { line: at, column };
        };
        let focus = reached(own.focus.line + by);
        // On the anchor nothing would be selected, so the end goes past it, if there is a line.
        if (comparePositions(anchor, focus) === 0)
          focus = reached(focus.line + by);
        if (comparePositions(anchor, focus) === 0) return;
        far = focus.line;
        keyed.current = null;
        next = { anchor, focus };
      } else {
        far = readingLine();
        keyed.current = { near: far, far };
        next = wholeLines(lines, far, far);
      }
      allOf.current = null;
      select(next);
      virtualizer.scrollToIndex(far, { align: "auto" });
    },
    extendToEdge(edge) {
      const last = lines.length - 1;
      const own = selectedPlaces();
      const held = keyed.current;
      const far = edge === "end" ? last : 0;
      const column = edge === "end" ? drawnLength(lines[last]) : 0;
      const focus = { line: far, column };
      const isLines = own !== null && isKeyed(held, own, lines);
      const isText =
        own !== null &&
        !isLines &&
        comparePositions(own.anchor, own.focus) !== 0;
      allOf.current = null;
      if (isText && comparePositions(own.anchor, focus) !== 0) {
        keyed.current = null;
        select({ anchor: own.anchor, focus });
      } else {
        // On its own anchor nothing would be selected, so the edge's line is, whole.
        const other = isText ? far : readingLine();
        const near = isLines ? held.near : other;
        keyed.current = { near, far };
        select(wholeLines(lines, near, far));
      }
      virtualizer.scrollToIndex(far, { align: edge });
    },
    readingLine,
    isShowing(line) {
      if (arriving.current?.line === line) return true;
      const drawnMarks = [
        ...(rowsRef.current?.querySelectorAll(`[${CURRENT_ATTR}]`) ?? []),
      ];
      if (drawnMarks.length > 0) return drawnMarks.some(inView);
      return (liveMarks.current?.current ?? -1) < 0 && isRowShowing(line);
    },
  }));

  // --------------------------------------------------- through a repaint
  /** What the reader saw just before the DOM changed. */
  const before = useRef<{
    selection: Places | "all" | null;
    /** The top row in view and how far it is scrolled past; null at the very top. */
    top: { line: number; past: number } | null;
  }>({ selection: null, top: null });
  const readTop = (): { line: number; past: number } | null => {
    const rows = rowsRef.current;
    if (!rows || !scroller || scroller.scrollTop <= 0) return null;
    const first = rowsInView(rows, scroller)?.first;
    if (first) {
      const edge = scroller.getBoundingClientRect().top + scroller.clientTop;
      const past = edge - first.getBoundingClientRect().top;
      return { line: drawnEnd(first).line, past };
    }
    // The rows haven't caught up with the last scroll yet.
    const at = scroller.scrollTop;
    const item = virtualizer.getVirtualItemForOffset(at);
    return item ? { line: item.index, past: at - item.start } : null;
  };
  const readBefore = () => {
    // A selection that still waits for its rows is the newest: the DOM holds the one before it.
    let selection: Places | "all" | null = waiting.current;
    if (selection === null) {
      const read = readSelection();
      selection = read === "all" ? read : placesOf(read);
    }
    before.current = { selection, top: readTop() };
  };

  const drawnLines = useRef(lines);
  const holding = useRef<{ line: number; past: number } | null>(null);
  const repaint = `${textGeneration}:${colorGeneration}:${markGeneration}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per repaint of the rows, with what that commit drew
  useLayoutEffect(() => {
    const { selection: read, top } = before.current;
    // A field that took the focus since: the browser's selection is its caret now, and Chromium
    // types nowhere once it is moved.
    const was = isEditableTarget(document.activeElement) ? null : read;
    before.current = { selection: null, top: null };
    const old = drawnLines.current;
    drawnLines.current = lines;
    // A selection that still waits for its rows was read above, so nothing writes it later as it is.
    waiting.current = null;
    // The keys' lines count in the old text: only a selection that is still theirs takes them along.
    const held = keyed.current;
    keyed.current = null;
    // A Select all means the whole file, so it takes the whole new one.
    if (
      was === "all" ||
      (was &&
        allOf.current === old &&
        samePlaces(was, wholeLines(old, 0, old.length - 1)))
    )
      selectAll();
    else if (was) {
      // As one block: ends carried one by one can close on other text than was selected.
      const by = movedBlock(old, lines, was.anchor, was.focus);
      if (by === null) dropSelection();
      else {
        const anchor = { ...was.anchor, line: was.anchor.line + by };
        const focus = { ...was.focus, line: was.focus.line + by };
        select({ anchor, focus });
        if (isKeyed(held, was, old))
          keyed.current = { near: anchor.line, far: focus.line };
      }
    }
    if (old === lines || !top) return;
    const line = keptLine(old, lines, top.line);
    holding.current = { line, past: top.past };
    setHeldLine((was) => ({ line, seq: (was?.seq ?? 0) + 1 }));
  }, [repaint]);

  // The commit that drew the held line and the rows around it, so their heights are known: one
  // write puts it back where the reader had it.
  useLayoutEffect(() => {
    const hold = holding.current;
    holding.current = null;
    if (!heldLine || !hold) return;
    const start = virtualizer.getOffsetForIndex(hold.line, "start")?.[0] ?? 0;
    virtualizer.scrollToOffset(start + hold.past, {
      onSettled: () => setHeldLine((now) => (now === heldLine ? null : now)),
    });
  }, [heldLine, virtualizer]);

  // Every commit: the one that mounts both rows of a waiting selection isn't known ahead.
  useLayoutEffect(() => {
    if (waiting.current && writeSelection(waiting.current))
      waiting.current = null;
  });

  // ------------------------------------------------------------- what to show
  const shownMarks = marks?.lines === lines ? marks : null;
  const liveMarks = useRef(shownMarks);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per published marks, in the commit that draws them
  useLayoutEffect(() => {
    liveMarks.current = shownMarks;
    const wanted = wantedMatch.current;
    wantedMatch.current = null;
    if (!wanted || !shownMarks || !scroller) return;
    const isLive = () =>
      liveMarks.current?.matches === wanted.matches &&
      liveMarks.current.current === wanted.index;
    if (!isLive()) return;
    const showMark = () => {
      const mark = rowsRef.current?.querySelector(`[${CURRENT_ATTR}]`);
      if (mark) revealElement(mark, scroller);
      return !!mark;
    };
    if (showMark()) return;
    // Not before it settles: the list corrects its target for some frames, and would undo a move
    // inside a tall row.
    scrollToLine(wanted.matches.lines[wanted.index], (reached) => {
      if (reached && isLive()) showMark();
    });
  }, [markGeneration]);

  const jumped = useRef(jump?.seq);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a jump is one request, consumed once
  useLayoutEffect(() => {
    if (!jump || jumped.current === jump.seq) return;
    jumped.current = jump.seq;
    const row = rowsRef.current?.querySelector(
      `:scope > [data-index="${jump.line - 1}"]`,
    );
    if (!row || !wholeInView(row)) scrollToLine(jump.line - 1);
  }, [jump]);

  const numberWidth = `${String(lines.length).length + 2}ch`;
  return (
    <div
      ref={rowsRef}
      role="presentation"
      className={cn("gd-code relative w-full font-mono", ROW_TEXT_CLASS)}
      style={{ height: `${virtualizer.getTotalSize()}px` }}
    >
      {virtualizer.getVirtualItems().map(({ key, index, start }) => (
        <FileRow
          key={key}
          index={index}
          top={start}
          line={lines[index]}
          count={lines.length}
          numberWidth={numberWidth}
          colors={colors}
          marks={shownMarks}
          marked={markedLine === index + 1}
          measure={virtualizer.measureElement}
          onMarkLine={onMarkLine}
        />
      ))}
      <SnapshotMark on={repaint} read={readBefore} />
    </div>
  );
}
