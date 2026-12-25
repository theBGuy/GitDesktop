import {
  type FindOptions,
  findMatches,
  type MatchSpan,
  revealDelta,
  type TextPiece,
} from "./find-text";

/** Marks the drawn copy of a textarea's text (`SearchableTextarea`), since find
 *  never reads a textarea. The text sits in a `<pre>` below the marked element:
 *  the collector takes whitespace as exact only under one strictly inside a
 *  body. `src/App.css` styles its highlights by this name. */
export const FIND_MIRROR_ATTR = "data-find-mirror";

/** What find searches: the class `<Markdown>` puts on its body root, or a
 *  textarea's mirror. `src/test/find-in-page-markdown-root.test.tsx` renders
 *  the real component against it. */
export const FIND_PROSE_SELECTOR = `.markdown-body, [${FIND_MIRROR_ATTR}]`;

/** Tags that start a block of their own: a match never crosses one. The
 *  fallback where the webview can't say (no `checkVisibility`: jsdom). */
const BLOCK_TAGS: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "caption",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

const SVG_NS = "http://www.w3.org/2000/svg";

/** Elements whose text is not prose on screen, in any namespace. A Markdown body
 *  can carry `template` alone; the rest are the app's own (a form control's text
 *  is never prose). */
const UNRENDERED_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "template",
  "option",
  "textarea",
]);

/** SVG elements whose text is never drawn: title, desc, metadata, style, and
 *  the containers SVG only references (checkVisibility answers true there). */
const UNRENDERED_SVG_TAGS: ReadonlySet<string> = new Set([
  "title",
  "desc",
  "metadata",
  "style",
  "script",
  "defs",
  "symbol",
  "clipPath",
  "mask",
  "pattern",
  "marker",
  "linearGradient",
  "radialGradient",
]);

/** Inline replaced elements and form controls: drawn, they part the words
 *  around them (text never joins across one into a word or a match), though
 *  they start no block. */
const WORD_SEPARATOR_TAGS: ReadonlySet<string> = new Set([
  "img",
  "picture",
  "svg",
  "video",
  "audio",
  "canvas",
  "iframe",
  "object",
  "embed",
  "input",
  "button",
  "select",
  "textarea",
]);

export interface CollectedText {
  pieces: TextPiece[];
  /** The text node behind each piece, same index. */
  nodes: Text[];
}

/** A closed `<details>` renders only its first `<summary>` child. */
function hiddenByClosedDetails(node: Node, parent: Element | null): boolean {
  if (!parent || parent.localName !== "details" || parent.hasAttribute("open"))
    return false;
  for (const child of parent.children) {
    if (child.localName === "summary") return child !== node;
  }
  return true;
}

/** The element's inline style, or null without a `style` attribute: only the
 *  app's own elements carry one, and reading it never touches layout. */
function inlineStyle(el: Element): CSSStyleDeclaration | null {
  if (!el.hasAttribute("style")) return null;
  return (el as Partial<ElementCSSInlineStyle>).style ?? null;
}

/** Whether the element's inline style hides it (`hidden` / `collapse`), shows
 *  it (`visible` / `initial`), or leaves the inherited value (null). */
function inlineVisibility(el: Element): boolean | null {
  const value = inlineStyle(el)?.visibility;
  if (value === "hidden" || value === "collapse") return true;
  if (value === "visible" || value === "initial") return false;
  return null;
}

/** What the webview draws, read once per element per collect (never cached
 *  across collects). Null where `checkVisibility` is missing: the tag and
 *  inline-style rules decide instead. */
interface StyleReader {
  /** The browser draws the element's subtree: its own box answers, and a
   *  `display: contents` element takes its parent's contents' answer. */
  hasBox(el: Element): boolean;
  /** Text directly inside the element is drawn (computed `visibility`, and
   *  the contents of the nearest box-generating element are drawn). */
  drawsText(el: Element): boolean;
  /** The element starts a block of its own: any display that isn't inline-level. */
  isBlock(el: Element): boolean;
}

