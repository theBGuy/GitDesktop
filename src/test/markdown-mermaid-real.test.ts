import { readFileSync } from "node:fs";
import { join } from "node:path";
import mermaid from "mermaid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MERMAID_FONT_STACK,
  MERMAID_SECURE_KEYS,
  mermaidSiteConfig,
} from "@/components/markdown/markdown-mermaid-engine";
import {
  contrastRatio,
  type MermaidPalette,
  readMermaidPalette,
} from "@/components/markdown/markdown-mermaid-palette";

// The real library, unmocked: what it resolves from the engine's config is
// what a render draws with. No layout runs here, so nothing is drawn.

const THEMES = { light: "", dark: "dark", slate: "dark slate" } as const;
const SELECTORS = [":root", ".dark", ".dark.slate"];
const TOKENS = [
  "--background",
  "--card",
  "--foreground",
  "--muted",
  "--muted-foreground",
  "--border",
  "--primary",
  "--info",
  "--success",
  "--warning",
  "--merged",
  "--destructive",
];

/** App.css's three theme blocks, restated as one stylesheet (slate inherits
 *  dark's tokens it doesn't restate). */
function appCssThemes(): string {
  const css = readFileSync(
    join(process.cwd(), "src", "App.css"),
    "utf8",
  ).replace(/\r\n/g, "\n");
  const blocks = SELECTORS.map((selector) => {
    const start = css.indexOf(`\n${selector} {`);
    if (start < 0) throw new Error(`no ${selector} block`);
    return css.slice(start, css.indexOf("\n}", start));
  });
  const valueIn = (block: string, token: string) =>
    new RegExp(`\\s${token}:\\s*([^;]+);`).exec(block)?.[1]?.trim();
  return SELECTORS.map((selector, i) => {
    const lines = TOKENS.map((token) => {
      const value =
        valueIn(blocks[i], token) ??
        (i === 2 ? valueIn(blocks[1], token) : null);
      if (!value) throw new Error(`${selector} has no ${token}`);
      return `  ${token}: ${value};`;
    });
    return `${selector} {\n${lines.join("\n")}\n}`;
  }).join("\n");
}

let style: HTMLStyleElement;
beforeAll(() => {
  style = document.createElement("style");
  style.textContent = appCssThemes();
  document.head.append(style);
});
afterAll(() => {
  style.remove();
  document.documentElement.className = "";
});

function paletteFor(theme: keyof typeof THEMES): MermaidPalette {
  document.documentElement.className = THEMES[theme];
  const palette = readMermaidPalette();
  if (palette === null) throw new Error(`no ${theme} palette`);
  return palette;
}

/** The engine's own setup on the real library. */
function initialize(palette: MermaidPalette) {
  mermaid.startOnLoad = false;
  mermaid.initialize(mermaidSiteConfig(palette));
}

const BODY = "flowchart TD\n  A --> B";

/** What a directive or frontmatter tries to set: a value for every locked
 *  name, each differing from what the engine's config resolves to (pinned
 *  below), so a name the engine stopped locking changes the config. */
const HOSTILE: Record<string, unknown> = {
  secure: [],
  securityLevel: "loose",
  startOnLoad: true,
  maxTextSize: 10,
  suppressErrorRendering: false,
  maxEdges: 1,
  htmlLabels: true,
  fontFamily: "Comic Sans MS",
  altFontFamily: "Comic Sans MS",
  themeCSS: ".node rect { fill: red; }",
  themeVariables: { primaryColor: "#ff0000", textColor: "#ff0000" },
  theme: "dark",
  look: "handDrawn",
  darkMode: true,
  layout: "dagre",
  elk: { mergeEdges: true },
  arrowMarkerAbsolute: true,
  legacyMathML: true,
  forceLegacyMathML: true,
  ticketBaseUrl: "https://example.invalid/",
  fontSize: 30,
  dompurifyConfig: { ADD_TAGS: ["foreignObject"] },
  deterministicIds: true,
  deterministicIDSeed: "seed",
};

/** Locked names no directive can set on mermaid 12.4.1 whatever the engine
 *  locks, each with the reason; the engine locks them for a version that
 *  changes the reason. */
