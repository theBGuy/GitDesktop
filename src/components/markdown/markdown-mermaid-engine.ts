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
      // Gantt task labels sit in their bar or beside it on the page, and the
      // in-bar color is shared across task states, so every bar takes a
      // neutral fill the foreground reads on; the scale's primary and
      // destructive hues mark active and critical on the border. Critical and
      // active-critical bars share a border, so active, done and the rest
      // take three different neutrals (`card` matches the page in light,
      // `border` matches `muted` in the dark themes).
      taskBkgColor: palette.card,
      activeTaskBkgColor: palette.muted,
      doneTaskBkgColor: palette.dark ? palette.background : palette.border,
      critBkgColor: palette.card,
      // Labels beside a bar sit on a translucent section band over the page
      // or an excluded-day column.
      excludeBkgColor: palette.muted,
      altSectionBkgColor: palette.background,
      activeTaskBorderColor: palette.scale[0],
      doneTaskBorderColor: palette.mutedForeground,
      critBorderColor: palette.scale[5],
      taskTextColor: palette.foreground,
      taskTextDarkColor: palette.foreground,
      taskTextOutsideColor: palette.foreground,
      taskTextClickableColor: palette.foreground,
      vertLineColor: palette.mutedForeground,
      // A sequence number is drawn on a dot in the signal color.
      sequenceNumberColor: palette.background,
      // Text drawn on or in these: cynefin labels on translucent domain fills,
      // a Wardley map's evolved-component labels on the page, radar labels
      // over the rings.
      cynefin: {
        complexBg: palette.muted,
        complicatedBg: palette.card,
        chaoticBg: palette.card,
        clearBg: palette.muted,
        confusionBg: palette.background,
      },
      wardleyEvolutionColor: palette.mutedForeground,
      wardley: { evolutionStroke: palette.mutedForeground },
      radar: { graticuleColor: palette.border },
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

/** Removes what a render can leave on `<body>` itself: its own temp nodes, the
 *  fixed-id strays two diagram types append there, and any new `<svg>` (text
 *  measurement appends an id-less one and removes it only when it measured).
 *  Direct children only, since portals and toasts live beside them; those root
 *  in HTML elements, so a new `<svg>` there is mermaid's. An element that was a
 *  direct child of `<body>` before the render (in `before`) is kept, whatever
 *  its id. */
export function sweepMermaidLeftovers(
  id: string,
  before: ReadonlySet<Element>,
): void {
  const strays = new Set([`d${id}`, `i${id}`, "cy", "katex-temp"]);
  for (const child of Array.from(document.body.children))
    if (
      !before.has(child) &&
      (strays.has(child.id) || child.localName === "svg")
    )
      child.remove();
}

/** How long a render may wait before its request is answered as timed out
 *  (provisionally failed); the render itself goes on, and later requests are
 *  refused until it settles. A bound on a render held by an await that never
 *  settles, not a CPU budget. A timer can't
 *  interrupt synchronous layout (mermaid's own size caps bound that), so it
 *  fires only while the render waits on the event loop; a render that finishes
 *  without waiting on a task is accepted however long its layout took. */
export const MERMAID_RENDER_BOUND_MS = 10_000;

let loading: Promise<Mermaid> | null = null;
let sentKey: string | null = null;
// Calls run one at a time: mermaid's site config is global, and its own queue
// covers `render` only.
let chain: Promise<unknown> = Promise.resolve();
// A render past its bound that hasn't settled. mermaid's own queue holds every
// later `render` behind it, so requests fail at once until it settles.
let stuck: Promise<string> | null = null;

// How many renders past their bound have settled, and who hears of each.
let recoveries = 0;
const recoveryListeners = new Set<() => void>();

/** A request refused unrun because an earlier render is past its bound: says
 *  nothing about its own source, so callers keep it out of any verdict cache. */
export class MermaidBusyError extends Error {
  constructor() {
    super("An earlier diagram is still drawing");
    this.name = "MermaidBusyError";
  }
}