type CheckVisibility = (options?: { visibilityProperty?: boolean }) => boolean;

function flowsInline(display: string): boolean {
  return (
    display.startsWith("inline") ||
    display.startsWith("ruby") ||
    display === "contents"
  );
}

/** Displays size containment, and so `content-visibility`, never applies to
 *  (CSS Containment 2): no box, non-atomic inline, table and its internal
 *  boxes, ruby's boxes. Every other box hides its contents under `hidden`. */
const UNCONTAINED =
  /^(contents|inline|ruby(-.+)?|inline-table|table(-(row|row-group|header-group|footer-group|cell|column|column-group))?)$/;

/** `checkVisibility()` runs with its defaults, so `content-visibility: auto`
 *  content off screen still counts: a reveal scrolls it into view. Computed
 *  `display` is read once per element per collect. */
function styleReader(doc: Document): StyleReader | null {
  const view = doc.defaultView;
  if (!view) return null;
  const proto = view.Element.prototype as { checkVisibility?: unknown };
  if (typeof proto.checkVisibility !== "function") return null;
  const styles = new Map<Element, CSSStyleDeclaration>();
  const displays = new Map<Element, string>();
  const boxes = new Map<Element, boolean>();
  const drawn = new Map<Element, boolean>();
  const style = (el: Element) => {
    let s = styles.get(el);
    if (!s) {
      s = view.getComputedStyle(el);
      styles.set(el, s);
    }
    return s;
  };
  const display = (el: Element) => {
    let d = displays.get(el);
    if (d === undefined) {
      d = style(el).display;
      displays.set(el, d);
    }
    return d;
  };
  // A contents element generates no box: the parent's contents decide.
  const hasBox = (el: Element): boolean => {
    let box = boxes.get(el);
    if (box === undefined) {
      box = (
        el as unknown as { checkVisibility: CheckVisibility }
      ).checkVisibility();
      if (!box && display(el) === "contents")
        box = el.parentElement ? contentsDrawn(el.parentElement) : true;
      boxes.set(el, box);
    }
    return box;
  };
  const contentsDrawn = (el: Element): boolean => {
    let d = drawn.get(el);
    if (d === undefined) {
      const shown = display(el);
      if (shown === "contents")
        d = el.parentElement ? contentsDrawn(el.parentElement) : true;
      else
        d =
          hasBox(el) &&
          (UNCONTAINED.test(shown) ||
            style(el).getPropertyValue("content-visibility") !== "hidden");
      drawn.set(el, d);
    }
    return d;
  };
  return {
    hasBox,
    drawsText(el) {
      return style(el).visibility === "visible" && contentsDrawn(el);
    },
    isBlock(el) {
      return el.localName === "br" || !flowsInline(display(el));
    },
  };
}

function unrendered(el: Element, reader: StyleReader | null): boolean {
  if (
    UNRENDERED_TAGS.has(el.localName) ||
    (el.namespaceURI === SVG_NS && UNRENDERED_SVG_TAGS.has(el.localName)) ||
    hiddenByClosedDetails(el, el.parentElement)
  )
    return true;
  if (reader) return !reader.hasBox(el);
  return el.hasAttribute("hidden") || inlineStyle(el)?.display === "none";
}

function isBlock(el: Element, reader: StyleReader | null): boolean {
  return reader
    ? reader.isBlock(el)
    : el.localName === "br" || BLOCK_TAGS.has(el.localName);
}

/** Whether the elements from `body` up to `root`, both included, leave the
 *  body unrendered by the walker's own rules, and (tag rules only) whether the
 *  nearest inline `visibility` among them hides it. */
function aboveBody(
  body: Element,
  root: Element,
  reader: StyleReader | null,
): { unrendered: boolean; invisible: boolean } {
  let invisible: boolean | null = null;
  for (let el: Element | null = body; el; el = el.parentElement) {
    if (unrendered(el, reader)) return { unrendered: true, invisible: false };
    if (invisible === null && !reader) invisible = inlineVisibility(el);
    if (el === root) break;
  }
  return { unrendered: false, invisible: invisible ?? false };
}