const DENIED_BY_MERMAID: Record<string, string> = {
  secure: "denied by name in mermaid's own sanitize",
  securityLevel: "on mermaid's default secure list, which initialize unions in",
  startOnLoad: "on mermaid's default secure list, which initialize unions in",
  maxTextSize: "on mermaid's default secure list, which initialize unions in",
  suppressErrorRendering:
    "on mermaid's default secure list, which initialize unions in",
  maxEdges: "on mermaid's default secure list, which initialize unions in",
  altFontFamily: "not a config key, so the directive sanitizer drops it",
  dompurifyConfig: "not a config key, so the directive sanitizer drops it",
};

const json = (value: unknown) => JSON.stringify(value);
// JSON's scalars and flow collections are YAML too.
const yaml = (indent: string) =>
  Object.entries(HOSTILE)
    .map(([key, value]) => `${indent}${key}: ${json(value)}`)
    .join("\n");

/** An unlocked key beside the locked ones, so each spelling is shown live. */
const UNLOCKED = { flowchart: { curve: "step" } };
const unlockedYaml = (indent: string) =>
  `${indent}flowchart:\n${indent}  curve: step`;

/** The spellings mermaid 12.4.1 honors: both directive names and frontmatter,
 *  at top level and inside a diagram section. */
const SPELLINGS: [string, string][] = [
  ["init", `%%{init: ${json({ ...HOSTILE, ...UNLOCKED })}}%%\n${BODY}`],
  [
    "initialize",
    `%%{initialize: ${json({ ...HOSTILE, ...UNLOCKED })}}%%\n${BODY}`,
  ],
  [
    "init, flowchart section",
    `%%{init: ${json({ flowchart: { ...HOSTILE, curve: "step" } })}}%%\n${BODY}`,
  ],
  // A `config` key inside a directive is the diagram's own section.
  [
    "init, config section",
    `%%{init: ${json({ config: { ...HOSTILE, curve: "step" } })}}%%\n${BODY}`,
  ],
  [
    "frontmatter",
    `---\nconfig:\n${yaml("  ")}\n${unlockedYaml("  ")}\n---\n${BODY}`,
  ],
  [
    "frontmatter, flowchart section",
    `---\nconfig:\n  flowchart:\n${yaml("    ")}\n    curve: step\n---\n${BODY}`,
  ],
];

/** Directive names 12.4.1 doesn't recognize, which it drops whole. */
const IGNORED: [string, string][] = [
  ["config", `%%{config: ${json({ ...HOSTILE, ...UNLOCKED })}}%%\n${BODY}`],
];

