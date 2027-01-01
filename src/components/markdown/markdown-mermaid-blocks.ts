/**
 * Paints a body's ```` ```mermaid ```` placeholders as diagrams. The parse side
 * (markdown.tsx's code renderer) writes each fence as an ordinary code block
 * carrying `MERMAID_SOURCE_ATTR`; this module swaps an accepted block for an
 * image of its drawing once one exists, and otherwise leaves it as parsed.
 *
 * The sanitizer leaves the attribute on that renderer's fences alone, but a
 * body's raw HTML can still wrap one, so a placeholder is accepted only in its
 * exact shape, its source is read as text, and every later step keys on nodes
 * this module created, never on an attribute.
 */
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { isCodeCopyButton } from "./markdown-code-copy";
import { IMAGE_ICON_PATH, IMAGE_ICON_VIEWBOX } from "./markdown-images";
import {
  cachedDiagram,
  cacheFailedDiagram,
  type DiagramVerdict,
  MERMAID_MAX_SOURCE_CHARS,
  MERMAID_SETTLE_MS,
  PROVISIONAL_FAILURE,
  requestDiagram,
} from "./markdown-mermaid";
import {
  mermaidRecoveries,
  onMermaidRecovered,
} from "./markdown-mermaid-engine";
import {
  type MermaidPalette,
  mermaidPaletteStore,
  readMermaidPalette,
} from "./markdown-mermaid-palette";
import type { DiagramImage } from "./markdown-mermaid-svg";

/** Marks a fence the parse side wrote as a diagram candidate. */
export const MERMAID_SOURCE_ATTR = "data-mermaid-source";
/** The `code` class a candidate carries, whatever casing the fence used. */
export const MERMAID_CODE_CLASS = "language-mermaid";
/** The block that stands where a drawn fence's `pre` was. */
export const MERMAID_BLOCK_ATTR = "data-mermaid-block";
/** The frame around a diagram image. */
export const MERMAID_FRAME_ATTR = "data-mermaid-frame";
/** The note under a fence that couldn't be drawn. Never the image caption's
 *  attribute: the image loader walks every caption as an image unit. */
export const MERMAID_NOTE_ATTR = "data-mermaid-note";

const SVG_NS = "http://www.w3.org/2000/svg";

/** How far one ArrowLeft or ArrowRight scrolls an overflowing frame. */
const FRAME_SCROLL_STEP_PX = 40;

type View = "diagram" | "source";
/** The control names the view it switches to. */
const TOGGLE_LABEL: Record<View, string> = {
  diagram: "Show source",
  source: "Show diagram",
};
const OTHER_VIEW: Record<View, View> = { diagram: "source", source: "diagram" };
const NOTE_TEXT = "Diagram · couldn't be drawn";

/** Ancestors that own every click or toggle beneath them, so a fence inside
 *  one stays code. */
const REFUSING_ANCESTORS = new Set(["a", "summary"]);

/** A fence's source when `pre` is exactly the parse side's placeholder, else
 *  null. Nothing is read from an attribute value. */
function acceptedSource(pre: Element, root: Element): string | null {
  if (pre.localName !== "pre") return null;
  const [code, ...others] = pre.children;
  if (
    code?.localName !== "code" ||
    !others.every(isCodeCopyButton) ||
    code.className !== MERMAID_CODE_CLASS ||
    code.children.length !== 0
  )
    return null;
  for (const node of pre.childNodes)
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim())
      return null;
  for (
    let el = pre.parentElement;
    el !== null && el !== root;
    el = el.parentElement
  )
    if (REFUSING_ANCESTORS.has(el.localName)) return null;
  const text = code.textContent ?? "";
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/** A provisional verdict as a body holds it: shown as failed, and dropped
 *  (so asked again) once the engine's recovery count moves past `recoveries`,
 *  the count when it arrived. */
type Held = { state: "failed"; recoveries: number };

/** A body's own verdict for a (source, palette): `pending` until it settles,
 *  noting whether this body has asked for the render. */
type Entry = { state: "pending"; asked: boolean } | DiagramVerdict | Held;

/** One fence of the body, keyed by its source and that source's ordinal. The
 *  object lives as long as its key does, so its nodes and view survive a
 *  re-parse. */
