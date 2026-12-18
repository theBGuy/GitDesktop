import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mermaidSiteConfig } from "@/components/markdown/markdown-mermaid-engine";
import {
  contrastRatio,
  gamutFit,
  mermaidPaletteStore,
  oklchToHex,
  readMermaidPalette,
} from "@/components/markdown/markdown-mermaid-palette";
import { installPalette } from "./markdown-mermaid-fixtures";

const HUE_TOKENS = [
  "--primary",
  "--info",
  "--success",
  "--warning",
  "--merged",
  "--destructive",
];
const PALETTE_TOKENS = [
  "--background",
  "--card",
  "--foreground",
  "--muted",
  "--muted-foreground",
  "--border",
  ...HUE_TOKENS,
];
type Theme = ":root" | ".dark" | ".dark.slate";
const THEMES: Theme[] = [":root", ".dark", ".dark.slate"];
const THEME_CLASS: Record<Theme, string> = {
  ":root": "",
  ".dark": "dark",
  ".dark.slate": "dark slate",
};

/** Each theme block's palette tokens as App.css declares them. Read from disk:
 *  under Vitest a `?raw` import of this stylesheet held none of its theme
 *  blocks. */
function appCssTokens(): Record<Theme, Map<string, string>> {
  const appCss = readFileSync(
    join(process.cwd(), "src", "App.css"),
    "utf8",
  ).replace(/\r\n/g, "\n");
  const blockOf = (selector: string) => {
    const start = appCss.indexOf(`\n${selector} {`);
    expect(start, selector).toBeGreaterThanOrEqual(0);
    return appCss.slice(start, appCss.indexOf("\n}", start));
  };
  const valueIn = (block: string, token: string) =>
    new RegExp(`\\s${token}:\\s*([^;]+);`).exec(block)?.[1]?.trim();
  const blocks = THEMES.map(blockOf);
  const [root, dark, slate] = blocks.map((block, i) => {
    const values = new Map<string, string>();
    for (const token of PALETTE_TOKENS) {
      // Slate inherits dark's tokens it doesn't restate.
      const value =
        valueIn(block, token) ?? (i === 2 ? valueIn(blocks[1], token) : null);
      if (value) values.set(token, value);
    }
    return values;
  });
  return { ":root": root, ".dark": dark, ".dark.slate": slate };
}

describe("oklchToHex", () => {
  it.each([
    ["oklch(1 0 0)", "#ffffff"],
    ["oklch(0.145 0 0)", "#0a0a0a"],
    ["oklch(0.205 0 0)", "#171717"],
    ["oklch(0.985 0 0)", "#fafafa"],
    ["oklch(0.269 0 0)", "#262626"],
    ["oklch(0.922 0 0)", "#e5e5e5"],
    ["oklch(0.516 0 0)", "#686868"],
    ["oklch(0.715 0 0)", "#a3a3a3"],
    ["oklch(0.245 0.015 257)", "#1c2128"],
    ["oklch(0.285 0.015 257)", "#252a32"],
    ["oklch(0.877 0.014 258)", "#d1d7e0"],
    ["oklch(0.69 0.02 255)", "#939ca8"],
    ["oklch(0.97 0 0)", "#f5f5f5"],
    ["oklch(0.33 0.016 257)", "#30363e"],
    ["oklch(100% 0 0deg)", "#ffffff"],
  ])("converts %s to %s", (value, hex) => {
    expect(oklchToHex(value)).toBe(hex);
  });

  it("composites a translucent value over its backdrop", () => {
    expect(oklchToHex("oklch(1 0 0 / 10%)", "#0a0a0a")).toBe("#232323");
    // jsdom's serialization, with no spaces around the slash.
    expect(oklchToHex("oklch(1 0 0/10%)", "#0a0a0a")).toBe("#232323");
    expect(oklchToHex("oklch(1 0 0 / 0.1)", "#0a0a0a")).toBe("#232323");
    expect(oklchToHex("oklch(1 0 0 / 10%)")).toBeNull();
  });

  it.each(["#fff", "var(--x)", "", "rgb(0 0 0)", "oklch(1 0)"])(
    "returns null for %j",
    (value) => {
      expect(oklchToHex(value)).toBeNull();
    },
  );

  it("converts every App.css token the palette reads, in each theme", () => {
    let checked = 0;
    for (const values of Object.values(appCssTokens())) {
      const background = oklchToHex(values.get("--background") ?? "");
      expect(background).not.toBeNull();
      for (const token of PALETTE_TOKENS) {
        const value = values.get(token);
        expect(value, token).toBeTruthy();
        expect(oklchToHex(value ?? "", background ?? undefined), token).toMatch(
          /^#[0-9a-f]{6}$/,
        );
        checked += 1;
      }
    }
    expect(checked).toBe(36);
  });
});

