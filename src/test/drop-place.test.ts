import { expect, it } from "vitest";
import { dropPlace } from "@/features/welcome/drop-place";

// A display at 200 %, and the app at 125 %: WebView2 tells 2.5, WebKit 2.
it.each([
  ["windows", 2.5, { x: 2500, y: 250 }],
  ["mac", 2, { x: 1250, y: 125 }],
  ["linux", 2, { x: 1250, y: 125 }],
] as const)(
  "finds the place on the page on %s",
  (platform, pixelRatio, told) => {
    expect(dropPlace(told, { platform, pixelRatio, zoom: 1.25 })).toEqual({
      x: 1000,
      y: 100,
    });
  },
);