/** Marks a subtree inside a search root whose prose is never searched: a new
 *  comment's box drawn among a pane's rows, as a conversation's own composer
 *  sits outside its root. */
export const FIND_SKIP_ATTR = "data-find-skip";

/** Every prose body inside `root` (or `root` itself), outermost only, so a
 *  nested body's text is collected once, and none under FIND_SKIP_ATTR. */
function proseBodies(root: Element): Element[] {
  if (root.matches(FIND_PROSE_SELECTOR)) return [root];
  return Array.from(root.querySelectorAll(FIND_PROSE_SELECTOR)).filter((el) => {
    const outer = el.parentElement?.closest(FIND_PROSE_SELECTOR);
    if (outer && root.contains(outer)) return false;
    const skip = el.closest(`[${FIND_SKIP_ATTR}]`);
    return !skip || !root.contains(skip);
  });
}

/** The bodies the collector walks: each outermost body whose own ancestry up
 *  to `root` renders, with that ancestry's inline visibility (tag rules). */
function* acceptedBodies(
  root: Element,
  reader: StyleReader | null,
): Generator<{ body: Element; invisible: boolean }> {
  for (const body of proseBodies(root)) {
    const above = aboveBody(body, root, reader);
    if (!above.unrendered) yield { body, invisible: above.invisible };
  }
}

/** Whether the collector would take at least one non-whitespace text node
 *  under `root` right now: the one test of "this pane has prose find can
 *  search". Stops at the first. */
export function hasSearchableProse(root: Element): boolean {
  return collect(root, true).pieces.length > 0;
}

/** Whether a word-separating element is drawn, its ancestors being so. */
function separatesWords(el: Element, reader: StyleReader | null): boolean {
  if (
    !WORD_SEPARATOR_TAGS.has(el.localName) ||
    hiddenByClosedDetails(el, el.parentElement)
  )
    return false;
  if (reader) return reader.hasBox(el);
  return !el.hasAttribute("hidden") && inlineStyle(el)?.display !== "none";
}

/** The text a user sees in the prose under `root`, one piece per text node in
 *  document order, judged on the body's ancestors up to `root` as below it.
 *  Never searched: script / style / template / option / textarea, SVG title /
 *  desc / metadata and reference-only containers (defs, symbol, gradients…),
 *  and a closed `<details>` outside its summary. Where the
 *  webview has `checkVisibility`, it decides what is drawn and computed
 *  `display` decides blocks. Elsewhere a `hidden` subtree, an inline
 *  `display: none` and an inline `visibility: hidden` / `collapse` that no
 *  nearer inline `visible` undoes are skipped, and a tag list decides blocks.
 *  Find never opens what hides text (closed `<details>`, `hidden="until-found"`).
 *  A `<br>` and every block entered or left start a new block, an empty one
 *  included; a drawn replaced element or form control (WORD_SEPARATOR_TAGS)
 *  breaks the text the same way on entry and exit. Undrawn text that is not
 *  blank is skipped and breaks the text too; undrawn blank text is read as
 *  whitespace. */
export function collectText(root: Element): CollectedText {
  return collect(root, false);
}