describe("the palette store", () => {
  let remove: () => void;
  beforeEach(() => {
    remove = installPalette();
  });
  afterEach(() => {
    remove();
    document.documentElement.className = "";
  });

  it("reads the three themes' tokens", () => {
    expect(readMermaidPalette()).toMatchObject({
      dark: false,
      background: "#ffffff",
      mutedForeground: "#686868",
    });
    document.documentElement.className = "dark";
    expect(readMermaidPalette()).toMatchObject({
      dark: true,
      background: "#0a0a0a",
      border: "#232323",
    });
    document.documentElement.className = "dark slate";
    expect(readMermaidPalette()).toMatchObject({
      dark: true,
      background: "#1c2128",
      mutedForeground: "#939ca8",
    });
  });

  it("never serves a stale key, subscribed or not", async () => {
    const light = mermaidPaletteStore.getSnapshot();
    expect(light).toBe(readMermaidPalette()?.key);
    // Bare, with no subscriber: the class change alone recomputes.
    const { getSnapshot, subscribe } = mermaidPaletteStore;
    document.documentElement.className = "dark";
    const dark = getSnapshot();
    expect(dark).not.toBe(light);
    expect(dark).toBe(readMermaidPalette()?.key);

    let notified = 0;
    const off = subscribe(() => {
      notified += 1;
    });
    document.documentElement.className = "dark slate";
    expect(getSnapshot()).toBe(readMermaidPalette()?.key);
    await Promise.resolve();
    expect(notified).toBe(1);
    off();
  });

  it("is empty when a token doesn't convert", () => {
    const style = document.createElement("style");
    style.textContent = ".broken { --card: #fff; }";
    document.head.append(style);
    document.documentElement.className = "broken";
    expect(readMermaidPalette()).toBeNull();
    expect(mermaidPaletteStore.getSnapshot()).toBe("");
    style.remove();
  });

  it("is empty when a hued token doesn't convert", () => {
    const style = document.createElement("style");
    style.textContent = ".broken { --merged: #fff; }";
    document.head.append(style);
    document.documentElement.className = "broken";
    expect(readMermaidPalette()).toBeNull();
    style.remove();
  });
});

