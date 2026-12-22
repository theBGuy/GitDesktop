import { useCallback, useLayoutEffect, useRef } from "react";
import { revealElement } from "@/features/find/find-dom";
import { useLatestRef } from "@/lib/use-latest-ref";

/** Each conflict view's root and query container: the `/conflict-view` variants
 *  read its width, and since an element never queries itself, the scroll
 *  element whose tokens they cancel is its child. */
export const CONFLICT_VIEW_CLASS =
  "@container/conflict-view flex min-h-0 flex-1 flex-col";

/** Holds the header and body: stacked, it scrolls the view as one and is the
 *  hidden spans' positioned ancestor (against the page, one would grow the
 *  document); the wide layout cancels both. Marked `data-conflict-scroll`, a
 *  focusing landing reveals through it. */
export const CONFLICT_SCROLL_CLASS =
  "relative flex min-h-0 flex-1 flex-col overflow-y-auto @min-[640px]/conflict-view:static @min-[640px]/conflict-view:overflow-visible";

/** At the pane's floor the buttons wrap within their group, right-aligned, so
 *  Finish stays in the header and never overflows it; `ml-auto` keeps the
 *  group at the right edge on a line of its own. */
export const CONFLICT_ACTIONS_CLASS =
  "ml-auto flex flex-wrap items-center justify-end gap-1.5";

/** The list sits above the editor in a narrow view and beside it from 640 px. */
export const CONFLICT_BODY_CLASS =
  "flex min-h-0 flex-1 flex-col @min-[640px]/conflict-view:flex-row";

/** Stacked, the list is a band capped at five rows and a sliver, floored at
 *  about one row, scrolling on its own; the wide layout cancels the cap and the
 *  floor. */
export const CONFLICT_LIST_CLASS =
  "max-h-40 min-h-7 overflow-y-auto border-b @min-[640px]/conflict-view:max-h-none @min-[640px]/conflict-view:min-h-0 @min-[640px]/conflict-view:w-64 @min-[640px]/conflict-view:shrink-0 @min-[640px]/conflict-view:border-r @min-[640px]/conflict-view:border-b-0";

/** The list while a state line shows: stacked, the list's copy is hidden so the
 *  line shows once, in the editor area; the wide layout keeps both columns. */
export const CONFLICT_LIST_STATE_CLASS =
  "hidden @min-[640px]/conflict-view:block";

/** Stacked, it keeps a 16 rem floor and never shrinks below its content; the
 *  list yields, then the view scrolls. Wide, it may be narrower and shorter
 *  than its content: it scrolls on its own and is the hidden spans' positioned
 *  ancestor. The hosted body brings its own minimum in both. */
export const CONFLICT_EDITOR_CLASS =
  "min-h-64 flex-1 @max-[640px]/conflict-view:basis-auto @max-[640px]/conflict-view:shrink-0 @min-[640px]/conflict-view:relative @min-[640px]/conflict-view:min-h-0 @min-[640px]/conflict-view:min-w-0 @min-[640px]/conflict-view:overflow-y-auto";

/** The scrolling body of an editor a conflict view hosts: it keeps 8 rem
 *  stacked and 7 rem wide on a zero-length basis, since a percentage basis
 *  would size the stacked, content-sized editor to its whole content;
 *  elsewhere nothing applies. */
export const CONFLICT_HOSTED_BODY_CLASS =
  "@max-[640px]/conflict-view:min-h-32 @max-[640px]/conflict-view:basis-0 @min-[640px]/conflict-view:min-h-28 @min-[640px]/conflict-view:basis-0";

/** A branch name in a heading or state line: it breaks anywhere, since a name
 *  with no break opportunity would overflow a narrow pane. */
export const CONFLICT_BRANCH_CLASS = "font-mono wrap-anywhere";

/** A branch name in the pull request header above a conflict view. That header
 *  sits outside the view's scroller, so an unbounded name would take the
 *  editor's height. */
export const TAKEOVER_BRANCH_CLASS =
  "line-clamp-2 min-w-0 font-mono wrap-anywhere";

/** Reveals `pane`, then `target`, through every scroller up to the nearest
 *  `[data-conflict-scroll]` ancestor; with no such ancestor, or where nothing
 *  on the way scrolls, nothing moves. */
export function revealInConflictView(
  pane: HTMLElement,
  target: HTMLElement,
): void {
  const view = pane.closest("[data-conflict-scroll]");
  if (!view) return;
  revealElement(pane, view, 0);
  revealElement(target, view, 0);
}

/** The list's option that holds keyboard focus, if any. */
function focusedRow(list: HTMLElement): Element | null {
  const active = document.activeElement;
  return active?.matches("[data-row]") && list.contains(active) ? active : null;
}

function reveal(list: HTMLElement | null, path: string | null) {
  if (!list) return;
  const row =
    focusedRow(list) ??
    (path === null
      ? null
      : list.querySelector(`[data-row="${CSS.escape(path)}"]`));
  if (row) revealElement(row, list, 0);
}

/** A callback ref for the conflicted-file listbox: when the selection moves or
 *  the list resizes, it reveals the focused option while the list holds focus,
 *  else the selected row, inside the list only; a scroll alone triggers nothing. */
export function useRevealSelectedRow(
  selectedPath: string | null,
): (node: HTMLElement | null) => (() => void) | undefined {
  const listRef = useRef<HTMLElement | null>(null);
  const latest = useLatestRef(selectedPath);
  useLayoutEffect(() => {
    reveal(listRef.current, selectedPath);
  }, [selectedPath]);
  return useCallback((node: HTMLElement | null) => {
    if (!node) return;
    listRef.current = node;
    const observer = new ResizeObserver(() => reveal(node, latest.current));
    observer.observe(node);
    return () => {
      observer.disconnect();
      listRef.current = null;
    };
  }, []);
}