interface Block {
  key: string;
  source: string;
  /** The fence's parse output; in the block only in source view. */
  pre: Element;
  /** Built on the first drawn verdict: `[frame, button]` in diagram view,
   *  `[pre, button]` in source view. */
  element: HTMLDivElement | null;
  frame: HTMLDivElement | null;
  img: HTMLImageElement | null;
  button: HTMLButtonElement | null;
  note: HTMLDivElement | null;
  view: View;
  /** The palette key of the drawing `img` shows, so an image error fails the
   *  key it was showing then. */
  imageKey: string | null;
  /** The drawing `img` shows, so an image error fails only that render. */
  image: DiagramImage | null;
  /** Whether `element` stands in the document in place of `pre`. */
  shown: boolean;
}

/** A block control that can hold focus: "source" is the fence's `code`, which
 *  takes focus while it overflows, and "copy" the copy button beside it. */
type FocusControl = "diagram" | "button" | "source" | "copy";

interface Instance {
  /** source -> palette key -> verdict. Only this body writes it; a walk prunes
   *  it to the sources the html shows. */
  verdicts: Map<string, Map<string, Entry>>;
  /** When this body first saw each source text, for its quiet period. */
  firstSeen: Map<string, number>;
  blocks: Map<string, Block>;
  /** How many fences of each source the last walk found. */
  occurrences: Map<string, number>;
  /** This body's own diagram images, buttons and source nodes, to their
   *  block. */
  controls: WeakMap<Element, Block>;
  /** The block control that last held focus, kept across a re-parse that
   *  removes it so the walk can hand focus back. */
  focus: { key: string; control: FocusControl } | null;
  /** The html object the blocks were walked from. */
  walked: { __html: string } | null;
  /** The `streaming` value the last run saw, so a run can tell the flip. */
  streamed: boolean;
  attached: boolean;
  /** The body's image-viewer marking, as of the last run. */
  markImage: (img: HTMLImageElement) => void;
}

const newInstance = (): Instance => ({
  verdicts: new Map(),
  firstSeen: new Map(),
  blocks: new Map(),
  occurrences: new Map(),
  controls: new WeakMap(),
  focus: null,
  walked: null,
  streamed: false,
  attached: false,
  markImage: () => undefined,
});

const NO_SUBSCRIPTION = () => () => undefined;
const NO_PALETTE = () => "";
const NO_RECOVERIES = () => 0;

/** The source a block key names: the text after the ordinal's newline. */
const sourceOfKey = (key: string) => key.slice(key.indexOf("\n") + 1);

/** Whether `block` is one this body still shows. */
const isLive = (inst: Instance, block: Block) =>
  inst.blocks.get(block.key) === block;

/** Whether `block` stands in the body as a drawing that hasn't broken. */
const showsDrawing = (inst: Instance, block: Block) =>
  block.shown &&
  block.imageKey !== null &&
  inst.verdicts.get(block.source)?.get(block.imageKey)?.state === "drawn";

/** Puts the frame or the `pre` ahead of the button, as the view says; true
 *  when it put the frame back. */
function arrange(block: Block): boolean {
  const { element, frame, button, pre } = block;
  if (element === null || frame === null || button === null) return false;
  const first: Record<View, Element> = { diagram: frame, source: pre };
  const lead = first[block.view];
  const other = first[OTHER_VIEW[block.view]];
  // Removing the other view drops focus held there, since a press need not
  // focus the button (a WebKit mouse click doesn't); the toggle's handler
  // lands it. The button itself never moves.
  if (other.parentNode === element) other.remove();
  const entered = lead.parentNode !== element;
  if (entered) button.before(lead);
  // Written only on a change: find in page recounts on every text mutation.
  const label = TOGGLE_LABEL[block.view];
  if (button.textContent !== label) button.textContent = label;
  return entered && lead === frame;
}

/** Gives a diagram that just came back into the body the marks its load
 *  gives it, when that load already fired: a load that fired while the frame
 *  stood outside the body never reached the body's delegated listener. */
function markIfLoaded(inst: Instance, img: HTMLImageElement) {
  if (img.isConnected && img.complete && img.naturalWidth > 0)
    inst.markImage(img);
}

/** Diagram images this module created, for the body's image viewer. */
const diagramImages = new WeakSet<HTMLImageElement>();

