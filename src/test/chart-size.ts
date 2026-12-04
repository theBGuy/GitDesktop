import { vi } from "vitest";

/**
 * Gives every element a laid-out size. Recharts measures its container through
 * getBoundingClientRect and clientWidth/clientHeight, which jsdom reports as 0,
 * and draws no surface at a zero size. Returns a function restoring exactly the
 * three mocks it installed.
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