/** A render past its bound. `late` is that render itself, whose eventual
 *  answer is a real one about the source. */
export class MermaidTimeoutError extends Error {
  readonly late: Promise<string>;
  constructor(late: Promise<string>) {
    super("Diagram took too long to draw");
    this.name = "MermaidTimeoutError";
    this.late = late;
  }
}

/** Calls `listener` a task after each render past its bound has finished and
 *  cleaned up, the earliest a refused or timed-out diagram can draw. By then
 *  another render may already be under way. Returns the unsubscribe. */
export function onMermaidRecovered(listener: () => void): () => void {
  recoveryListeners.add(listener);
  return () => {
    recoveryListeners.delete(listener);
  };
}

/** How many renders past their bound have settled, as `onMermaidRecovered`
 *  last announced. */
export const mermaidRecoveries = (): number => recoveries;

const NO_IMAGES = "Diagram images are not loaded";

/**
 * Stands in for `Image` while mermaid lays out. Its image shape sets the author's
 * URL and awaits `decode()` in the same task, and the request alone can carry data
 * out. So `decode()` rejects at once, which fails the render, and an address set
 * through `src` waits a microtask and is never requested once `decode()` was
 * called. Every caller still gets a real, working image (Base UI's avatar builds
 * one with `new window.Image()` and waits on its load events), except that its
 * `decode()` rejects for any image built through the page's `Image` while a
 * render runs. It stays until the render itself settles, past its bound too:
 * a late image node must still fail fast, or one unanswered URL keeps the
 * engine stuck. The overrides sit on the instance, since the legacy factory
 * ignores a subclass prototype.
 */
function decodeRefusingImage(original: typeof Image): typeof Image {
  const DecodeRefusingImage = function DecodeRefusingImage(
    ...args: ConstructorParameters<typeof Image>
  ) {
    const image = new original(...args);
    let refused = false;
    // Set, and not handed to the browser yet.
    let waiting: string | null = null;
    image.decode = () => {
      refused = true;
      return Promise.reject(new Error(NO_IMAGES));
    };
    Object.defineProperty(image, "src", {
      configurable: true,
      get: () =>
        waiting ?? Reflect.get(HTMLImageElement.prototype, "src", image),
      set: (url: string) => {
        waiting = url;
        queueMicrotask(() => {
          if (waiting === null) return;
          if (!refused)
            Reflect.set(HTMLImageElement.prototype, "src", waiting, image);
          waiting = null;
        });
      },
    });
    return image;
  };
  DecodeRefusingImage.prototype = original.prototype;
  return DecodeRefusingImage as unknown as typeof Image;
}

/** Installs the stand-in; the returned restore puts the page's `Image` back
 *  only while it still holds this stand-in, so it never undoes a newer value. */
function standInForImage(): () => void {
  const original = globalThis.Image;
  const standIn = decodeRefusingImage(original);
  globalThis.Image = standIn;
  return () => {
    if (globalThis.Image === standIn) globalThis.Image = original;
  };
}