/** Whether `img` is a diagram image this module drew. */
export const isMermaidDiagram = (img: HTMLImageElement) =>
  diagramImages.has(img);

/** Where each key leaves an overflowing frame's scroll, from its current one. */
const FRAME_SCROLL_KEYS: Partial<Record<string, (left: number) => number>> = {
  ArrowLeft: (left) => left - FRAME_SCROLL_STEP_PX,
  ArrowRight: (left) => left + FRAME_SCROLL_STEP_PX,
};

/** Scrolls the frame from the focused diagram, which adds no tab stop of its
 *  own. A frame that fits leaves every key alone; Home and End stay the pane's
 *  scroll, and Enter and Space stay the body's (they open the viewer). */
function scrollFrameByKey(e: KeyboardEvent, frame: HTMLElement) {
  if (hasChordModifier(e)) return;
  const target = FRAME_SCROLL_KEYS[e.key];
  if (!target || frame.scrollWidth <= frame.clientWidth) return;
  e.preventDefault();
  frame.scrollLeft = target(frame.scrollLeft);
}

function buildBlock(
  inst: Instance,
  block: Block,
  onImageError: (img: HTMLImageElement) => void,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
) {
  const element = document.createElement("div");
  element.setAttribute(MERMAID_BLOCK_ATTR, "");
  const frame = document.createElement("div");
  frame.setAttribute(MERMAID_FRAME_ATTR, "");
  // ph-no-capture: the image carries a third-party body's labels in its src and
  // its title and description in attributes, which text masking never reaches;
  // set before the frame enters the document, so replay only sees its box.
  frame.className = "ph-no-capture";
  const img = document.createElement("img");
  img.addEventListener("error", () => onImageError(img));
  img.addEventListener("keydown", (e) => scrollFrameByKey(e, frame));
  frame.append(img);
  diagramImages.add(img);
  const button = document.createElement("button");
  button.type = "button";
  // Stopped like CopyIconButton's click, so a host that activates on a click
  // beneath it never sees this one; its keys are left alone.
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!element.isConnected) return;
    const focused = element.contains(document.activeElement);
    block.view = OTHER_VIEW[block.view];
    if (arrange(block)) markIfLoaded(inst, img);
    if (focused) land(inst, block.key, block, "button", root, rescueFocus);
  });
  element.append(frame, button);
  Object.assign(block, { element, frame, img, button });
  inst.controls.set(img, block);
  inst.controls.set(button, block);
}

function removeNote(block: Block) {
  block.note?.remove();
}

function showDiagram(
  inst: Instance,
  block: Block,
  image: DiagramImage,
  paletteKey: string,
  onImageError: (img: HTMLImageElement) => void,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
) {
  removeNote(block);
  if (block.img === null)
    buildBlock(inst, block, onImageError, root, rescueFocus);
  const img = block.img as HTMLImageElement;
  // Rewriting an unchanged src would decode the image again.
  if (img.getAttribute("src") !== image.src) {
    // The alt is the title, else "Diagram"; the description goes apart, as an
    // attribute (no node for find in page to count, no id to keep unique).
    img.alt = image.title ?? "Diagram";
    if (image.description)
      img.setAttribute("aria-description", image.description);
    else img.removeAttribute("aria-description");
    // The attribute, never the property: `width` is an unsigned long that
    // truncates a fractional size and writes 0 under 1.
    img.setAttribute("width", String(image.width));
    img.setAttribute("height", String(image.height));
    img.src = image.src;
  }
  block.imageKey = paletteKey;
  block.image = image;
  let entered = false;
  // Read before the swap: removing the focused node moves focus to the
  // document before the node leaves it.
  let focused: FocusControl | null = null;
  if (!block.shown && block.element) {
    const active = document.activeElement;
    if (block.pre.contains(active))
      focused = controlOf(block, block.pre, active);
    block.pre.replaceWith(block.element);
    block.shown = true;
    entered = true;
  }
  if (arrange(block) || entered) markIfLoaded(inst, img);
  if (focused) land(inst, block.key, block, focused, root, rescueFocus);
}

/** Whether focus is on nothing or on `<body>`. */
const focusIsLost = () => {
  const active = document.activeElement;
  return active === null || active === document.body;
};