describe("directives against the engine's config", () => {
  let baseline: ReturnType<typeof mermaid.mermaidAPI.getConfig>;
  beforeAll(async () => {
    initialize(paletteFor("dark"));
    await mermaid.parse(BODY);
    // A copy: mermaid hands out a fresh one per call.
    baseline = mermaid.mermaidAPI.getConfig();
    expect(baseline).not.toBe(mermaid.mermaidAPI.getConfig());
  });

  it("applies a directive's unlocked keys", async () => {
    await mermaid.parse(
      `%%{init: ${json({ flowchart: { curve: "step" } })}}%%\n${BODY}`,
    );
    expect(mermaid.mermaidAPI.getConfig().flowchart?.curve).toBe("step");
    expect(baseline.flowchart?.curve).not.toBe("step");
    await mermaid.parse(
      `---\nconfig:\n  flowchart:\n    curve: step\n---\n${BODY}`,
    );
    expect(mermaid.mermaidAPI.getConfig().flowchart?.curve).toBe("step");
  });

  it("tries every name the engine locks", () => {
    expect(Object.keys(HOSTILE).sort()).toEqual(
      [...MERMAID_SECURE_KEYS].sort(),
    );
  });

  it("tries a value the engine's config doesn't already hold, at both depths", () => {
    // Leaf by leaf: an object counts only where each of its own keys differs.
    const same = (tried: unknown, held: unknown): string[] => {
      if (
        tried !== null &&
        typeof tried === "object" &&
        !Array.isArray(tried) &&
        held !== null &&
        typeof held === "object"
      )
        return Object.entries(tried).flatMap(([k, v]) =>
          same(v, (held as Record<string, unknown>)[k]).map((p) => `${k}.${p}`),
        );
      return JSON.stringify(tried) === JSON.stringify(held) ? [""] : [];
    };
    const section: Record<string, unknown> = { ...baseline.flowchart };
    const top: Record<string, unknown> = { ...baseline };
    const clashes = Object.entries(HOSTILE).flatMap(([key, value]) => [
      ...same(value, top[key]).map((p) => `${key}.${p}`),
      ...same(value, section[key]).map((p) => `flowchart.${key}.${p}`),
    ]);
    expect(clashes).toEqual([]);
  });

  it.each(SPELLINGS)(
    "keeps every locked key through %s, which applies its unlocked one",
    async (_, text) => {
      await mermaid.parse(text);
      const config = mermaid.mermaidAPI.getConfig();
      expect(config.flowchart?.curve).toBe("step");
      expect(config).toMatchObject({
        securityLevel: "strict",
        htmlLabels: false,
        theme: "base",
        look: "classic",
        fontFamily: MERMAID_FONT_STACK,
        startOnLoad: false,
      });
      expect(config.flowchart?.htmlLabels).toBe(false);
      expect(config.layout).toBe(baseline.layout);
      expect(config.themeCSS).toBe(baseline.themeCSS);
      expect(config.themeVariables).toEqual(baseline.themeVariables);
      expect(config).toEqual({
        ...baseline,
        flowchart: { ...baseline.flowchart, curve: "step" },
      });
    },
  );

  // The lock on these is mermaid's own, so dropping one from the engine's
  // list leaves the test above green; this pins that mermaid still denies
  // them with the engine locking none of them.
  it.each(SPELLINGS)(
    "finds the names mermaid denies by itself denied through %s",
    async (_, text) => {
      try {
        mermaid.initialize({
          ...mermaidSiteConfig(paletteFor("dark")),
          // `fontSize` unlocked too, to show the narrower list took effect.
          secure: MERMAID_SECURE_KEYS.filter(
            (key) => !(key in DENIED_BY_MERMAID) && key !== "fontSize",
          ),
        });
        await mermaid.parse(BODY);
        const before = mermaid.mermaidAPI.getConfig();
        await mermaid.parse(text);
        const config = mermaid.mermaidAPI.getConfig();
        expect(config.flowchart?.curve).toBe("step");
        const section: Record<string, unknown> = { ...config.flowchart };
        expect([config.fontSize, section.fontSize]).toContain(30);
        for (const key of Object.keys(DENIED_BY_MERMAID)) {
          expect(config[key as keyof typeof config], key).toEqual(
            before[key as keyof typeof before],
          );
          expect(config.flowchart, key).not.toHaveProperty(key);
        }
      } finally {
        initialize(paletteFor("dark"));
      }
    },
  );

  it.each(IGNORED)("ignores a %s directive whole", async (_, text) => {
    await mermaid.parse(text);
    const config = mermaid.mermaidAPI.getConfig();
    expect(config.flowchart?.curve).not.toBe("step");
    expect(config).toEqual(baseline);
  });
});

/** A palette whose every color differs from each theme's. */
function syntheticPalette(dark: boolean): MermaidPalette {
  const hex = (n: number) =>
    `#${((0x2a3b4c + n * 0x030507) & 0xffffff).toString(16).padStart(6, "0")}`;
  const scale = Array.from({ length: 12 }, (_, i) => hex(20 + i));
  return {
    key: `synthetic-${dark}`,
    dark,
    background: hex(1),
    card: hex(2),
    foreground: hex(3),
    muted: hex(4),
    mutedForeground: hex(5),
    border: hex(6),
    scale,
    scaleLabels: scale.map((_, i) => hex(40 + i)),
    pieLabel: hex(7),
  };
}

