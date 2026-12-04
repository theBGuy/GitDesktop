import { vi } from "vitest";

/**
 * Lays charts out under jsdom, which reports a zero size everywhere; Recharts
 * draws no surface at a zero size. Recharts sizes a chart's container from
 * clientWidth/clientHeight (mocked on every element) and measures text through
 * getBoundingClientRect (mocked on HTML elements only, so SVG nodes still measure
 * 0). Returns a restore for these three mocks. Call it once per test: vi.spyOn
 * reuses an existing spy, so a nested call's restore would undo the outer one.
 */
export function mockChartSize(width = 320, height = 160): () => void {
  const size = { x: 0, y: 0, top: 0, left: 0, width, height };
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue({
      ...size,
      right: width,
      bottom: height,
      toJSON: () => size,
    });
  // jsdom defines these getters on Element.prototype, not HTMLElement.prototype.
  const clientWidth = vi
    .spyOn(Element.prototype, "clientWidth", "get")
    .mockReturnValue(width);
  const clientHeight = vi
    .spyOn(Element.prototype, "clientHeight", "get")
    .mockReturnValue(height);
  return () => {
    rect.mockRestore();
    clientWidth.mockRestore();
    clientHeight.mockRestore();
  };
}
