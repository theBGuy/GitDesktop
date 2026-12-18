/** The page's theme colors, as concrete hex values a diagram can be drawn in. */
export interface MermaidPalette {
  key: string;
  dark: boolean;
  background: string;
  card: string;
  foreground: string;
  muted: string;
  mutedForeground: string;
  border: string;
  /** Twelve distinct hued colors for pie slices, mermaid's shared color scale
   *  and git branches (the first eight). */
  scale: string[];
  /** The label color for each `scale` color, same order. */
  scaleLabels: string[];
  /** The one label color every pie slice shares: mermaid's pie takes one. */
  pieLabel: string;
}

const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
const OKLCH_RE = new RegExp(
  String.raw`^oklch\(\s*(${NUMBER})(%?)\s+(${NUMBER})\s+(${NUMBER})(?:deg)?\s*(?:\/\s*(${NUMBER})(%?)\s*)?\)$`,
  "i",
);
const HEX_RE = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

const toByte = (channel: number) =>
  Math.round(Math.min(1, Math.max(0, channel)) * 255);

const gamma = (linear: number) =>
  linear <= 0.0031308 ? 12.92 * linear : 1.055 * linear ** (1 / 2.4) - 0.055;

const hexOf = (bytes: number[]) =>
  `#${bytes.map((b) => b.toString(16).padStart(2, "0")).join("")}`;

interface Oklch {
  l: number;
  c: number;
  /** Degrees. */
  h: number;
  alpha: number;
}

function parseOklch(value: string): Oklch | null {
  const m = OKLCH_RE.exec(value.trim());
  if (!m) return null;
  const color = {
    l: Number(m[1]) / (m[2] ? 100 : 1),
    c: Number(m[3]),
    h: Number(m[4]),
    alpha: m[5] === undefined ? 1 : Number(m[5]) / (m[6] ? 100 : 1),
  };
  return Object.values(color).every(Number.isFinite) ? color : null;
}

/** Linear sRGB channels, unclipped: outside [0, 1] means out of gamut. */
function oklchLinearRgb({ l: lightness, c: chroma, h }: Oklch): number[] {
  const hue = (h * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
  ];
}

/** Gamma-encoded sRGB channels in [0, 1], clipped. */
const oklchRgb = (color: Oklch) =>
  oklchLinearRgb(color).map((c) => Math.min(1, Math.max(0, gamma(c))));

const opaqueHex = (color: Oklch) => hexOf(oklchRgb(color).map(toByte));

/**
 * Converts an `oklch(L C H [/ A])` token to `#rrggbb` (OKLab to linear sRGB to
 * gamma-encoded sRGB, channels clipped). Mermaid's color library parses no
 * `oklch()`, so the theme tokens reach it converted. A translucent value is
 * composited over `backdrop` in sRGB, as the page paints it. Null for anything
 * it can't parse, and for a translucent value without a hex backdrop.
 */
export function oklchToHex(value: string, backdrop?: string): string | null {
  const color = parseOklch(value);
  if (color === null) return null;
  const rgb = oklchRgb(color);
  const opacity = Math.min(1, Math.max(0, color.alpha));
  if (opacity >= 1) return hexOf(rgb.map(toByte));
  const under = backdrop === undefined ? null : HEX_RE.exec(backdrop);
  if (!under) return null;
  return hexOf(
    rgb.map((c, i) =>
      toByte(
        c * opacity + (Number.parseInt(under[i + 1], 16) / 255) * (1 - opacity),
      ),
    ),
  );
}

const linear = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

