// Reads the lines a diff has DRAWN, from the markup `diff-rows.ts` finds rows by: an
// expanded gap, a capped diff and either layout are then right by construction, and rows
// held for an open editor give the text the user saw, not the newer one behind it.
import { EXCERPT_LINES, type Side } from "./comments";

export type LineKind = "added" | "removed" | "context";

interface DrawnSide {
  line: number;
  kind: LineKind;
  text: string;
  /** What to mark: the whole row in unified, the side's two cells in split. */
  cells: Element[];
}

export interface DrawnRow {
  row: HTMLTableRowElement;
  old?: DrawnSide;
  new?: DrawnSide;
}

/** Marks the box around one file's diff; the visible slot's is outside `inert`. */
export const DIFF_BOX_ATTR = "data-panel-diff";

export function shownDiffBox(root: ParentNode | null): HTMLElement | null {
  const boxes = root?.querySelectorAll<HTMLElement>(`[${DIFF_BOX_ATTR}]`) ?? [];
  return [...boxes].find((box) => !box.closest("[inert]")) ?? null;
}

// A highlighted line has the second class.
const TEXT = ".diff-line-content-raw, .diff-line-syntax-raw";

function lineText(content: Element | null | undefined): string {
  const text = content?.querySelector(TEXT)?.textContent ?? "";
  return text.replace(/[\r\n]+$/, "");
}

function kindOf(content: Element | null | undefined): LineKind {
  const mark = content
    ?.querySelector("[data-operator]")
    ?.getAttribute("data-operator");
  if (mark === "+") return "added";
  return mark === "-" ? "removed" : "context";
}

const numberIn = (el: Element | null, attr: string) => {
  const value = Number(el?.getAttribute(attr));
  return Number.isInteger(value) && value > 0 ? value : null;
};

function readRow(row: HTMLTableRowElement): DrawnRow | null {
  const split = row.querySelectorAll("td[data-side] [data-line-num]");
  if (split.length > 0) {
    const drawn: DrawnRow = { row };
    for (const number of split) {
      const cell = number.closest("td");
      const line = numberIn(number, "data-line-num");
      if (!cell || line === null) continue;
      const content = cell.nextElementSibling;
      const side: Side =
        cell.getAttribute("data-side") === "old" ? "old" : "new";
      drawn[side] = {
        line,
        kind: kindOf(content),
        text: lineText(content),
        cells: content ? [cell, content] : [cell],
      };
    }
    return drawn;
  }
  const oldLine = numberIn(
    row.querySelector("[data-line-old-num]"),
    "data-line-old-num",
  );
  const newLine = numberIn(
    row.querySelector("[data-line-new-num]"),
    "data-line-new-num",
  );
  if (oldLine === null && newLine === null) return null;
  const shared = { kind: kindOf(row), text: lineText(row), cells: [row] };
  return {
    row,
    old: oldLine === null ? undefined : { line: oldLine, ...shared },
    new: newLine === null ? undefined : { line: newLine, ...shared },
  };
}

export function drawnRows(box: ParentNode | null): DrawnRow[] {
  const rows = box?.querySelectorAll<HTMLTableRowElement>("tr") ?? [];
  return [...rows].flatMap((row) => readRow(row) ?? []);
}

/** A removed line is only on the old side; everything else is picked on the new one. */
export const defaultSide = (row: DrawnRow): Side => (row.new ? "new" : "old");

/** What a comment on these lines quotes. */
export function excerptOf(
  rows: readonly DrawnRow[],
  side: Side,
  from: number,
  to: number,
): string {
  return rows
    .flatMap((row) => row[side] ?? [])
    .filter(({ line }) => line >= from && line <= to)
    .slice(0, EXCERPT_LINES)
    .map(({ text }) => text)
    .join("\n");
}

// ---------------------------------------------------------------- the picker's walk

/** Side and line, not a node: the rows are rebuilt while the picker is open. */
export interface PickedPoint {
  side: Side;
  line: number;
}

export interface Pick {
  at: PickedPoint;
  /** Where a Shift range started, on the same side. */
  anchor?: number;
}

export const indexOfPoint = (rows: readonly DrawnRow[], at: PickedPoint) =>
  rows.findIndex((row) => row[at.side]?.line === at.line);

/** The first changed line in view, else the first changed one, else the first. */
export function startOfPick(
  rows: readonly DrawnRow[],
  inView: (row: DrawnRow) => boolean,
): PickedPoint | null {
  const changed = rows.filter(
    (row) => row.old?.kind === "removed" || row.new?.kind === "added",
  );
  const row = changed.find(inView) ?? changed[0] ?? rows[0];
  if (!row) return null;
  // A split row of a changed pair starts on what the line is now.
  const side = defaultSide(row);
  const drawn = row[side];
  return drawn ? { side, line: drawn.line } : null;
}

export type PickMove =
  { by: number } | { to: "first" | "last" } | { side: Side };

/** One key press. Null when it goes nowhere. */
export function movePick(
  rows: readonly DrawnRow[],
  pick: Pick,
  move: PickMove,
  extend: boolean,
): Pick | null {
  const from = indexOfPoint(rows, pick.at);
  if (from === -1) return null;
  if ("side" in move) {
    const { [pick.at.side]: here, [move.side]: there } = rows[from];
    // A unified row is one line, so only a split row has another side to go to.
    return there && here?.cells !== there.cells
      ? { at: { side: move.side, line: there.line } }
      : null;
  }
  const { side } = pick.at;
  // A range stays on its side, so rows without it are stepped over.
  const stops = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => !extend || row[side]);
  const at = stops.findIndex(({ index }) => index === from);
  const last = stops.length - 1;
  let to = at;
  if ("to" in move) to = move.to === "first" ? 0 : last;
  else to = Math.min(last, Math.max(0, at + move.by));
  const { row } = stops[to];
  if (extend) {
    const line = row[side]?.line;
    if (line === undefined || line === pick.at.line) return null;
    return { at: { side, line }, anchor: pick.anchor ?? pick.at.line };
  }
  if (to === at && pick.anchor === undefined) return null;
  const next = defaultSide(row);
  const line = row[next]?.line;
  return line === undefined ? null : { at: { side: next, line } };
}

export function rangeOfPick({ at, anchor = at.line }: Pick) {
  return {
    from: Math.min(at.line, anchor),
    to: Math.max(at.line, anchor),
  };
}

const PAINT = "gd-line-selected";
/** That one tints by shadow, which forced colors drop. */
const PAINT_CLASSES = [
  PAINT,
  "forced-colors:outline-2",
  "forced-colors:-outline-offset-2",
];

export function clearPick(box: ParentNode | null) {
  for (const el of box?.querySelectorAll(`.${PAINT}`) ?? [])
    el.classList.remove(...PAINT_CLASSES);
}

export function paintPick(box: ParentNode | null, pick: Pick) {
  const { from, to } = rangeOfPick(pick);
  const wanted = new Set(
    drawnRows(box).flatMap((row) => {
      const drawn = row[pick.at.side];
      return drawn && drawn.line >= from && drawn.line <= to ? drawn.cells : [];
    }),
  );
  for (const el of box?.querySelectorAll(`.${PAINT}`) ?? [])
    if (!wanted.has(el)) el.classList.remove(...PAINT_CLASSES);
  for (const el of wanted) el.classList.add(...PAINT_CLASSES);
}