/** Every color-valued theme variable, nested ones by dotted path. */
function colorVariables(palette: MermaidPalette): Map<string, string> {
  initialize(palette);
  const probe = document.createElement("div").style;
  const parses = (value: string) => {
    probe.color = "";
    probe.color = value.trim();
    return probe.color !== "";
  };
  // A comma list of colors (xyChart's plot palette) counts as one.
  const isColor = (value: string) =>
    parses(value) || value.split(",").every(parses);
  const found = new Map<string, string>();
  const walk = (value: unknown, path: string) => {
    if (typeof value === "string" && value !== "" && isColor(value))
      found.set(path, value.toLowerCase());
    else if (value && typeof value === "object" && !Array.isArray(value))
      for (const [key, inner] of Object.entries(value))
        walk(inner, path ? `${path}.${key}` : key);
  };
  walk(mermaid.mermaidAPI.getConfig().themeVariables, "");
  return found;
}

/**
 * Mermaid literals the engine leaves in place, each with why it can't put
 * text below 4.5:1 in these pictures.
 */
const UNFED_LITERALS: Record<string, string> = {
  attributeBackgroundColorEven: "no drawn style reads it",
  attributeBackgroundColorOdd: "no drawn style reads it",
  branchLabelColor: "only the default of gitBranchLabel0-7, all of them set",
  gridColor: "Gantt grid tick lines; their labels are drawn without a stroke",
  todayLineColor: "the Gantt today line, a stroke",
  "cynefin.cliffColor": "the cynefin cliff line, a stroke without fill",
  "wardley.gridColor": "Wardley grid lines",
  emCommandStroke: "an event-model box border",
  emEventStroke: "an event-model box border",
  emProcessorStroke: "an event-model box border",
  emReadModelStroke: "an event-model box border",
  emUiStroke: "an event-model box border",
  emSwimlaneBackgroundStroke: "an event-model swimlane border",
};

/**
 * Literals text is drawn on whose contrast no check here establishes: the
 * event-model boxes and swimlanes take the root text fill, and xyChart's data
 * labels share one color between the bars and the page beside them.
 */
const UNMEASURED_LITERALS: Record<string, string> = {
  emCommandFill: "event-model box fill",
  emEventFill: "event-model box fill",
  emProcessorFill: "event-model box fill",
  emReadModelFill: "event-model box fill",
  emUiFill: "event-model box fill",
  emSwimlaneBackgroundOdd: "event-model swimlane fill",
  "xyChart.plotColorPalette": "xyChart bar and line colors",
};

describe("theme variables the engine never fed", () => {
  it("leaves no mermaid literal a text color or its ground can take, but the listed unmeasured grounds", () => {
    // Literals mermaid applies in one mode only, so each mode is compared
    // across its own palettes.
    const groups = [
      [paletteFor("light"), syntheticPalette(false)],
      [paletteFor("dark"), paletteFor("slate"), syntheticPalette(true)],
    ];
    const literals = new Set<string>();
    for (const palettes of groups) {
      const [first, ...rest] = palettes.map(colorVariables);
      for (const [name, value] of first)
        if (rest.every((vars) => vars.get(name) === value)) literals.add(name);
    }
    expect([...literals].sort()).toEqual(
      Object.keys({ ...UNFED_LITERALS, ...UNMEASURED_LITERALS }).sort(),
    );
  });
});

