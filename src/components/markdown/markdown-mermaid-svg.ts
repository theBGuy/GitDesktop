/** A drawn diagram as the page shows it: an image, never inline SVG. */
export interface DiagramImage {
  src: string;
  width: number;
  height: number;
  title: string | null;
}

const SVG_NS = "http://www.w3.org/2000/svg";
// The root's leading children that draw nothing: the background goes after them.
const UNDRAWN = new Set(["title", "desc", "style", "defs"]);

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

  let title: string | null = null;
  for (const child of root.children)
    if (child.localName === "title") {
      title = child.textContent?.trim() || null;
      break;
    }

  const text = new XMLSerializer().serializeToString(root);
  return {
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`,
    width,
    height,
    title,
  };
}
