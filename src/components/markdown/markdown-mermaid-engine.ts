/**
 * The one module that names the `mermaid` package. Diagram text is untrusted
 * (anyone's comment) and the webview has no CSP, so mermaid only ever lays a
 * diagram out in a hidden mount and hands back its SVG string; the page shows
 * that string as an image (markdown-mermaid-svg.ts), never as live SVG.
 */
import type { Mermaid, MermaidConfig } from "mermaid";
import type { MermaidPalette } from "./markdown-mermaid-palette";

/** System fonts only: an SVG drawn as an image can't load the app's webfont. */
export const MERMAID_FONT_STACK =
  'ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", Menlo, monospace';

/**
 * Config keys a diagram's own `init` directive or frontmatter may not set.
 * mermaid deletes every listed key from a directive at any depth, and merges
 * this list with its own defaults (the first six). The rest lock HTML labels and
 * their cleaning, raw CSS into the live `<style>` mermaid writes while it lays
 * out, whole-theme or layout swaps (a directive palette assumes a page
 * background the image doesn't paint), URL-shaped output, and predictable ids.
 */
export const MERMAID_SECURE_KEYS: readonly string[] = [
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

/** Mermaid's numbered variables: `<prefix><first>` onward, one per value. */
const numbered = (prefix: string, first: number, values: readonly string[]) =>
  Object.fromEntries(
    values.map((value, i) => [`${prefix}${i + first}`, value]),
  );

/** Exactly what `initialize` is sent for a palette. `layout` is left to
 *  mermaid's default. */
export function mermaidSiteConfig(palette: MermaidPalette): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    // Some renderers read the top-level key only, so it is set on both levels.
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    theme: "base",
    look: "classic",
    fontFamily: MERMAID_FONT_STACK,
    secure: [...MERMAID_SECURE_KEYS],
    themeVariables: {
      background: palette.background,
      edgeLabelBackground: palette.background,
      primaryColor: palette.card,
      mainBkg: palette.card,
      nodeBkg: palette.card,
      primaryTextColor: palette.foreground,
      secondaryTextColor: palette.foreground,
      tertiaryTextColor: palette.foreground,
      textColor: palette.foreground,
      nodeTextColor: palette.foreground,
      titleColor: palette.foreground,
      noteTextColor: palette.foreground,
      // A subgraph's border clears 3:1 against the page and its own fill in
      // every theme; the `border` token doesn't.
      primaryBorderColor: palette.mutedForeground,
      nodeBorder: palette.mutedForeground,
      lineColor: palette.mutedForeground,
      arrowheadColor: palette.mutedForeground,
      defaultLinkColor: palette.mutedForeground,
      noteBorderColor: palette.mutedForeground,
      clusterBorder: palette.mutedForeground,
      secondaryColor: palette.muted,
      tertiaryColor: palette.muted,
      clusterBkg: palette.muted,
      noteBkgColor: palette.muted,
      secondaryBorderColor: palette.border,
      tertiaryBorderColor: palette.border,
      border2: palette.border,
      darkMode: palette.dark,
      // The body's own text size, so a diagram at natural size reads with it.
      fontSize: "12px",
      // Pie slices and the shared scale (mindmap, timeline, kanban, treemap).
      // Mermaid derives the scale's inverse and peer colors from a darkened
      // copy of each override, so they are set here too. Slices are opaque so
      // the label contrast measured on a scale color is the one painted.
      ...numbered("pie", 1, palette.scale),
      pieOpacity: "1",
      pieSectionTextColor: palette.pieLabel,
      pieTitleTextColor: palette.foreground,
      pieLegendTextColor: palette.foreground,
      pieStrokeColor: palette.mutedForeground,
      pieOuterStrokeColor: palette.mutedForeground,
      ...numbered("cScale", 0, palette.scale),
      ...numbered("cScaleLabel", 0, palette.scaleLabels),
      ...numbered("cScaleInv", 0, palette.scaleLabels),
      ...numbered(
        "cScalePeer",
        0,
        palette.scale.map(() => palette.mutedForeground),
      ),
      // Git branches: the commit dots, branch line and name pill take `git<n>`,
      // the pill text `gitBranchLabel<n>`, the highlighted commit's ring
      // `gitInv<n>`, drawn on the page. The mindmap root takes `git0` and
      // `gitBranchLabel0`. All three are set: mermaid derives the text from one
      // shared label color and the ring by inverting each branch color.
      ...numbered("git", 0, palette.scale.slice(0, 8)),
      ...numbered("gitBranchLabel", 0, palette.scaleLabels.slice(0, 8)),
      ...numbered(
        "gitInv",
        0,
        palette.scale.slice(0, 8).map(() => palette.foreground),
      ),
      archEdgeColor: palette.mutedForeground,
      archEdgeArrowColor: palette.mutedForeground,
      archGroupBorderColor: palette.mutedForeground,
    },
  };
}