describe("resolved label colors", () => {
  it.each(Object.keys(THEMES) as (keyof typeof THEMES)[])(
    "reads Gantt task, sequence number and flowchart labels in %s",
    (theme) => {
      const palette = paletteFor(theme);
      initialize(palette);
      const vars: Record<string, unknown> =
        mermaid.mermaidAPI.getConfig().themeVariables ?? {};
      const hex = (name: string) => {
        const value = vars[name];
        if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value))
          throw new Error(`${name} is ${String(value)}`);
        return value;
      };
      // Each label with every fill it can be drawn on.
      const pairs: [label: string, fill: string][] = [
        ["taskTextColor", "taskBkgColor"],
        ["taskTextColor", "critBkgColor"],
        ["taskTextDarkColor", "doneTaskBkgColor"],
        ["taskTextDarkColor", "activeTaskBkgColor"],
        ["taskTextDarkColor", "critBkgColor"],
        ["taskTextDarkColor", "background"],
        ["taskTextOutsideColor", "background"],
        ["taskTextClickableColor", "taskBkgColor"],
        ["taskTextClickableColor", "background"],
        ["vertLineColor", "background"],
        ["sequenceNumberColor", "signalColor"],
        // A flowchart node's label on its fill, a subgraph's title on its.
        ["nodeTextColor", "mainBkg"],
        ["titleColor", "clusterBkg"],
      ];
      for (const [label, fill] of pairs)
        expect(
          contrastRatio(hex(label), hex(fill)),
          `${label} on ${fill}`,
        ).toBeGreaterThanOrEqual(4.5);
      expect(hex("background")).toBe(palette.background);

      // A flowchart edge label sits on its background (opacity 0.5) over the
      // page or a subgraph's fill. Not `lineColor`: the edge's thin stroke
      // under the rect crosses a sliver of the label, never the ground of its
      // text.
      for (const base of ["background", "clusterBkg"].map(hex)) {
        const ground = over(hex("edgeLabelBackground"), 0.5, base);
        expect(
          contrastRatio(hex("nodeTextColor"), ground),
          `nodeTextColor on edgeLabelBackground over ${base}`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      // Labels beside a bar, and section titles, sit on a section band
      // (opacity 0.2) over the page or an excluded-day column.
      const bases = ["background", "excludeBkgColor"].map(hex);
      const grounds = bases.flatMap((base) => [
        base,
        ...["sectionBkgColor", "sectionBkgColor2", "altSectionBkgColor"].map(
          (band) => over(hex(band), 0.2, base),
        ),
      ]);
      for (const label of [
        "taskTextOutsideColor",
        "taskTextDarkColor",
        "taskTextClickableColor",
        "titleColor",
        "textColor",
      ])
        for (const ground of grounds)
          expect(
            contrastRatio(hex(label), ground),
            `${label} on ${ground}`,
          ).toBeGreaterThanOrEqual(4.5);

      // Active and active-critical bars differ from normal and critical ones
      // (and from done ones) by fill alone, since critical and active-critical
      // share a border.
      const fillPairs: [string, string][] = [
        ["activeTaskBkgColor", "taskBkgColor"],
        ["activeTaskBkgColor", "critBkgColor"],
        ["activeTaskBkgColor", "doneTaskBkgColor"],
        ["doneTaskBkgColor", "taskBkgColor"],
      ];
      for (const [a, b] of fillPairs)
        expect(
          contrastRatio(hex(a), hex(b)),
          `${a} against ${b}`,
        ).toBeGreaterThanOrEqual(1.05);

      // Cynefin labels on its domains (opacity 0.4) and on the confusion
      // area (opacity 0.5) over them; a Wardley evolved label on the page.
      const cynefin = vars.cynefin as Record<string, string>;
      const domains = [
        "complexBg",
        "complicatedBg",
        "chaoticBg",
        "clearBg",
      ].map((key) => over(cynefin[key], 0.4, palette.background));
      const cynefinGrounds = [palette.background, ...domains].flatMap(
        (ground) => [ground, over(cynefin.confusionBg, 0.5, ground)],
      );
      for (const label of [cynefin.textColor, cynefin.labelColor])
        for (const ground of cynefinGrounds)
          expect(
            contrastRatio(label, ground),
            `cynefin ${label} on ${ground}`,
          ).toBeGreaterThanOrEqual(4.5);
      const wardley = vars.wardley as Record<string, string>;
      expect(
        contrastRatio(wardley.evolutionStroke, palette.background),
      ).toBeGreaterThanOrEqual(4.5);
    },
  );
});

/** `top` at `alpha` over `under`, composited in sRGB as the page paints it. */
function over(top: string, alpha: number, under: string): string {
  const channels = (color: string) => {
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error(`not hex: ${color}`);
    return [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16));
  };
  const [a, b] = [channels(top), channels(under)];
  return `#${a
    .map((c, i) =>
      Math.round(c * alpha + b[i] * (1 - alpha))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}