/** Focuses `el` and reports whether it took focus: a connected node can
 *  still refuse it (a `hidden` ancestor, a collapsed disclosure). */
function focusOn(el: Element | null): boolean {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false;
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

/** The live block control `target` is or sits inside below `root`, with its
 *  block. */
function controlAt(
  inst: Instance,
  target: EventTarget | null,
  root: HTMLElement,
): { block: Block; node: Element } | null {
  for (
    let node = target instanceof Element ? target : null;
    node !== null && node !== root;
    node = node.parentElement
  ) {
    const block = inst.controls.get(node);
    if (block) return isLive(inst, block) ? { block, node } : null;
  }
  return null;
}

/** Which of `block`'s controls `el` is, where `held` inside it has the focus;
 *  anything else in the block counts as its button. */
function controlOf(
  block: Block,
  el: Element | null,
  held: EventTarget | null,
): FocusControl {
  if (el === block.img) return "diagram";
  if (el !== block.pre) return "button";
  return held instanceof Element && isCodeCopyButton(held) ? "copy" : "source";
}

/** Where focus that `control` held goes once a mutation removed it, in order:
 *  a source or its copy button to the same of the block's current `pre` while
 *  that stands in the document as code, all but the button to the diagram while
 *  the image viewer's marks make it focusable, then the button. */
function successors(block: Block, control: FocusControl): (Element | null)[] {
  const asCode = !block.shown || block.view === "source";
  const viewerImage = block.img?.hasAttribute("data-lightbox")
    ? block.img
    : null;
  return [
    control === "source" && asCode ? block.pre.querySelector("code") : null,
    control === "copy" && asCode ? block.pre.querySelector("button") : null,
    control === "button" ? null : viewerImage,
    block.button,
  ];
}

/**
 * Lands focus that a mutation of the block under `key` dropped: on the first
 * successor that takes it, else on `root` (alone for a gone `block`). Each step
 * runs only while focus is lost and spends the key's record, so a block with
 * nothing focusable yet never takes focus later. Focus a handler moved keeps
 * its place and retires the record too, since the removed control can't clear
 * it; only focus on a live block control keeps one (its `focusin` wrote it).
 */
function land(
  inst: Instance,
  key: string,
  block: Block | undefined,
  control: FocusControl,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
) {
  const steps = block ? successors(block, control) : [];
  for (const target of [...steps, root]) {
    if (!focusIsLost()) {
      if (
        inst.focus?.key === key &&
        controlAt(inst, document.activeElement, root) === null
      )
        inst.focus = null;
      return;
    }
    if (inst.focus?.key === key) inst.focus = null;
    if (target === root) rescueFocus(root);
    else if (focusOn(target)) return;
  }
}

/** Puts the parse output back where the block was, with no note. */
function showPlain(
  inst: Instance,
  block: Block,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
) {
  removeNote(block);
  restorePre(inst, block, root, rescueFocus);
}

/** Puts the parse output back where the block was, leaving its note where it
 *  stands; focus that was inside the block lands as `land` says. */
function restorePre(
  inst: Instance,
  block: Block,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
) {
  const { element, pre } = block;
  if (!block.shown || element === null) return;
  // Read before the removal, which moves focus to the document first; resolved
  // as `focusin` does.
  const active = document.activeElement;
  const focused = element.contains(active);
  const node = controlAt(inst, active, root)?.node ?? active;
  element.before(pre);
  element.remove();
  block.shown = false;
  if (focused) {
    const control = controlOf(block, node, active);
    land(inst, block.key, block, control, root, rescueFocus);
  }
}

function showFailed(
  inst: Instance,
  block: Block,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
) {
  restorePre(inst, block, root, rescueFocus);
  if (block.note === null) {
    const note = document.createElement("div");
    note.setAttribute(MERMAID_NOTE_ATTR, "");
    const glyph = document.createElementNS(SVG_NS, "svg");
    glyph.setAttribute("viewBox", IMAGE_ICON_VIEWBOX);
    glyph.setAttribute("fill", "currentColor");
    glyph.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", IMAGE_ICON_PATH);
    glyph.append(path);
    const text = document.createElement("span");
    text.textContent = NOTE_TEXT;
    note.append(glyph, text);
    block.note = note;
  }
  if (block.pre.nextSibling !== block.note) block.pre.after(block.note);
}

/** Hands focus back to the recorded control's block after a re-parse removed
 *  the control. A record outlives only a removal of its control (focus that
 *  moved elsewhere ends it, a move to the document once a microtask finds the
 *  control still there), so focus on the document here is focus that removal
 *  dropped. A gone block, or one whose source's count changed in this walk
 *  (`recounted`), lands on `root` and drops the record whatever focus does,
 *  so a returning source never takes focus later. */
function landFocus(
  inst: Instance,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
  recounted: boolean,
) {
  const record = inst.focus;
  if (record === null) return;
  const block = recounted ? undefined : inst.blocks.get(record.key);
  if (!block) inst.focus = null;
  land(inst, record.key, block, record.control, root, rescueFocus);
}

/**
 * Draws this body's mermaid fences. A body without the marker text, or one
 * whose text may still change (`streaming`), subscribes to nothing and starts
 * no load; the second keeps only the drawings it already shows. Each body
 * owns the verdicts it paints from, so a shared cache dropping an entry never
 * sends a shown diagram back to code, and one body's settle wakes only that
 * body; the engine's recovery wakes every active body.
 */
export function useMermaidBlocks(
  bodyRef: RefObject<HTMLElement | null>,
  htmlProp: { __html: string },
  rescueFocus: (home: HTMLElement) => void,
  streaming: boolean,
  markImage: (img: HTMLImageElement) => void,
): void {
  const hasMarker = htmlProp.__html.includes(MERMAID_SOURCE_ATTR);
  const active = hasMarker && !streaming;
  const paletteKey = useSyncExternalStore(
    active ? mermaidPaletteStore.subscribe : NO_SUBSCRIPTION,
    active ? mermaidPaletteStore.getSnapshot : NO_PALETTE,
  );
  // Moves a task after a render past its bound finished and cleaned up, so a
  // body holding a provisional verdict asks again. Another render may already
  // be under way by then; a refusal behind it waits for the next move.
  const recoveries = useSyncExternalStore(
    active ? onMermaidRecovered : NO_SUBSCRIPTION,
    active ? mermaidRecoveries : NO_RECOVERIES,
  );
  // Bumped once per settle of this body's own renders (and by its quiet-period
  // timer); render reads nothing else from the pipeline.
  const [settles, setSettles] = useState(0);
  // Built on first need: a body that never held a fence and never streamed
  // allocates nothing.
  const instanceRef = useRef<Instance | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the palette key, recovery count and settle count are the intentional repaint triggers; the paint reads the palette and the count live
  useLayoutEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    if (instanceRef.current === null && !hasMarker && !streaming) return;
    const inst = (instanceRef.current ??= newInstance());
    inst.attached = true;
    inst.markImage = markImage;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // An `<Activity>` hide runs this too: the body stays in the document and
    // nothing is removed, so the setup replayed on show paints from the map as
    // it then is.
    const cleanup = () => {
      inst.attached = false;
      clearTimeout(timer);
    };
    const flipped = inst.streamed && !streaming;
    inst.streamed = streaming;

    if (!hasMarker) {
      for (const block of inst.blocks.values())
        showPlain(inst, block, root, rescueFocus);
      inst.blocks.clear();
      inst.occurrences.clear();
      inst.walked = null;
      landFocus(inst, root, rescueFocus, false);
      inst.verdicts.clear();
      inst.firstSeen.clear();
      return cleanup;
    }

    const now = Date.now();
    const rewalked = inst.walked !== htmlProp;
    let recounted = false;
    if (rewalked) {
      inst.walked = htmlProp;
      const recordSource = inst.focus && sourceOfKey(inst.focus.key);
      const next = new Map<string, Block>();
      const ordinals = new Map<string, number>();
      for (const pre of root.querySelectorAll(`pre[${MERMAID_SOURCE_ATTR}]`)) {
        const source = acceptedSource(pre, root);
        if (source === null || source.trim() === "") continue;
        const ordinal = ordinals.get(source) ?? 0;
        ordinals.set(source, ordinal + 1);
        // A block follows its ordinal among identical sources, not its fence:
        // an identical fence added or removed above it hands its drawing and
        // view to another fence. Only focus is guarded, by the count rule below.
        const key = `${ordinal}\n${source}`;
        if (!inst.firstSeen.has(source)) inst.firstSeen.set(source, now);
        const old = inst.blocks.get(key);
        if (old === undefined) {
          const block: Block = {
            key,
            source,
            pre,
            element: null,
            frame: null,
            img: null,
            button: null,
            note: null,
            view: "diagram",
            imageKey: null,
            image: null,
            shown: false,
          };
          inst.controls.set(pre, block);
          next.set(key, block);
          continue;
        }
        // Re-attach what this body already built: the same image node (no new
        // decode, its lightbox marks kept) and button stand in for the new
        // placeholder, which becomes the block's source node.
        if (old.shown && old.element) {
          const oldPre = old.pre;
          pre.replaceWith(old.element);
          if (oldPre.parentNode === old.element) oldPre.replaceWith(pre);
        }
        old.pre = pre;
        inst.controls.set(pre, old);
        next.set(key, old);
      }
      inst.blocks = next;
      // A key is the source's ordinal plus the source, so a copy of the focused
      // fence added above it takes its key: the record follows its key only
      // while its source occurs as often as in the last walk, and a copy added
      // or removed, above or below, lands on the body. An insert above plus a
      // delete below of the same source in one re-parse keeps the count and
      // lands on the copy.
      if (recordSource != null)
        recounted =
          ordinals.get(recordSource) !== inst.occurrences.get(recordSource);
      inst.occurrences = ordinals;
      for (const source of inst.firstSeen.keys())
        if (!ordinals.has(source)) {
          inst.firstSeen.delete(source);
          inst.verdicts.delete(source);
        }
    }

    // While the text may still change, a drawing this body already shows stays
    // as long as its fence reads the same; nothing is asked or newly drawn, so
    // a fence still being written never draws.
    if (streaming) {
      for (const block of inst.blocks.values())
        if (!showsDrawing(inst, block))
          showPlain(inst, block, root, rescueFocus);
      if (rewalked) landFocus(inst, root, rescueFocus, recounted);
      return cleanup;
    }

    // Read live, never captured at render: the snapshots only schedule this.
    const palette = readMermaidPalette();
    const recovered = mermaidRecoveries();
    // A provisional verdict from before the last recovery answers nothing any
    // more: dropped, so the source is asked again when it is next painted.
    for (const forSource of inst.verdicts.values())
      for (const [key, entry] of forSource)
        if ("recoveries" in entry && entry.recoveries !== recovered)
          forSource.delete(key);
    const ask = (source: string, pal: MermaidPalette, entry: Entry) => {
      if (entry.state !== "pending") return;
      entry.asked = true;
      void requestDiagram(source, pal).then((verdict) => {
        const forSource = inst.verdicts.get(source);
        if (forSource?.get(pal.key) !== entry) return;
        forSource.set(
          pal.key,
          verdict === PROVISIONAL_FAILURE
            ? { state: "failed", recoveries: mermaidRecoveries() }
            : verdict,
        );
        if (inst.attached) setSettles((n) => n + 1);
      });
    };
    let wait = Number.POSITIVE_INFINITY;
    const verdictOf = (source: string): Entry => {
      if (palette === null) return { state: "failed" };
      let forSource = inst.verdicts.get(source);
      if (!forSource) {
        forSource = new Map();
        inst.verdicts.set(source, forSource);
      }
      let entry = forSource.get(palette.key);
      if (entry === undefined) {
        entry =
          source.length > MERMAID_MAX_SOURCE_CHARS
            ? { state: "failed" }
            : (cachedDiagram(source, palette.key) ?? {
                state: "pending",
                asked: false,
              });
        forSource.set(palette.key, entry);
      }
      if (entry.state === "pending" && !entry.asked) {
        const left = flipped
          ? 0
          : (inst.firstSeen.get(source) ?? now) + MERMAID_SETTLE_MS - now;
        if (left <= 0) ask(source, palette, entry);
        else wait = Math.min(wait, left);
      }
      return entry;
    };

    // Fails the key the image was showing when it errored, read from the node
    // now; a node this body no longer shows reports nothing.
    const onImageError = (img: HTMLImageElement) => {
      const block = inst.controls.get(img);
      if (
        !block ||
        !isLive(inst, block) ||
        block.imageKey === null ||
        block.image === null
      )
        return;
      const forSource = inst.verdicts.get(block.source);
      if (!forSource) return;
      forSource.set(block.imageKey, { state: "failed" });
      cacheFailedDiagram(block.source, block.imageKey, block.image);
      if (inst.attached) setSettles((n) => n + 1);
    };
    for (const block of inst.blocks.values()) {
      const entry = verdictOf(block.source);
      // Untouched by a settle that walked nothing: it already shows this very
      // drawing for this key.
      if (
        !rewalked &&
        entry.state === "drawn" &&
        block.shown &&
        block.image === entry.image &&
        block.imageKey === palette?.key
      )
        continue;
      if (entry.state === "drawn" && palette !== null)
        showDiagram(
          inst,
          block,
          entry.image,
          palette.key,
          onImageError,
          root,
          rescueFocus,
        );
      else if (entry.state === "failed")
        showFailed(inst, block, root, rescueFocus);
      // Pending keeps the image the block shows unless that image's own key
      // failed (it broke): then plain code, no note, until the current key settles.
      else if (
        block.shown &&
        block.imageKey !== null &&
        inst.verdicts.get(block.source)?.get(block.imageKey)?.state === "failed"
      )
        showPlain(inst, block, root, rescueFocus);
      else removeNote(block);
    }
    if (rewalked) landFocus(inst, root, rescueFocus, recounted);
    if (wait !== Number.POSITIVE_INFINITY)
      timer = setTimeout(() => {
        if (inst.attached) setSettles((n) => n + 1);
      }, wait);
    return cleanup;
  }, [htmlProp, paletteKey, recoveries, settles, streaming]);

  // Every commit, not only the paint's: a toggle press reads the marking of
  // the latest render.
  useLayoutEffect(() => {
    if (instanceRef.current) instanceRef.current.markImage = markImage;
  });

  // The focus record: which block control holds focus, so a re-parse that
  // removes it can hand focus back. A `focusout` toward another element, or a
  // press outside the recorded controls, clears it. A `focusout` toward the
  // document clears it only if its node is still in the document a microtask
  // later, so a removal keeps it; the window losing focus, which leaves the
  // control the active element, keeps it too.
  useEffect(() => {
    const root = bodyRef.current;
    if (!hasMarker || !root) return;
    const inst = (instanceRef.current ??= newInstance());
    const doc = root.ownerDocument;
    const clear = () => {
      inst.focus = null;
      doc.removeEventListener("pointerdown", onPress, true);
    };
    const onPress = (e: Event) => {
      const block = inst.focus && inst.blocks.get(inst.focus.key);
      const target = e.target;
      if (
        block &&
        target instanceof Node &&
        (block.img?.contains(target) ||
          block.button?.contains(target) ||
          block.pre.contains(target))
      )
        return;
      clear();
    };
    const onFocusIn = (e: FocusEvent) => {
      const hit = controlAt(inst, e.target, root);
      if (!hit) return;
      const { block, node } = hit;
      inst.focus = {
        key: block.key,
        control: controlOf(block, node, e.target),
      };
      doc.addEventListener("pointerdown", onPress, true);
    };
    const onFocusOut = (e: FocusEvent) => {
      const target = e.target;
      if (e.relatedTarget !== null) {
        clear();
        return;
      }
      // Chromium blurs a focused node it removes while the node is still
      // connected, so the verdict waits for a microtask: a removal by the
      // commit (whose walk reads the record) has happened by then. A newer
      // record, or a press's clear, settles it first. The control the record
      // names is the one whose removal counts.
      if (!(target instanceof Node) || doc.activeElement === target) return;
      const node = controlAt(inst, target, root)?.node ?? target;
      const record = inst.focus;
      queueMicrotask(() => {
        if (inst.focus === record && node.isConnected) clear();
      });
    };
    root.addEventListener("focusin", onFocusIn, true);
    root.addEventListener("focusout", onFocusOut, true);
    return () => {
      root.removeEventListener("focusin", onFocusIn, true);
      root.removeEventListener("focusout", onFocusOut, true);
      clear();
    };
  }, [bodyRef, hasMarker]);
}
