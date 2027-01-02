import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import "@/features/diff/code-highlight.css";
import {
  findInLines,
  type LineMatches,
  lineMatchRange,
} from "@/features/find/find-text";
import { type FindSource, useFindScope } from "@/features/find/use-find-scope";
import { focusIsLost } from "@/lib/focus-lost";
import { eventToBinding, isMac } from "@/lib/hotkeys/binding";
import { fromOtherModal } from "@/lib/hotkeys/open-modal";
import {
  type FileMarks,
  FileRows,
  type FileRowsHandle,
  type LineJump,
  type WantedMatch,
} from "./FileRows";
import {
  carriedLine,
  comparePositions,
  type LinePosition,
} from "./line-positions";
import { useFileColors } from "./use-file-colors";
import type { FileText } from "./viewed-file";

/** Where the searches start for as long as the reader stays where the last one left them. */
interface SearchStart {
  /** The text it counts in. */
  lines: readonly string[];
  /** The last jump to a line before it: a later one takes the reader away. */
  jump: LineJump | null;
  from: LinePosition;
  /** The line of the match last made current. */
  shown: number | null;
}

/** The index of the first match at `from` or after it; their count when there is none. */
function firstMatchFrom(
  { count, lines, starts }: LineMatches,
  from: LinePosition,
): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const at = { line: lines[mid], column: starts[mid] };
    if (comparePositions(at, from) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The file's text in rows, with the find bar above it. Mounted only while there are rows to
 *  draw. `file` stays one object for as long as its text is the same. */
export function FileTextPane({
  repoPath,
  path,
  name,
  label,
  shownRev,
  file,
  open,
  markedLine,
  jump,
  popupRef,
  hostRef,
  scrollerRef,
  onMarkLine,
}: {
  repoPath: string;
  path: string;
  name: string;
  /** The words of the version shown. */
  label: string;
  shownRev: string | null;
  file: FileText;
  open: boolean;
  markedLine: number | null;
  jump: LineJump | null;
  popupRef: RefObject<HTMLElement | null>;
  hostRef: RefObject<HTMLElement | null>;
  scrollerRef: RefObject<HTMLDivElement | null>;
  onMarkLine: (line: number) => void;
}) {
  const { lines } = file;
  const colors = useFileColors({ repoPath, path, file });
  // State, not a ref: the list starts over once its scroller is there (docs/list-virtualization.md).
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const attachScroller = useCallback(
    (node: HTMLDivElement | null) => {
      scrollerRef.current = node;
      setScroller(node);
    },
    [scrollerRef],
  );
  // A pane that comes after its dialog takes the focus the dialog's host was keeping for it, never
  // one the reader has put on a control. In the dialog's own first commit neither ref is set yet
  // and Base UI places the focus itself.
  useLayoutEffect(() => {
    if (popupRef.current === null) return;
    if (focusIsLost() || document.activeElement === hostRef.current)
      scrollerRef.current?.focus({ preventScroll: true });
  }, [popupRef, hostRef, scrollerRef]);

  // Outside the source object, since a close can reach a source that never searched.
  const found = useRef<{
    lines: readonly string[];
    matches: LineMatches;
    /** Whether the next match made current is where later searches start: one a step or a
     *  backward search went to, not a forward search's own. */
    movesStart: boolean;
    /** The search before in another text, kept until this one's current match is known. */
    before: { lines: readonly string[]; matches: LineMatches } | null;
  }>(null);
  // Not the top of the view at each search: showing a match scrolls, so every letter typed would
  // start further down.
  const searchStart = useRef<SearchStart | null>(null);
  const rows = useRef<FileRowsHandle>(null);
  const wantedMatch = useRef<WantedMatch | null>(null);
  const [marks, setMarks] = useState<FileMarks | null>(null);
  const textSource: FindSource = {
    search(query, options) {
      const matches = findInLines(lines, query, options);
      const was = found.current;
      const before =
        was && was.lines !== lines
          ? { lines: was.lines, matches: was.matches }
          : null;
      found.current = { lines, matches, movesStart: false, before };
      return matches.count;
    },
    start(dir) {
      if (!found.current) return 0;
      const was = searchStart.current;
      const stayed =
        was !== null &&
        was.lines === lines &&
        was.jump === jump &&
        was.shown !== null &&
        rows.current?.isShowing(was.shown);
      const from = stayed
        ? was.from
        : { line: rows.current?.readingLine() ?? 0, column: 0 };
      searchStart.current = { lines, jump, from, shown: null };
      found.current.movesStart = dir === -1;
      const next = firstMatchFrom(found.current.matches, from);
      return dir === 1 ? next : next - 1;
    },
    carry(current) {
      const now = found.current;
      if (!now?.before) return current;
      const { lines: oldLines, matches } = now.before;
      const oldLine = matches.lines[current];
      const rank = current - lineMatchRange(matches, oldLine).first;
      const { at, was } = carriedLine(oldLines, lines, oldLine);
      const { first, end } = lineMatchRange(now.matches, at);
      // Its own line is gone, so the last match above the gap is current, and Next goes to the
      // nearest below it.
      if (was !== 0) return Math.max(0, (was > 0 ? first : end) - 1);
      // On a line without one any more, the match before it, for the same reason.
      return Math.max(0, Math.min(first + rank, end - 1));
    },
    show(current, reveal) {
      if (found.current?.lines !== lines) return;
      const { matches, movesStart } = found.current;
      const shown = searchStart.current?.shown ?? null;
      if (current < 0) {
        // The last chance to ask: this takes the mark of the match before away.
        if (shown !== null && !rows.current?.isShowing(shown))
          searchStart.current = null;
      } else {
        const line = matches.lines[current];
        if (movesStart && !reveal)
          searchStart.current = {
            lines,
            jump,
            from: { line, column: matches.starts[current] },
            shown: line,
          };
        else if (searchStart.current?.lines === lines)
          searchStart.current.shown = line;
      }
      // Another one without a `search` first is a step.
      if (!reveal) {
        found.current.movesStart = true;
        found.current.before = null;
      }
      setMarks({ lines, matches, current });
      if (reveal) wantedMatch.current = { matches, index: current };
    },
    clear() {
      found.current = null;
      searchStart.current = null;
      wantedMatch.current = null;
      setMarks(null);
    },
  };
  const find = useFindScope({
    scopeKey: JSON.stringify([repoPath, path, shownRev]),
    available: open,
    rowPad: "px-3",
    half: () => popupRef.current,
    landing: () => scrollerRef.current,
    source: textSource,
  });
  const { recount } = find;
  const counted = useRef(lines);
  useLayoutEffect(() => {
    if (counted.current === lines) return;
    counted.current = lines;
    recount();
  }, [lines, recount]);

  // A mark set in the text takes the reader there, as a jump does; one taken away doesn't. By hand,
  // so that the rows are spared a render whatever the compiler does here.
  const markLine = useCallback(
    (line: number) => {
      if (line !== markedLine) searchStart.current = null;
      onMarkLine(line);
    },
    [markedLine, onMarkLine],
  );

  // Every other key is the browser's: arrows, Page, Home and End scroll the focused box.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (fromOtherModal(e.target, e.currentTarget)) return;
    if (eventToBinding(e) === "mod+a") rows.current?.selectAll();
    else if (eventToBinding(e) === "shift+down")
      rows.current?.extendSelection(1);
    else if (eventToBinding(e) === "shift+up")
      rows.current?.extendSelection(-1);
    else if (
      eventToBinding(e) === "mod+shift+end" ||
      (isMac && eventToBinding(e) === "mod+shift+down")
    )
      rows.current?.extendToEdge("end");
    else if (
      eventToBinding(e) === "mod+shift+home" ||
      (isMac && eventToBinding(e) === "mod+shift+up")
    )
      rows.current?.extendToEdge("start");
    else return;
    e.preventDefault();
  };

  return (
    <div
      ref={find.paneRef}
      onKeyDown={find.onPaneKeyDown}
      className="flex min-h-0 flex-1 flex-col"
    >
      {find.bar}
      <div
        ref={attachScroller}
        // The keyboard scrolls, selects and copies from here.
        tabIndex={0}
        role="list"
        aria-label={`Text of ${name} @ ${label}`}
        onKeyDown={onKeyDown}
        className="relative min-h-0 flex-1 overflow-auto outline-none [overflow-anchor:none] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <div role="presentation" ref={find.rootRef}>
          <FileRows
            file={file}
            colors={colors}
            marks={marks}
            wantedMatch={wantedMatch}
            markedLine={markedLine}
            jump={jump}
            scroller={scroller}
            popupRef={popupRef}
            handleRef={rows}
            onMarkLine={markLine}
          />
        </div>
      </div>
    </div>
  );
}
