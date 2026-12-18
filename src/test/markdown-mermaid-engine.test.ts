import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MERMAID_FONT_STACK,
  MERMAID_SECURE_KEYS,
  mermaidSiteConfig,
  newMermaidRenderId,
  sweepMermaidLeftovers,
} from "@/components/markdown/markdown-mermaid-engine";
import type { MermaidPalette } from "@/components/markdown/markdown-mermaid-palette";

// The engine module is real here; nothing calls renderMermaidSvg, so no
// mermaid code loads.

const PALETTE: MermaidPalette = {
  key: "k",
  dark: true,
  background: "#0a0a0a",
  card: "#171717",
  foreground: "#fafafa",
  muted: "#262626",
  mutedForeground: "#a3a3a3",
  border: "#232323",
  scale: Array.from({ length: 12 }, (_, i) => `#a0a0${(i + 16).toString(16)}`),
  scaleLabels: Array.from({ length: 12 }, (_, i) =>
    i % 2 ? "#0a0a0a" : "#fafafa",
  ),
  pieLabel: "#0b0b0b",
};

const SECURE = [
  "secure",
  "securityLevel",
  "startOnLoad",
  "maxTextSize",
  "suppressErrorRendering",
  "maxEdges",
  "htmlLabels",
  "fontFamily",
  "altFontFamily",
  "themeCSS",
  "themeVariables",
  "theme",
  "look",
  "darkMode",
  "layout",
  "elk",
  "arrowMarkerAbsolute",
  "legacyMathML",
  "forceLegacyMathML",
  "ticketBaseUrl",
  "fontSize",
  "dompurifyConfig",
  "deterministicIds",
  "deterministicIDSeed",
];

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("mermaidSiteConfig", () => {
  it("locks the hardening keys", () => {
    const config = mermaidSiteConfig(PALETTE);
    expect(config).toMatchObject({
      securityLevel: "strict",
      startOnLoad: false,
      suppressErrorRendering: true,
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      theme: "base",
      look: "classic",
      fontFamily: MERMAID_FONT_STACK,
    });
    expect("layout" in config).toBe(false);
    expect(config.themeVariables.fontSize).toBe("12px");
    expect(config.themeVariables.clusterBorder).toBe(PALETTE.mutedForeground);
    expect(config.themeVariables.darkMode).toBe(true);
  });

  it("sends exactly these theme variables", () => {
    const { scale, scaleLabels, mutedForeground: stroke } = PALETTE;
    const each = (prefix: string, first: number, values: string[]) =>
      Object.fromEntries(values.map((v, i) => [`${prefix}${i + first}`, v]));
    expect(mermaidSiteConfig(PALETTE).themeVariables).toEqual({
      background: "#0a0a0a",
      edgeLabelBackground: "#0a0a0a",
      primaryColor: "#171717",
      mainBkg: "#171717",
      nodeBkg: "#171717",
      primaryTextColor: "#fafafa",
      secondaryTextColor: "#fafafa",
      tertiaryTextColor: "#fafafa",
      textColor: "#fafafa",
      nodeTextColor: "#fafafa",
      titleColor: "#fafafa",
      noteTextColor: "#fafafa",
      primaryBorderColor: stroke,
      nodeBorder: stroke,
      lineColor: stroke,
      arrowheadColor: stroke,
      defaultLinkColor: stroke,
      noteBorderColor: stroke,
      clusterBorder: stroke,
      secondaryColor: "#262626",
      tertiaryColor: "#262626",
      clusterBkg: "#262626",
      noteBkgColor: "#262626",
      secondaryBorderColor: "#232323",
      tertiaryBorderColor: "#232323",
      border2: "#232323",
      darkMode: true,
      fontSize: "12px",
      ...each("pie", 1, scale),
      pieOpacity: "1",
      pieSectionTextColor: "#0b0b0b",
      pieTitleTextColor: "#fafafa",
      pieLegendTextColor: "#fafafa",
      pieStrokeColor: stroke,
      pieOuterStrokeColor: stroke,
      ...each("cScale", 0, scale),
      ...each("cScaleLabel", 0, scaleLabels),
      ...each("cScaleInv", 0, scaleLabels),
      ...each("cScalePeer", 0, Array(12).fill(stroke)),
      ...each("git", 0, scale.slice(0, 8)),
      ...each("gitBranchLabel", 0, scaleLabels.slice(0, 8)),
      ...each("gitInv", 0, Array(8).fill("#fafafa")),
      archEdgeColor: stroke,
      archEdgeArrowColor: stroke,
      archGroupBorderColor: stroke,
      taskBkgColor: "#171717",
      activeTaskBkgColor: "#262626",
      doneTaskBkgColor: "#0a0a0a",
      critBkgColor: "#171717",
      excludeBkgColor: "#262626",
      altSectionBkgColor: "#0a0a0a",
      activeTaskBorderColor: scale[0],
      doneTaskBorderColor: stroke,
      critBorderColor: scale[5],
      taskTextColor: "#fafafa",
      taskTextDarkColor: "#fafafa",
      taskTextOutsideColor: "#fafafa",
      taskTextClickableColor: "#fafafa",
      vertLineColor: stroke,
      sequenceNumberColor: "#0a0a0a",
      cynefin: {
        complexBg: "#262626",
        complicatedBg: "#171717",
        chaoticBg: "#171717",
        clearBg: "#262626",
        confusionBg: "#0a0a0a",
      },
      wardleyEvolutionColor: stroke,
      wardley: { evolutionStroke: stroke },
      radar: { graticuleColor: "#232323" },
    });
    const vars = mermaidSiteConfig(PALETTE).themeVariables;
    expect(vars.pie12).toBe(scale[11]);
    expect(vars.cScale11).toBe(scale[11]);
    expect(vars.cScaleLabel11).toBe(scaleLabels[11]);
    expect(vars.git7).toBe(scale[7]);
    expect(vars.gitBranchLabel7).toBe(scaleLabels[7]);
    expect("pie13" in vars || "cScale12" in vars || "pie0" in vars).toBe(false);
    expect("git8" in vars || "gitInv8" in vars).toBe(false);
  });

  it("sends exactly the twenty-four secure names", () => {
    expect(new Set(mermaidSiteConfig(PALETTE).secure)).toEqual(
      new Set(MERMAID_SECURE_KEYS),
    );
    expect(MERMAID_SECURE_KEYS).toHaveLength(SECURE.length);
    expect(new Set(MERMAID_SECURE_KEYS)).toEqual(new Set(SECURE));
  });

  it("names system fonts only", () => {
    expect(MERMAID_FONT_STACK.endsWith("monospace")).toBe(true);
    expect(MERMAID_FONT_STACK).not.toContain("JetBrains");
  });
});

