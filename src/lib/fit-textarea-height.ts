/**
 * Sizes an auto-growing textarea to its content, up to `maxPx`, past which it
 * scrolls. Done in JS (not CSS `field-sizing`) so growth is reliable across
 * every webview we ship on (WebView2, WKWebView, WebKitGTK), not only the ones
 * with the newer CSS property.
 *
 * Collapsing the field to measure it shrinks every scrolling ancestor's
 * content, and the browser clamps their scroll (a docked stack scrolled down
 * to Send loses it): each scrolled ancestor's position is put back before
 * anything paints, so call this from a layout effect.
 */
export function fitTextareaHeight(
  ta: HTMLTextAreaElement,
  maxPx: number,
): void {
  const kept: [Element, number][] = [];
  for (let p = ta.parentElement; p; p = p.parentElement)
    if (p.scrollTop > 0) kept.push([p, p.scrollTop]);
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, maxPx)}px`;
  for (const [p, top] of kept) p.scrollTop = top;
}
