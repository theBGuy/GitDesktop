/** A drawn diagram as the page shows it: an image, never inline SVG. */
export interface DiagramImage {
  src: string;
  width: number;
  height: number;
  title: string | null;
  /** The authored accessibility description as plain text, when there is one. */
  description?: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";
// The root's leading children that draw nothing: the background goes after them.
const UNDRAWN = new Set(["title", "desc", "style", "defs"]);

/** Longest description carried, in code points: it is read out with the
 *  image, so a long one is cut rather than read whole. */
export const DIAGRAM_DESCRIPTION_MAX = 300;

/** Every `@keyframes` name mermaid's own stylesheets define. */
export const MERMAID_KEYFRAMES = ["dash", "edge-animation-frame"] as const;

/**
 * Stills author-animated edges under reduced motion; the page's CSS never
 * reaches inside an image. Author CSS arrives only as declarations (a
 * `classDef` rule mermaid inserts one by one, or a `style` attribute), never
 * as an at-rule, so the layered `!important` beats any rule it writes, and
 * the emptied keyframes, defined last, still any inline `!important`
 * animation, which can only name mermaid's keyframes. Module text only.
 */
export const REDUCED_MOTION_CSS = `@media (prefers-reduced-motion: reduce) { ${MERMAID_KEYFRAMES.map((name) => `@keyframes ${name} {}`).join(" ")} } @layer reduced-motion { @media (prefers-reduced-motion: reduce) { * { animation: none !important; } } }`;

/** The authored description as one line of plain text, or none when empty. */
function plainDescription(text: string): string | undefined {
  const flat = text.replace(/\s+/g, " ").trim();
  const cut = Array.from(flat).slice(0, DIAGRAM_DESCRIPTION_MAX).join("");
  return cut.trimEnd() || undefined;
}

/**
 * Turns mermaid's SVG string into an image. The string is an HTML
 * serialization (named entities such as `&nbsp;`), so it is parsed as HTML into
 * a document that is never attached and written back as XML. The size comes
 * from the viewBox, since mermaid sizes its root to `100%` of its container,
 * and an opaque rect paints the page background behind the drawing, which the
 * image viewer would otherwise show on black. Null for anything that isn't one
 * SVG root with a usable viewBox.
 */
export function diagramImageFromSvg(
  svg: string,
  background: string,
): DiagramImage | null {
  const doc = new DOMParser().parseFromString(svg, "text/html");
  const roots = doc.body.children;
  if (roots.length !== 1) return null;
  const root = roots[0];
  if (root.localName !== "svg" || root.namespaceURI !== SVG_NS) return null;
  const box = (root.getAttribute("viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (box.length !== 4 || !box.every(Number.isFinite)) return null;
  const [x, y, width, height] = box;
  if (width <= 0 || height <= 0) return null;
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));
  if (root instanceof SVGElement) {
    root.style.removeProperty("max-width");
    if (root.getAttribute("style")?.trim() === "")
      root.removeAttribute("style");
  }

  const rect = doc.createElementNS(SVG_NS, "rect");
  rect.setAttribute("x", String(x));
  rect.setAttribute("y", String(y));
  rect.setAttribute("width", String(width));
  rect.setAttribute("height", String(height));
  rect.setAttribute("fill", background);
  let before: ChildNode | null = root.firstChild;
  while (
    before &&
    (before.nodeType !== Node.ELEMENT_NODE ||
      UNDRAWN.has((before as Element).localName))
  )
    before = before.nextSibling;
  root.insertBefore(rect, before);
  // Last in the root, after mermaid's own stylesheets: a later keyframes
  // definition of the same name wins.
  const still = doc.createElementNS(SVG_NS, "style");
  still.textContent = REDUCED_MOTION_CSS;
  root.append(still);

  let title: string | null = null;
  for (const child of root.children)
    if (child.localName === "title") {
      title = child.textContent?.trim() || null;
      break;
    }
  let description: string | undefined;
  for (const child of root.children)
    if (child.localName === "desc") {
      description = plainDescription(child.textContent ?? "");
      break;
    }

  const text = new XMLSerializer().serializeToString(root);
  return {
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`,
    width,
    height,
    title,
    ...(description ? { description } : {}),
  };
}