function collect(root: Element, firstProse: boolean): CollectedText {
  const pieces: TextPiece[] = [];
  const nodes: Text[] = [];
  const doc = root.ownerDocument;
  const reader = styleReader(doc);
  for (const { body, invisible: aboveInvisible } of acceptedBodies(
    root,
    reader,
  )) {
    let prevBlock: Element | null = null;
    let prevPre = false;
    let prevSeparator: Element | null = null;
    let lineBreak = false;
    const walker = doc.createTreeWalker(
      body,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (node.nodeType === Node.TEXT_NODE)
            return hiddenByClosedDetails(node, node.parentElement)
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_ACCEPT;
          const el = node as Element;
          // Read in tree order, rejected or not (a textarea's text never is).
          if (separatesWords(el, reader)) lineBreak = true;
          if (unrendered(el, reader)) return NodeFilter.FILTER_REJECT;
          // Accepted elements are boundaries; their children are still walked.
          return isBlock(el, reader)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP;
        },
      },
    );
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType !== Node.TEXT_NODE) {
        lineBreak = true;
        continue;
      }
      const text = node as Text;
      if (text.data.length === 0) continue;
      let block: Element = body;
      let blockFound = false;
      let pre = false;
      let separator: Element | null = null;
      let invisible: boolean | null = null;
      for (
        let el = text.parentElement;
        el && el !== body;
        el = el.parentElement
      ) {
        if (!blockFound && isBlock(el, reader)) {
          block = el;
          blockFound = true;
        }
        if (separator === null && WORD_SEPARATOR_TAGS.has(el.localName))
          separator = el;
        if (el.localName === "pre") pre = true;
        if (invisible === null && !reader) invisible = inlineVisibility(el);
      }
      // Undrawn non-blank text parts the words around it; an undrawn blank run
      // is read as the whitespace it is.
      if (
        /\S/.test(text.data) &&
        (reader
          ? !reader.drawsText(text.parentElement ?? body)
          : (invisible ?? aboveInvisible))
      ) {
        lineBreak = true;
        continue;
      }
      if (firstProse && !/\S/.test(text.data)) continue;
      pieces.push({
        text: text.data,
        pre,
        breakBefore:
          block !== prevBlock ||
          pre !== prevPre ||
          separator !== prevSeparator ||
          lineBreak,
      });
      nodes.push(text);
      if (firstProse) return { pieces, nodes };
      prevBlock = block;
      prevPre = pre;
      prevSeparator = separator;
      lineBreak = false;
    }
  }
  return { pieces, nodes };
}

/** One `Range` per span over the collected text nodes. */
export function buildRanges(
  nodes: readonly Text[],
  spans: readonly MatchSpan[],
): Range[] {
  return spans.map((span) => {
    const startNode = nodes[span.start.piece];
    const range = startNode.ownerDocument.createRange();
    range.setStart(startNode, span.start.offset);
    range.setEnd(nodes[span.end.piece], span.end.offset);
    return range;
  });
}

/** Collect, match and build in one pass: the ranges of every match of `query`
 *  in the prose under `root`, in document order. */
export function searchProse(
  root: Element,
  query: string,
  options: FindOptions,
): Range[] {
  const { pieces, nodes } = collectText(root);
  return buildRanges(nodes, findMatches(pieces, query, options));
}

const SCROLLS = /^(auto|scroll|overlay)$/;

/** Every vertical scroll host above `pane`, nearest first. */
export function scrollHostsOf(pane: HTMLElement): HTMLElement[] {
  const view = pane.ownerDocument.defaultView;
  const hosts: HTMLElement[] = [];
  if (!view) return hosts;
  for (let el = pane.parentElement; el; el = el.parentElement)
    if (SCROLLS.test(view.getComputedStyle(el).overflowY)) hosts.push(el);
  return hosts;
}

/** The outermost vertical scroll host bounds a reveal, so a pane nested in
 *  several scrolling columns is brought into view through all of them. */
export function outermostScrollHostOrPane(pane: HTMLElement): HTMLElement {
  const hosts = scrollHostsOf(pane);
  return hosts[hosts.length - 1] ?? pane;
}

export function revealElement(element: Element, stop: Element, margin = 24) {
  revealWithin(element, element.parentElement, stop, margin);
}

/** Shows `element` through each scroll host above it up to `stop`, never
 *  scrolling the element itself: whole with the least move where it fits a
 *  host, else with its `edge` lined up on that host's matching edge. */
