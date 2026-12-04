import { vi } from "vitest";

/**
 * Lays charts out under jsdom, which reports a zero size everywhere; Recharts
 * draws no surface at a zero size. Recharts sizes a chart's container from
 * clientWidth/clientHeight (mocked on every element) and measures text through
 * getBoundingClientRect (mocked on HTML elements only, so SVG nodes still measure
 * 0). Installs all three mocks or, when installing or configuring one throws,
 * none, and returns their restore. Call it once per test: vi.spyOn reuses an
 * existing spy, so a nested call overwrites the outer call's sizes and its
 * restore undoes the outer mocks.
 */
export function mockChartSize(width = 320, height = 160): () => void {
  const size = { x: 0, y: 0, top: 0, left: 0, width, height };
  const installed: { mockRestore: () => void }[] = [];
  const restore = () => {
    for (const spy of installed.splice(0).reverse()) spy.mockRestore();
  };
  try {
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    installed.push(rect);
    rect.mockReturnValue({
      ...size,
      right: width,
      bottom: height,
      toJSON: () => size,
    });
    // jsdom defines these getters on Element.prototype, not HTMLElement.prototype.
    const clientWidth = vi.spyOn(Element.prototype, "clientWidth", "get");
    installed.push(clientWidth);
    clientWidth.mockReturnValue(width);
    const clientHeight = vi.spyOn(Element.prototype, "clientHeight", "get");
    installed.push(clientHeight);
    clientHeight.mockReturnValue(height);
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}
