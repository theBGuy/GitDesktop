import {
  type FindOptions,
  findMatches,
  type MatchSpan,
  revealDelta,
  type TextPiece,
} from "./find-text";

/** The class `<Markdown>` puts on its body root: find searches only prose
 *  under it. `scripts/find-in-page.test.mjs` pins it against markdown.tsx. */
export const FIND_PROSE_SELECTOR = ".markdown-body";

/** Tags that start a block of their own: a match never crosses one. Read by
 *  `localName`, not computed style, so the rule holds the same under jsdom. */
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

/** Elements whose text is not prose on screen, in any namespace. A sanitized
 *  body can carry each of them: DOMPurify's default allowlist keeps style,
 *  template, option and textarea (a form control's text, never prose). */
const UNRENDERED_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "template",
  "option",
  "textarea",
]);

/** SVG elements whose text is never drawn (DOMPurify keeps title, desc,
 *  metadata and style inside an inline `<svg>`). */
const UNRENDERED_SVG_TAGS: ReadonlySet<string> = new Set([
  "title",
  "desc",
  "metadata",
  "style",
  "script",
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

function unrendered(el: Element): boolean {
  return (
    UNRENDERED_TAGS.has(el.localName) ||
    (el.namespaceURI === SVG_NS && UNRENDERED_SVG_TAGS.has(el.localName)) ||
    el.hasAttribute("hidden") ||
    hiddenByClosedDetails(el, el.parentElement)
  );
}

/** Every prose body inside `root` (or `root` itself), outermost only, so a
 *  nested body's text is collected once. */
function proseBodies(root: Element): Element[] {
  if (root.matches(FIND_PROSE_SELECTOR)) return [root];
  return Array.from(root.querySelectorAll(FIND_PROSE_SELECTOR)).filter((el) => {
    const outer = el.parentElement?.closest(FIND_PROSE_SELECTOR);
    return !outer || !root.contains(outer);
  });
}

/** The text a user sees in the prose under `root`, one piece per text node in
 *  document order. Skips what is not rendered (a closed `<details>` outside its
 *  summary, a `hidden` subtree, script / style / template) and never expands
 *  or otherwise touches the DOM. A `<br>` starts a new block. */
export function collectText(root: Element): CollectedText {
  const pieces: TextPiece[] = [];
  const nodes: Text[] = [];
  const doc = root.ownerDocument;
  for (const body of proseBodies(root)) {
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
          if (unrendered(el)) return NodeFilter.FILTER_REJECT;
          return el.localName === "br"
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP;
        },
      },
    );
    let prevBlock: Element | null = null;
    let prevPre = false;
    let lineBreak = false;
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
      for (
        let el = text.parentElement;
        el && el !== body;
        el = el.parentElement
      ) {
        if (!blockFound && BLOCK_TAGS.has(el.localName)) {
          block = el;
          blockFound = true;
        }
        if (el.localName === "pre") pre = true;
      }
      pieces.push({
        text: text.data,
        pre,
        breakBefore: block !== prevBlock || pre !== prevPre || lineBreak,
      });
      nodes.push(text);
      prevBlock = block;
      prevPre = pre;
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

/** Scrolls every scrollable ancestor of `range`, from the innermost out to
 *  `paneRoot` inclusive, just enough to show it with `margin` px of room,
 *  instantly; never anything above `paneRoot`. A no-op where the layout APIs
 *  are missing (jsdom has no `Range.getBoundingClientRect`). */
export function revealRange(range: Range, paneRoot: Element, margin = 24) {
  if (typeof range.getBoundingClientRect !== "function") return;
  const view = paneRoot.ownerDocument.defaultView;
  if (!view) return;
  let el: Element | null =
    range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  if (!el || !paneRoot.contains(el)) return;
  for (; el; el = el.parentElement) {
    if (el instanceof view.HTMLElement) {
      const style = view.getComputedStyle(el);
      const box = el.getBoundingClientRect();
      if (el.scrollHeight > el.clientHeight && SCROLLS.test(style.overflowY)) {
        const rect = range.getBoundingClientRect();
        const top = box.top + el.clientTop;
        el.scrollTop += revealDelta(
          rect.top,
          rect.bottom,
          top,
          top + el.clientHeight,
          margin,
        );
      }
      if (el.scrollWidth > el.clientWidth && SCROLLS.test(style.overflowX)) {
        const rect = range.getBoundingClientRect();
        const left = box.left + el.clientLeft;
        el.scrollLeft += revealDelta(
          rect.left,
          rect.right,
          left,
          left + el.clientWidth,
          margin,
        );
      }
    }
    if (el === paneRoot) return;
  }
}