/** WCAG relative luminance of a `#rrggbb` color. */
function luminance(hex: string): number {
  const m = HEX_RE.exec(hex);
  if (!m) return Number.NaN;
  const [r, g, b] = [m[1], m[2], m[3]].map((part) =>
    linear(Number.parseInt(part, 16) / 255),
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two `#rrggbb` colors. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Above this luminance black contrasts with a color more than white does. */
const LUMINANCE_MIDPOINT = Math.sqrt(1.05 * 0.05) - 0.05;

/** The app's hued state tokens the scale is built from. */
const HUE_TOKENS = {
  primary: "--primary",
  info: "--info",
  success: "--success",
  warning: "--warning",
  merged: "--merged",
  destructive: "--destructive",
} as const;

type Hue = keyof typeof HUE_TOKENS;

/**
 * The scale's order: each hue, then each hue's lightness variant. Neighbours
 * (a pie's adjacent slices, the last beside the first) never share a hue; the
 * order maximizes the closest neighbour pair across the three themes, and git's
 * first two branches take two different hues.
 */
const SCALE_ORDER: readonly (readonly [hue: Hue, variant: boolean])[] = [
  ["primary", false],
  ["warning", false],
  ["info", false],
  ["success", false],
  ["merged", false],
  ["destructive", false],
  ["primary", true],
  ["merged", true],
  ["success", true],
  ["destructive", true],
  ["info", true],
  ["warning", true],
];

/** How far a variant moves from its hue in oklch lightness, aimed away from the
 *  page (darker on a light page, lighter on a dark one) so it reads apart from
 *  its hue. The clamp below wins: a hue already past it gets a variant at the
 *  clamp, which can sit nearer the page than the hue. */
const VARIANT_SHIFT = 0.12;
/** Past these lightnesses every hue washes out toward black or white. */
const VARIANT_LIGHTNESS = { min: 0.2, max: 0.95 };

const inGamut = (color: Oklch) =>
  oklchLinearRgb(color).every((c) => c >= -1e-6 && c <= 1 + 1e-6);

/** `color` with its chroma cut only as far as sRGB needs, so clipping never
 *  shifts its hue. Exported for its test. */
export function gamutFit(color: Oklch): Oklch {
  if (inGamut(color)) return color;
  let fits = 0;
  let over = color.c;
  for (let i = 0; i < 24; i++) {
    const mid = (fits + over) / 2;
    if (inGamut({ ...color, c: mid })) fits = mid;
    else over = mid;
  }
  return { ...color, c: fits };
}

/**
 * Twelve scale colors from the six hued tokens, in `SCALE_ORDER`. Each hue is
 * sent at its own lightness, since the tokens are already tuned for the page.
 * Their labels are the foreground or page color, whichever `labelFor` finds
 * contrasts better; the pie's one label is judged against its worst slice, since
 * mermaid's pie gives every slice one label color.
 */
function mermaidScale(hues: Record<Hue, Oklch>, page: string): string[] {
  const awayFromPage =
    (luminance(page) > LUMINANCE_MIDPOINT ? -1 : 1) * VARIANT_SHIFT;
  return SCALE_ORDER.map(([hue, variant]) => {
    const color = { ...hues[hue], alpha: 1 };
    const l = variant
      ? Math.min(
          VARIANT_LIGHTNESS.max,
          Math.max(VARIANT_LIGHTNESS.min, color.l + awayFromPage),
        )
      : color.l;
    return opaqueHex(gamutFit({ ...color, l }));
  });
}

/** Whichever of `candidates` contrasts most with every one of `fills`. */
function labelFor(fills: readonly string[], candidates: string[]) {
  const worst = (label: string) =>
    Math.min(...fills.map((fill) => contrastRatio(fill, label)));
  return candidates.reduce((best, next) =>
    worst(next) > worst(best) ? next : best,
  );
}

const TOKENS = {
  card: "--card",
  foreground: "--foreground",
  muted: "--muted",
  mutedForeground: "--muted-foreground",
  border: "--border",
} as const;

type ThemeColors = Pick<MermaidPalette, "background" | keyof typeof TOKENS>;

/** The theme and hued tokens read live off `<html>`, or null when any of
 *  them doesn't convert. */
export function readMermaidPalette(): MermaidPalette | null {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const background = oklchToHex(style.getPropertyValue("--background"));
  if (background === null) return null;
  const colors = { background } as ThemeColors;
  for (const [field, token] of Object.entries(TOKENS) as [
    keyof typeof TOKENS,
    string,
  ][]) {
    const hex = oklchToHex(style.getPropertyValue(token), background);
    if (hex === null) return null;
    colors[field] = hex;
  }
  const hues = {} as Record<Hue, Oklch>;
  for (const [hue, token] of Object.entries(HUE_TOKENS) as [Hue, string][]) {
    const color = parseOklch(style.getPropertyValue(token));
    if (color === null) return null;
    hues[hue] = color;
  }
  const scale = mermaidScale(hues, background);
  const labels = [colors.foreground, background];
  const dark = root.classList.contains("dark");
  const key = [
    colors.background,
    colors.card,
    colors.foreground,
    colors.muted,
    colors.mutedForeground,
    colors.border,
    ...Object.values(hues).map(
      ({ l, c, h, alpha }) => `${l} ${c} ${h} ${alpha}`,
    ),
    dark ? "dark" : "light",
  ].join("|");
  return {
    key,
    dark,
    ...colors,
    scale,
    scaleLabels: scale.map((fill) => labelFor([fill], labels)),
    pieLabel: labelFor(scale, labels),
  };
}

const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;
let cachedKey = "";
// The `<html>` class string `cachedKey` was computed under; null before any read.
let cachedClass: string | null = null;

function recompute() {
  cachedClass = document.documentElement.className;
  cachedKey = readMermaidPalette()?.key ?? "";
}

/**
 * The palette key as a `useSyncExternalStore` source. The tokens move only with
 * `<html>`'s classes, so a read compares the class string the cached key was
 * computed under and recomputes only when it changed: a snapshot is never stale,
 * whether or not the class observer (attached only while subscribed) has run.
 * Members read no `this`, since React calls them bare.
 */
export const mermaidPaletteStore = {
  subscribe(notify: () => void): () => void {
    listeners.add(notify);
    if (observer === null) {
      observer = new MutationObserver(() => {
        recompute();
        for (const listener of listeners) listener();
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }
    recompute();
    return () => {
      listeners.delete(notify);
      if (listeners.size > 0 || observer === null) return;
      observer.disconnect();
      observer = null;
    };
  },
  getSnapshot(): string {
    if (document.documentElement.className !== cachedClass) recompute();
    return cachedKey;
  },
};