describe("newMermaidRenderId", () => {
  it("is selector-safe and fresh", () => {
    const a = newMermaidRenderId();
    const b = newMermaidRenderId();
    expect(a).toMatch(/^[A-Za-z][A-Za-z0-9-]*$/);
    expect(a).not.toBe(b);
  });

  it.each(["", "d", "i"])(
    "draws again past an element holding the id with prefix %j",
    (prefix) => {
      const taken = "00000000-0000-4000-8000-000000000000";
      const free = "11111111-1111-4111-8111-111111111111";
      vi.spyOn(crypto, "randomUUID")
        .mockReturnValueOnce(taken)
        .mockReturnValueOnce(free);
      const planted = document.createElement("div");
      planted.id = `${prefix}m${taken}`;
      document.body.append(planted);
      expect(newMermaidRenderId()).toBe(`m${free}`);
      expect(planted.isConnected).toBe(true);
    },
  );
});

describe("sweepMermaidLeftovers", () => {
  it("removes only its own direct children of the body", () => {
    const child = (id: string) => {
      const el = document.createElement("div");
      el.id = id;
      return el;
    };
    const host = child("host");
    const nested = child("cy");
    host.append(nested);
    const keep = [host, child("unrelated"), child("cyan"), child("drx-tail")];
    document.body.append(
      child("drx"),
      child("irx"),
      child("cy"),
      child("katex-temp"),
      ...keep,
    );
    sweepMermaidLeftovers("rx", new Set(keep));
    expect(Array.from(document.body.children)).toEqual(keep);
    expect(nested.isConnected).toBe(true);
  });

  it("keeps every child the page had before the render, whatever its id", () => {
    const child = (id: string) => {
      const el = document.createElement("div");
      el.id = id;
      return el;
    };
    const pageOwn = ["katex-temp", "cy", "drx", "irx"].map(child);
    document.body.append(...pageOwn);
    const before = new Set<Element>(document.body.children);
    const stray = child("katex-temp");
    document.body.append(stray);
    sweepMermaidLeftovers("rx", before);
    expect(Array.from(document.body.children)).toEqual(pageOwn);
    expect(stray.isConnected).toBe(false);
  });
});