/**
 * A render id nothing in the document already uses: mermaid looks its nodes up
 * document-wide (`#<id>`, `#d<id>`, `[id="<id>"]`), so a page element holding
 * one of them would be drawn into or removed. Letters, digits and hyphens only,
 * since some of mermaid's selectors are unescaped.
 */
export function newMermaidRenderId(): string {
  for (;;) {
    const id = `m${crypto.randomUUID()}`;
    if (
      !document.getElementById(id) &&
      !document.getElementById(`d${id}`) &&
      !document.getElementById(`i${id}`)
    )
      return id;
  }
}

/** Removes what a render can leave on `<body>` itself: its own temp nodes and
 *  the fixed-id strays two diagram types append there. Direct children only,
 *  since portals and toasts live beside them. */
export function sweepMermaidLeftovers(id: string): void {
  const strays = new Set([`d${id}`, `i${id}`, "cy", "katex-temp"]);
  for (const child of Array.from(document.body.children))
    if (strays.has(child.id)) child.remove();
}

let loading: Promise<Mermaid> | null = null;
let sentKey: string | null = null;
// Calls run one at a time: mermaid's site config is global, and its own queue
// covers `render` only.
let chain: Promise<unknown> = Promise.resolve();

function loadMermaid(palette: MermaidPalette): Promise<Mermaid> {
  // Started once; a failed load stays failed for the session.
  loading ??= import("mermaid").then((mod) => {
    const mermaid = mod.default;
    // Importing mermaid registers a window `load` listener that renders every
    // `.mermaid` element in the page in place unless both of these are off, and
    // a body's raw HTML can carry that class.
    mermaid.startOnLoad = false;
    mermaid.initialize(mermaidSiteConfig(palette));
    sentKey = palette.key;
    return mermaid;
  });
  return loading;
}

/** A task, not a microtask, between renders: a body with many diagrams keeps
 *  the UI thread for one layout at a time. */
const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

async function renderNow(
  source: string,
  palette: MermaidPalette,
): Promise<string> {
  const mermaid = await loadMermaid(palette);
  // The architecture renderer draws into the first `#cy` in the document. Markdown
  // bodies can never carry that id (their sanitizer drops it), so this covers the
  // rest of the page, which is only stripped once: an element gaining the id
  // while mermaid awaits is outside it.
  const hidden = Array.from(document.querySelectorAll('[id="cy"]'));
  for (const el of hidden) el.removeAttribute("id");
  let id: string | null = null;
  let mount: HTMLDivElement | null = null;
  try {
    id = newMermaidRenderId();
    mount = document.createElement("div");
    mount.className = "ph-no-capture";
    mount.setAttribute("aria-hidden", "true");
    mount.setAttribute("inert", "");
    // `all: initial` first: mermaid measures labels here, and the image they end
    // up in inherits none of the page's text styles. Never `display: none`, since
    // mermaid measures with getBBox.
    mount.setAttribute(
      "style",
      [
        "all: initial",
        "display: block",
        "position: fixed",
        "left: -100000px",
        "top: 0",
        "width: 1200px",
        "visibility: hidden",
        "pointer-events: none",
        `font-family: ${MERMAID_FONT_STACK}`,
      ].join("; "),
    );
    document.body.append(mount);
    if (sentKey !== palette.key) {
      mermaid.initialize(mermaidSiteConfig(palette));
      sentKey = palette.key;
    }
    const result = await mermaid.render(id, source, mount);
    return result.svg;
  } finally {
    mount?.remove();
    // Before the restore, so a restored direct child of `<body>` isn't swept as
    // mermaid's own stray.
    if (id !== null) sweepMermaidLeftovers(id);
    for (const el of hidden)
      if (el.isConnected && !el.hasAttribute("id")) el.id = "cy";
  }
}

/** Mermaid's SVG string for `source` drawn in `palette`; rejects on any load,
 *  parse or draw failure. */
export function renderMermaidSvg(
  source: string,
  palette: MermaidPalette,
): Promise<string> {
  const run = chain.then(() => renderNow(source, palette));
  chain = run.then(yieldToEventLoop, yieldToEventLoop);
  return run;
}