/** CSS that fetches; `url(#…)` points into the diagram itself. */
const CSS_FETCHES = /@import|\burl\((?!["'\s]*#)|\b(?:image-set|image|src)\(/i;

const unescapeCss = (css: string) =>
  css.replace(
    /\\(?:([\da-f]{1,6})\s?|(.))/gi,
    (_, hex: string | undefined, char: string) =>
      hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : char,
  );

/**
 * The same for what mermaid builds in its live mount. A sequence actor's icon is an
 * SVG `<image>` holding the author's address: it stays without one, as a picture drawn
 * as an image never shows it. A class definition's declarations land as written in the
 * diagram's own `<style>`: one that fetches fails the render. `id` and `mount` tell
 * these from any element the page builds meanwhile, which works as ever.
 */
function standInForElements(id: string, mount: Element): () => void {
  const createElement: typeof document.createElement = (
    ...args: Parameters<typeof document.createElement>
  ) => {
    const node = Document.prototype.createElement.apply(document, args);
    if (node.localName === "style")
      Object.defineProperty(node, "innerHTML", {
        configurable: true,
        get: () => Reflect.get(Element.prototype, "innerHTML", node),
        set: (css: string) => {
          if (css.includes(id) && CSS_FETCHES.test(unescapeCss(css)))
            throw new Error(NO_IMAGES);
          Reflect.set(Element.prototype, "innerHTML", css, node);
        },
      });
    return node;
  };
  const createElementNS = (space: string | null, name: string) => {
    const node = Document.prototype.createElementNS.call(document, space, name);
    if (node.localName !== "image") return node;
    const fetches = (attribute: string, value: string) =>
      /\bhref$/i.test(attribute) &&
      !/^data:/i.test(value) &&
      mount.contains(node);
    node.setAttribute = (attribute, value) => {
      if (!fetches(attribute, value))
        Element.prototype.setAttribute.call(node, attribute, value);
    };
    node.setAttributeNS = (
      of: string | null,
      attribute: string,
      value: string,
    ) => {
      if (!fetches(attribute, value))
        Element.prototype.setAttributeNS.call(node, of, attribute, value);
    };
    return node;
  };
  // Own properties, in front of the document's methods for as long as they stay.
  const standIns = { createElement, createElementNS };
  Object.assign(document, standIns);
  return () => {
    for (const [name, standIn] of Object.entries(standIns))
      if (Reflect.get(document, name) === standIn)
        Reflect.deleteProperty(document, name);
  };
}

function loadMermaid(palette: MermaidPalette): Promise<Mermaid> {
  // Started once; a failed load stays failed for the session.
  loading ??= import("mermaid").then((mod) => {
    const mermaid = mod.default;
    // Importing mermaid registers a window `load` listener that renders every
    // `.mermaid` element in the page in place when both of these are on.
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
  if (stuck) throw new MermaidBusyError();
  const mermaid = await loadMermaid(palette);
  const drawing = draw(mermaid, source, palette);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stuck = drawing;
      const settled = () => {
        if (stuck === drawing) stuck = null;
        // A task later, so whatever answers the late render's own promise
        // (the warm cache) has run before anyone asks again.
        setTimeout(() => {
          recoveries += 1;
          for (const listener of Array.from(recoveryListeners)) listener();
        }, 0);
      };
      drawing.then(settled, settled);
      reject(new MermaidTimeoutError(drawing));
    }, MERMAID_RENDER_BOUND_MS);
  });
  try {
    return await Promise.race([drawing, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** One render in a hidden mount. When the render itself settles, which may be
 *  after its bound, the mount is removed, strays are swept, and the `cy` ids,
 *  the page's `Image` and its element factories are put back. */
async function draw(
  mermaid: Mermaid,
  source: string,
  palette: MermaidPalette,
): Promise<string> {
  // The architecture renderer draws into the first `#cy` in the document. Markdown
  // bodies can never carry that id (their sanitizer prefixes it), so this covers the
  // rest of the page, which is only stripped once: an element gaining the id
  // while mermaid awaits is outside it.
  const hidden = Array.from(document.querySelectorAll('[id="cy"]'));
  for (const el of hidden) el.removeAttribute("id");
  const before = new Set<Element>(document.body.children);
  let id: string | null = null;
  let mount: HTMLDivElement | null = null;
  let restoreElements: (() => void) | null = null;
  const restoreImage = standInForImage();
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
    restoreElements = standInForElements(id, mount);
    if (sentKey !== palette.key) {
      mermaid.initialize(mermaidSiteConfig(palette));
      sentKey = palette.key;
    }
    const result = await mermaid.render(id, source, mount);
    return result.svg;
  } finally {
    restoreImage();
    restoreElements?.();
    mount?.remove();
    if (id !== null) sweepMermaidLeftovers(id, before);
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
