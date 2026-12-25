import { describe, expect, it } from "vitest";
import {
  boxInFrame,
  chromeWidth,
  frameSize,
  frameWidth,
  swipePositionFromPointer,
} from "@/features/diff/image-view-geometry";

describe("the frame two images share", () => {
  it("takes the larger extent in each axis", () => {
    expect(frameSize({ w: 16, h: 900 }, { w: 1024, h: 768 })).toEqual({
      w: 1024,
      h: 900,
    });
    expect(frameSize({ w: 1024, h: 768 }, { w: 16, h: 900 })).toEqual({
      w: 1024,
      h: 900,
    });
    expect(frameSize({ w: 5, h: 6 }, { w: 5, h: 6 })).toEqual({ w: 5, h: 6 });
  });

  it("is never wider than the pane, the image or what 60vh allows", () => {
    expect(frameWidth({ w: 1000, h: 10 })).toBe(
      "min(100% - 2px, 1000px, 6000vh)",
    );
    expect(frameWidth({ w: 500, h: 1000 })).toBe(
      "min(100% - 2px, 500px, 30vh)",
    );
  });

  it("gives its captions and slider a floor of their own, within the pane", () => {
    expect(chromeWidth({ w: 16, h: 16 })).toBe(
      "min(100%, max(24rem, min(16px, 60vh) + 2px))",
    );
  });

  it("holds each image at one scale", () => {
    const frame = frameSize({ w: 16, h: 16 }, { w: 64, h: 32 });
    expect(boxInFrame({ w: 16, h: 16 }, frame)).toEqual({
      width: "25%",
      height: "50%",
    });
    expect(boxInFrame({ w: 64, h: 32 }, frame)).toEqual({
      width: "100%",
      height: "100%",
    });
  });
});

describe("a pointer's place across the frame", () => {
  const rect = { left: 40, width: 200 };
  it.each([
    [40, 0],
    [90, 25],
    [240, 100],
    [0, 0],
    [9000, 100],
  ])("reads x %i as %i", (x, at) => {
    expect(swipePositionFromPointer(x, rect)).toBe(at);
  });

  it("is exact right up to each end", () => {
    const at = (x: number) =>
      swipePositionFromPointer(x, { left: 0, width: 1000 });
    expect([4, 5, 994, 995].map(at)).toEqual([0.4, 0.5, 99.4, 99.5]);
  });

  it("keeps the exact place, and answers a frame with no width", () => {
    expect(swipePositionFromPointer(41, rect)).toBe(0.5);
    expect(swipePositionFromPointer(41, { left: 40, width: 0 })).toBe(0);
  });
});
