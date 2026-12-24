import { XIcon } from "@phosphor-icons/react";
import {
  type KeyboardEvent,
  type Ref,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { Button } from "@/components/ui/button";
import { hasChordModifier, isImeKeydown } from "@/lib/hotkeys/binding";
import {
  clearPick,
  type DrawnRow,
  drawnRows,
  indexOfPoint,
  type LineKind,
  movePick,
  type Pick,
  type PickedPoint,
  type PickMove,
  paintPick,
  rangeOfPick,
  shownDiffBox,
  startOfPick,
} from "./lines";

const MOVES: Partial<Record<string, PickMove>> = {
  ArrowDown: { by: 1 },
  ArrowUp: { by: -1 },
  PageDown: { by: 10 },
  PageUp: { by: -10 },
  Home: { to: "first" },
  End: { to: "last" },
  ArrowLeft: { side: "old" },
  ArrowRight: { side: "new" },
};

const KIND_WORD: Record<LineKind, string> = {
  added: ", added",
  removed: ", removed",
  context: "",
};

const inView = ({ row }: DrawnRow) => {
  const { top, bottom } = row.getBoundingClientRect();
  const pane = row.closest("[data-changes-pane]")?.getBoundingClientRect();
  return pane === undefined || (top >= pane.top && bottom <= pane.bottom);
};

const isDrawn = (rows: readonly DrawnRow[], { at, anchor }: Pick) =>
  [at.line, anchor ?? at.line].every(
    (line) => indexOfPoint(rows, { side: at.side, line }) !== -1,
  );

function pickWords(rows: readonly DrawnRow[], pick: Pick) {
  const { from, to } = rangeOfPick(pick);
  const drawn = rows
    .map((row) => row[pick.at.side])
    .find((side) => side?.line === pick.at.line);
  const kind = drawn?.kind ?? "context";
  let where = from === to ? `line ${from}` : `lines ${from} to ${to}`;
  // The same numbers name other lines on the new side.
  if (pick.at.side === "old" && (from !== to || kind !== "removed"))
    where = `old ${where}`;
  const end = isDrawn(rows, pick) ? KIND_WORD[kind] : ", not shown now";
  return {
    where: `${where[0].toUpperCase()}${where.slice(1)}${end}`,
    text: drawn?.text.trim() ?? "",
  };
}

export interface LinePickerHandle {
  /** Puts focus back on it, at the line it was left on. */
  focus: () => void;
}

/**
 * Picks lines of the diff on screen by keyboard: one stop under the diff, whose arrows
 * walk the rows that are drawn. The library's own "+" shows only under a pointer.
 */
export function LinePicker({
  ref,
  root,
  onPick,
  onLeave,
}: {
  ref: Ref<LinePickerHandle>;
  /** Holds the diff. */
  root: () => HTMLElement | null;
  onPick: (side: PickedPoint["side"], from: number, to: number) => void;
  onLeave: () => void;
}) {
  const [pick, setPick] = useState<Pick | null>(null);
  const [words, setWords] = useState({ where: "", text: "" });
  const stop = useRef<HTMLDivElement>(null);
  const box = () => shownDiffBox(root());
  useImperativeHandle(ref, () => ({ focus: () => landFocus(stop.current) }));

  const show = (rows: readonly DrawnRow[], next: Pick) => {
    setPick(next);
    setWords(pickWords(rows, next));
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, as the picker opens
  useLayoutEffect(() => {
    const rows = drawnRows(box());
    const at = startOfPick(rows, inView);
    if (at) show(rows, { at });
    landFocus(stop.current);
  }, []);

  // The rows are rebuilt under the picker when the text or the layout changes: the words
  // follow, or it would say one line and quote another.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `root` is read when it runs
  useEffect(() => {
    const host = root();
    if (!pick || !host) return;
    const paint = () => {
      paintPick(box(), pick);
      const rows = drawnRows(box());
      if (rows.length === 0) return;
      const next = pickWords(rows, pick);
      setWords((now) =>
        now.where === next.where && now.text === next.text ? now : next,
      );
    };
    paint();
    const observer = new MutationObserver(paint);
    observer.observe(host, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      clearPick(host);
    };
  }, [pick]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (hasChordModifier(e) || isImeKeydown(e)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onLeave();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (!pick || e.repeat || !isDrawn(drawnRows(box()), pick)) return;
      const { from, to } = rangeOfPick(pick);
      onPick(pick.at.side, from, to);
      return;
    }
    const move = MOVES[e.key];
    if (!move) return;
    e.preventDefault();
    const rows = drawnRows(box());
    const next = pick && movePick(rows, pick, move, e.shiftKey);
    if (next) {
      show(rows, next);
      rows
        .find((row) => row[next.at.side]?.line === next.at.line)
        ?.row.scrollIntoView({ block: "nearest" });
      return;
    }
    // Its line left with a newer text.
    const here = pick && indexOfPoint(rows, pick.at) !== -1;
    const at = here ? null : startOfPick(rows, inView);
    if (at) show(rows, { at });
  };
  return (
    <div className="flex shrink-0 items-center gap-2 border-t bg-muted/40 py-0.5 pr-1 text-[11px]">
      <div
        ref={stop}
        role="spinbutton"
        tabIndex={0}
        aria-label="Line to comment on"
        aria-valuenow={pick?.at.line ?? 0}
        aria-valuetext={
          words.text ? `${words.where}: ${words.text}` : words.where
        }
        aria-describedby="agent-line-picker-keys"
        onKeyDown={onKeyDown}
        className="flex min-w-0 flex-1 items-center gap-2 py-1 pl-3 outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="shrink-0 font-medium">{words.where}</span>
        <span className="min-w-0 truncate font-mono text-muted-foreground">
          {words.text}
        </span>
        <span
          id="agent-line-picker-keys"
          className="ml-auto shrink-0 text-muted-foreground @max-[32rem]/panel:sr-only"
        >
          Arrows move, Shift selects more, Enter comments
        </span>
      </div>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label="Stop picking a line"
        title="Stop picking a line"
        onClick={onLeave}
      >
        <XIcon />
      </Button>
    </div>
  );
}
