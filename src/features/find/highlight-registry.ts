/** Highlight names, one registry entry each; `src/App.css` styles them as
 *  `::highlight(<name>)` (pinned by `scripts/find-in-page.test.mjs`). */
export const FIND_HIGHLIGHT = "gd-find";
export const FIND_HIGHLIGHT_CURRENT = "gd-find-current";

/** What a source's own marks wear: the look of the two `::highlight()` rules,
 *  pinned to them by the same script. Exactly one of the two per mark. */
export const FIND_MARK_CLASS =
  "bg-accent text-accent-foreground underline decoration-1 decoration-primary";
export const FIND_MARK_CURRENT_CLASS =
  "bg-primary text-primary-foreground underline decoration-2";

export interface HighlightPainter {
  /** Sets the current match on top, and every match unless `all` is the array
   *  painted since the last clear; a painted array is never mutated in place. */
  paint(all: readonly Range[], current: Range | null): void;
  /** Deletes both entries. */
  clear(): void;
}

/** Whether this webview has the CSS Custom Highlight API. */
export function highlightsSupported(): boolean {
  return (
    typeof CSS !== "undefined" &&
    "highlights" in CSS &&
    typeof Highlight === "function"
  );
}

/** A painter over the document's one highlight registry, or null where the
 *  API is missing. The registry is per document, so only one find session may
 *  paint at a time; its caller owns that. */
export function createPainter(): HighlightPainter | null {
  if (!highlightsSupported()) return null;
  const registry = CSS.highlights;
  // A step passes the same array again; only a new one rebuilds every match.
  let painted: readonly Range[] | null = null;
  return {
    paint(all, current) {
      if (all !== painted) {
        // add() per range: spreading thousands of ranges into the constructor
        // can overflow the argument stack.
        const every = new Highlight();
        for (const range of all) every.add(range);
        every.priority = 0;
        registry.set(FIND_HIGHLIGHT, every);
        painted = all;
      }
      if (current) {
        const top = new Highlight(current);
        top.priority = 1;
        registry.set(FIND_HIGHLIGHT_CURRENT, top);
      } else {
        registry.delete(FIND_HIGHLIGHT_CURRENT);
      }
    },
    clear() {
      painted = null;
      registry.delete(FIND_HIGHLIGHT);
      registry.delete(FIND_HIGHLIGHT_CURRENT);
    },
  };
}