export function revealElementEdge(
  element: Element,
  stop: Element,
  edge: "start" | "end",
) {
  revealWithin(element, element.parentElement, stop, 0, edge);
}

/** Overflow values that clip a box's contents on that axis. */
const CLIPS = /^(hidden|clip|auto|scroll|overlay)$/;

/** Whether some of the element's box is on screen: at least a pixel of it on
 *  each axis inside every ancestor's visible box that clips that axis, and
 *  inside the viewport. A whole pixel, since client sizes are rounded while
 *  rectangles are fractional, so a thinner sliver can't be told from none. On
 *  an axis where the box has no extent, touching is enough: a zero-size box
 *  with no layout (all rectangles zero) answers true. */
export function inView(element: Element): boolean {
  const shown = shownPart(element);
  if (!shown) return true;
  const { box, top, bottom, left, right } = shown;
  return (
    (box.height > 0 ? bottom - top >= 1 : top <= bottom) &&
    (box.width > 0 ? right - left >= 1 : left <= right)
  );
}

/** Whether all of the target's box is on screen, through the same clips as
 *  {@link inView}, allowing a pixel per edge for rounding. A box with no
 *  layout (all rectangles zero) answers true. */
export function wholeInView(target: Element | Range): boolean {
  const shown = shownPart(target);
  if (!shown) return true;
  const { box, top, bottom, left, right } = shown;
  return (
    top - box.top <= 1 &&
    box.bottom - bottom <= 1 &&
    left - box.left <= 1 &&
    box.right - right <= 1
  );
}

/** The target's box cut by {@link clippedFrom} the element around it; inverted
 *  edges mean nothing shows. Null without a window. */
function shownPart(target: Element | Range) {
  const start =
    target instanceof Range ? elementAround(target) : target.parentElement;
  const doc = target instanceof Range ? target.startContainer : target;
  const view = doc.ownerDocument?.defaultView;
  if (!view) return null;
  const box = target.getBoundingClientRect();
  return { box, ...clippedFrom(start, box, view) };
}

/** The innermost element holding all of the range. */
function elementAround(range: Range): Element | null {
  const node = range.commonAncestorContainer;
  return node instanceof Element ? node : node.parentElement;
}