const linearChannel = (byte: number) => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** A `#rrggbb` color's OKLab coordinates. */
function oklab(hex: string): number[] {
  const [r, g, bl] = [1, 3, 5].map((i) =>
    linearChannel(Number.parseInt(hex.slice(i, i + 2), 16)),
  );
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * bl);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * bl);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * bl);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Euclidean distance of two `#rrggbb` colors in OKLab. */
function oklabDistance(a: string, b: string): number {
  const [p, q] = [oklab(a), oklab(b)];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

describe("gamutFit", () => {
  /** A `#rrggbb` color's oklch hue, in degrees. */
  const hueOf = (hex: string) => {
    const [, a, b] = oklab(hex);
    return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  };
  const css = (c: { l: number; c: number; h: number }) =>
    `oklch(${c.l} ${c.c} ${c.h})`;

  it("keeps an out-of-gamut color's hue where clipping shifts it", () => {
    // A teal far past sRGB's chroma at this lightness.
    const input = { l: 0.5, c: 0.3, h: 200, alpha: 1 };
    const fit = gamutFit(input);
    const fitHex = oklchToHex(css(fit)) as string;
    // In gamut: the hex is the fitted color itself, not a clipped stand-in.
    const [l, a, b] = oklab(fitHex);
    const rad = (fit.h * Math.PI) / 180;
    expect(
      Math.hypot(
        l - fit.l,
        a - fit.c * Math.cos(rad),
        b - fit.c * Math.sin(rad),
      ),
    ).toBeLessThan(0.005);
    expect(Math.abs(hueOf(fitHex) - input.h)).toBeLessThan(1);
    const clipped = oklchToHex(css(input)) as string;
    expect(Math.abs(hueOf(clipped) - input.h)).toBeGreaterThan(1);
  });
});

describe("the hued scale", () => {
  let style: HTMLStyleElement;
  beforeEach(() => {
    const tokens = appCssTokens();
    style = document.createElement("style");
    style.textContent = THEMES.map((theme) => {
      const lines = Array.from(tokens[theme], ([t, v]) => `  ${t}: ${v};`);
      return `${theme} {\n${lines.join("\n")}\n}`;
    }).join("\n");
    document.head.append(style);
  });
  afterEach(() => {
    style.remove();
    document.documentElement.className = "";
  });

  it.each(THEMES)("draws twelve distinct colors in %s", (theme) => {
    document.documentElement.className = THEME_CLASS[theme];
    const scale = readMermaidPalette()?.scale ?? [];
    expect(scale).toHaveLength(12);
    for (const color of scale) expect(color).toMatch(/^#[0-9a-f]{6}$/);
    // Adjacent pie slices (the last beside the first) and git's branches in
    // order read as different hues; any two slices still tell apart.
    for (const [i, color] of scale.entries()) {
      const next = scale[(i + 1) % scale.length];
      expect(oklabDistance(color, next), `${color} ${next}`).toBeGreaterThan(
        0.1,
      );
      for (const other of scale.slice(i + 1))
        expect(
          oklabDistance(color, other),
          `${color} ${other}`,
        ).toBeGreaterThan(0.04);
    }
  });

  it.each(THEMES)("labels the mindmap root and git pills in %s", (theme) => {
    document.documentElement.className = THEME_CLASS[theme];
    const palette = readMermaidPalette();
    if (palette === null) throw new Error("no palette");
    const vars: Record<string, unknown> =
      mermaidSiteConfig(palette).themeVariables ?? {};
    const hex = (name: string) => {
      const value = vars[name];
      if (typeof value !== "string") throw new Error(`no ${name}`);
      return value;
    };
    // The root node's fill and text, and each branch's pill and its text.
    for (let i = 0; i < 8; i++)
      expect(
        contrastRatio(hex(`git${i}`), hex(`gitBranchLabel${i}`)),
        `git${i}`,
      ).toBeGreaterThanOrEqual(4.5);
    // The highlighted commit's ring sits on the page.
    for (let i = 0; i < 8; i++)
      expect(
        contrastRatio(hex(`gitInv${i}`), palette.background),
      ).toBeGreaterThanOrEqual(3);
    expect(oklabDistance(hex("git0"), hex("git1"))).toBeGreaterThan(0.1);
  });

  it.each(THEMES)("reads every label on its color in %s", (theme) => {
    document.documentElement.className = THEME_CLASS[theme];
    const palette = readMermaidPalette();
    if (palette === null) throw new Error("no palette");
    const { scale, scaleLabels, pieLabel, foreground, background } = palette;
    expect(scale).toHaveLength(12);
    expect(scaleLabels).toHaveLength(12);
    for (const label of [...scaleLabels, pieLabel])
      expect([foreground, background]).toContain(label);
    for (const [i, fill] of scale.entries()) {
      expect(contrastRatio(fill, scaleLabels[i]), fill).toBeGreaterThanOrEqual(
        4.5,
      );
      // Mermaid's pie sets one label color for every slice.
      expect(contrastRatio(fill, pieLabel), fill).toBeGreaterThanOrEqual(4.5);
      // A legend swatch is drawn in its own color alone.
      expect(contrastRatio(fill, background), fill).toBeGreaterThanOrEqual(3);
    }
    // The slice outlines and the pie's rim.
    expect(
      contrastRatio(palette.mutedForeground, background),
    ).toBeGreaterThanOrEqual(3);
  });

  it("keys on every hued token", () => {
    document.documentElement.className = "dark";
    const before = readMermaidPalette()?.key;
    expect(before).toBeTruthy();
    const moved = document.createElement("style");
    document.head.append(moved);
    for (const token of HUE_TOKENS) {
      moved.textContent = `.dark.moved { ${token}: oklch(0.5 0.1 30); }`;
      document.documentElement.className = "dark moved";
      expect(readMermaidPalette()?.key, token).not.toBe(before);
    }
    moved.remove();
  });

  it("matches the contrast formula at its ends", () => {
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 5);
    expect(contrastRatio("#767676", "#ffffff")).toBeCloseTo(4.54, 2);
    expect(contrastRatio("#123456", "#123456")).toBe(1);
  });
});