interface Edges {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const UNBOUNDED: Edges = {
  top: Number.NEGATIVE_INFINITY,
  bottom: Number.POSITIVE_INFINITY,
  left: Number.NEGATIVE_INFINITY,
  right: Number.POSITIVE_INFINITY,
};

/** `edges` cut by the visible box of `start` and every element above it, on
 *  each axis that element clips, then by the viewport. */
function clippedFrom(start: Element | null, edges: Edges, view: Window): Edges {
  let { top, bottom, left, right } = edges;
  const root = view.document.documentElement;
  for (let el = start; el && el !== root; el = el.parentElement) {
    const style = view.getComputedStyle(el);
    const clipY = CLIPS.test(style.overflowY);
    const clipX = CLIPS.test(style.overflowX);
    if (!clipY && !clipX) continue;
    const host = el.getBoundingClientRect();
    if (clipY) {
      const hostTop = host.top + el.clientTop;
      top = Math.max(top, hostTop);
      bottom = Math.min(bottom, hostTop + el.clientHeight);
    }
    if (clipX) {
      const hostLeft = host.left + el.clientLeft;
      left = Math.max(left, hostLeft);
      right = Math.min(right, hostLeft + el.clientWidth);
    }
  }
  return {
    top: Math.max(top, 0),
    bottom: Math.min(bottom, view.innerHeight),
    left: Math.max(left, 0),
    right: Math.min(right, view.innerWidth),
  };
}

/** Scrolls instantly from the innermost scroller through `stop` (pane or host)
 *  inclusive, never above it, just enough to show `range` with `margin` px.
 *  A no-op without layout APIs (jsdom lacks `Range.getBoundingClientRect`). */
export function revealRange(range: Range, stop: Element, margin = 24) {
  if (typeof range.getBoundingClientRect !== "function") return;
  revealWithin(range, elementAround(range), stop, margin);
}

/** Shows `beside`, then `range` in what each scroller's ancestors still show
 *  of it, so an inner scroller brings the range to `beside` before an outer one
 *  moves. Unless both end wholly in view, every scroller goes back. */
export function revealRangeBeside(
  range: Range,
  beside: Element,
  stop: Element,
) {
  if (typeof range.getBoundingClientRect !== "function") return;
  const start = elementAround(range);
  const before = [
    ...scrollOffsets(beside.parentElement, stop),
    ...scrollOffsets(start, stop),
  ];
  revealElement(beside, stop, 0);
  revealWithin(range, start, stop, 0, "shown");
  if (wholeInView(beside) && wholeInView(range)) return;
  for (const { el, top, left } of before) {
    if (el.scrollTop !== top) el.scrollTop = top;
    if (el.scrollLeft !== left) el.scrollLeft = left;
  }
}

/** The textarea drawn over a mirror: always its next sibling. */
export function textareaOf(
  mirror: Element | null | undefined,
): HTMLTextAreaElement | null {
  const next = mirror?.nextElementSibling;
  return next instanceof HTMLTextAreaElement ? next : null;
}

/** Scrolls a mirrored textarea to where a reveal left its mirror. Called in the
 *  reveal's own task: whatever runs next sets the mirror from the textarea. */
export function scrollTextareaToMatch(match: Range) {
  const mirror = elementAround(match)?.closest(`[${FIND_MIRROR_ATTR}]`);
  const area = textareaOf(mirror);
  if (mirror && area) area.scrollTop = mirror.scrollTop;
}

/** Where every element from `start` up to `stop`, both included, is scrolled. */
function scrollOffsets(start: Element | null, stop: Element) {
  const offsets: { el: Element; top: number; left: number }[] = [];
  for (let el = start; el; el = el.parentElement) {
    offsets.push({ el, top: el.scrollTop, left: el.scrollLeft });
    if (el === stop) break;
  }
  return offsets;
}

/** `fit` "start" / "end" picks the edge a target taller than a host lines up
 *  on; "shown" fits the target to what the host's ancestors show of the host,
 *  not to the host's whole box. */
function revealWithin(
  target: Range | Element,
  start: Element | null,
  stop: Element,
  margin: number,
  fit?: "start" | "end" | "shown",
) {
  const view = stop.ownerDocument.defaultView;
  if (!view || !start || !stop.contains(start)) return;
  for (let el: Element | null = start; el; el = el.parentElement) {
    if (el instanceof view.HTMLElement) {
      const style = view.getComputedStyle(el);
      const box = el.getBoundingClientRect();
      const scrollsY =
        el.scrollHeight > el.clientHeight && SCROLLS.test(style.overflowY);
      const scrollsX =
        el.scrollWidth > el.clientWidth && SCROLLS.test(style.overflowX);
      const shown =
        fit === "shown" && (scrollsY || scrollsX)
          ? clippedFrom(el, UNBOUNDED, view)
          : undefined;
      if (scrollsY) {
        const rect = target.getBoundingClientRect();
        const top = shown?.top ?? box.top + el.clientTop;
        const bottom = shown
          ? Math.max(top, shown.bottom)
          : top + el.clientHeight;
        // revealDelta already lines a taller target's start up at margin 0.
        el.scrollTop +=
          fit === "end" && rect.bottom - rect.top > el.clientHeight
            ? rect.bottom - bottom
            : revealDelta(rect.top, rect.bottom, top, bottom, margin);
      }
      if (scrollsX) {
        const rect = target.getBoundingClientRect();
        const left = shown?.left ?? box.left + el.clientLeft;
        const right = shown
          ? Math.max(left, shown.right)
          : left + el.clientWidth;
        el.scrollLeft += revealDelta(
          rect.left,
          rect.right,
          left,
          right,
          margin,
        );
      }
    }
    if (el === stop) return;
  }
}
