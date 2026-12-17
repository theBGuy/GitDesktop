/**
 * Paints a body's ```` ```mermaid ```` placeholders as diagrams. The parse side
 * (markdown.tsx's code renderer) writes each fence as an ordinary code block
 * carrying `MERMAID_SOURCE_ATTR`; this module swaps an accepted block for an
 * image of its drawing once one exists, and otherwise leaves it as parsed.
 *
 * The attribute authenticates nothing (a body's raw HTML keeps `data-*`), so a
 * placeholder is accepted only in its exact shape, its source is read as text,
 * and every later step keys on nodes this module created, never on an attribute.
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
import { IMAGE_ICON_PATH, IMAGE_ICON_VIEWBOX } from "./markdown-images";
import {
  cachedDiagram,
  cacheFailedDiagram,
  type DiagramVerdict,
  MERMAID_MAX_SOURCE_CHARS,
  MERMAID_SETTLE_MS,
  requestDiagram,
} from "./markdown-mermaid";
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
const REFUSING_ANCESTORS = new Set(["a", "summary", "button", "label"]);

/** A fence's source when `pre` is exactly the parse side's placeholder, else
 *  null. Nothing is read from an attribute value. */
function acceptedSource(pre: Element, root: Element): string | null {
  if (pre.localName !== "pre" || pre.children.length !== 1) return null;
  const code = pre.children[0];
  if (
    code.localName !== "code" ||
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

/** A body's own verdict for a (source, palette): `pending` until it settles,
 *  noting whether this body has asked for the render. */
type Entry = { state: "pending"; asked: boolean } | DiagramVerdict;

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
  /** Whether `element` stands in the document in place of `pre`. */
  shown: boolean;
}

interface Instance {
  /** source -> palette key -> verdict. Only this body writes it; a walk prunes
   *  it to the sources the html shows. */
  verdicts: Map<string, Map<string, Entry>>;
  /** When this body first saw each source text, for its quiet period. */
  firstSeen: Map<string, number>;
  blocks: Map<string, Block>;
  /** This body's own diagram images and buttons, to their block. */
  controls: WeakMap<Element, Block>;
  /** The block control that last held focus, kept across a re-parse that
   *  removes it so the walk can hand focus back. */
  focus: { key: string; control: "diagram" | "button" } | null;
  /** The html object the blocks were walked from. */
  walked: { __html: string } | null;
  /** The `streaming` value the last run saw, so a run can tell the flip. */
  streamed: boolean;
  attached: boolean;
}

const newInstance = (): Instance => ({
  verdicts: new Map(),
  firstSeen: new Map(),
  blocks: new Map(),
  controls: new WeakMap(),
  focus: null,
  walked: null,
  streamed: false,
  attached: false,
});

const NO_SUBSCRIPTION = () => () => undefined;
const NO_PALETTE = () => "";

/** Whether `block` is one this body still shows. */
const isLive = (inst: Instance, block: Block) =>
  inst.blocks.get(block.key) === block;

/** Puts the frame or the `pre` ahead of the button, as the view says. */
function arrange(block: Block) {
  const { element, frame, button, pre } = block;
  if (element === null || frame === null || button === null) return;
  const first: Record<View, Element> = { diagram: frame, source: pre };
  const lead = first[block.view];
  const other = first[OTHER_VIEW[block.view]];
  // The button never moves, so a focused one keeps focus.
  if (other.parentNode === element) other.remove();
  if (lead.parentNode !== element) button.before(lead);
  button.textContent = TOGGLE_LABEL[block.view];
}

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
) {
  const element = document.createElement("div");
  element.setAttribute(MERMAID_BLOCK_ATTR, "");
  const frame = document.createElement("div");
  frame.setAttribute(MERMAID_FRAME_ATTR, "");
  const img = document.createElement("img");
  img.addEventListener("error", () => onImageError(img));
  img.addEventListener("keydown", (e) => scrollFrameByKey(e, frame));
  frame.append(img);
  const button = document.createElement("button");
  button.type = "button";
  // Stopped like CopyIconButton's click, so a host that activates on a click
  // beneath it never sees this one; its keys are left alone.
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!element.isConnected) return;
    block.view = OTHER_VIEW[block.view];
    arrange(block);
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
) {
  removeNote(block);
  if (block.img === null) buildBlock(inst, block, onImageError);
  const img = block.img as HTMLImageElement;
  // Rewriting an unchanged src would decode the image again.
  if (img.getAttribute("src") !== image.src) {
    img.alt = image.title ?? "Diagram";
    // The attribute, never the property: `width` is an unsigned long that
    // truncates a fractional size and writes 0 under 1.
    img.setAttribute("width", String(image.width));
    img.setAttribute("height", String(image.height));
    img.src = image.src;
  }
  block.imageKey = paletteKey;
  if (!block.shown && block.element) {
    block.pre.replaceWith(block.element);
    block.shown = true;
  }
  arrange(block);
}

/** Puts the parse output back where the block was; focus inside the block
 *  lands on `root`. */
function showPlain(
  block: Block,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
) {
  removeNote(block);
  const { element, pre } = block;
  if (!block.shown || element === null) return;
  const focused = element.contains(document.activeElement);
  element.before(pre);
  element.remove();
  block.shown = false;
  if (focused) rescueFocus(root);
}

function showFailed(
  block: Block,
  root: HTMLElement,
  rescueFocus: (home: HTMLElement) => void,
) {
  showPlain(block, root, rescueFocus);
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

/** Hands focus back to the recorded control after a re-parse removed it: only
 *  when focus fell to the document, and the diagram only while the image
 *  viewer's marks make it focusable, else its block's button. */
function landFocus(inst: Instance) {
  const record = inst.focus;
  const active = document.activeElement;
  if (record === null || (active !== null && active !== document.body)) return;
  const block = inst.blocks.get(record.key);
  if (!block) return;
  const { img, button } = block;
  if (
    record.control === "diagram" &&
    img?.isConnected &&
    img.hasAttribute("data-lightbox")
  )
    img.focus({ preventScroll: true });
  else if (button?.isConnected) button.focus({ preventScroll: true });
}

/**
 * Draws this body's mermaid fences. A body without the marker text, or one
 * whose text may still change (`streaming`), subscribes to nothing and starts
 * no load. Each body owns the verdicts it paints from, so a shared cache
 * dropping an entry never sends a shown diagram back to code, and one body's
 * settle wakes only that body.
 */
export function useMermaidBlocks(
  bodyRef: RefObject<HTMLElement | null>,
  htmlProp: { __html: string },
  rescueFocus: (home: HTMLElement) => void,
  streaming: boolean,
): void {
  const hasMarker = htmlProp.__html.includes(MERMAID_SOURCE_ATTR);
  const active = hasMarker && !streaming;
  const paletteKey = useSyncExternalStore(
    active ? mermaidPaletteStore.subscribe : NO_SUBSCRIPTION,
    active ? mermaidPaletteStore.getSnapshot : NO_PALETTE,
  );
  // Bumped once per settle of this body's own renders (and by its quiet-period
  // timer); render reads nothing else from the pipeline.
  const [settles, setSettles] = useState(0);
  // Built on first need, so a body that never held a fence allocates nothing.
  const instanceRef = useRef<Instance | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the palette key and settle count are the intentional repaint triggers; the paint reads the palette live
  useLayoutEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    if (instanceRef.current === null && !hasMarker && !streaming) return;
    const inst = (instanceRef.current ??= newInstance());
    inst.attached = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // An `<Activity>` hide runs this too: it detaches the body and removes
    // nothing, so the replayed setup paints from the map as it then is.
    const cleanup = () => {
      inst.attached = false;
      clearTimeout(timer);
    };
    const flipped = inst.streamed && !streaming;
    inst.streamed = streaming;

    if (streaming || !hasMarker) {
      for (const block of inst.blocks.values())
        showPlain(block, root, rescueFocus);
      inst.blocks.clear();
      inst.walked = null;
      if (!hasMarker) {
        inst.verdicts.clear();
        inst.firstSeen.clear();
      }
      return cleanup;
    }

    const now = Date.now();
    const rewalked = inst.walked !== htmlProp;
    if (rewalked) {
      inst.walked = htmlProp;
      const next = new Map<string, Block>();
      const ordinals = new Map<string, number>();
      for (const pre of root.querySelectorAll(`pre[${MERMAID_SOURCE_ATTR}]`)) {
        const source = acceptedSource(pre, root);
        if (source === null || source.trim() === "") continue;
        const ordinal = ordinals.get(source) ?? 0;
        ordinals.set(source, ordinal + 1);
        const key = `${ordinal}\n${source}`;
        if (!inst.firstSeen.has(source)) inst.firstSeen.set(source, now);
        const old = inst.blocks.get(key);
        if (old === undefined) {
          next.set(key, {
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
            shown: false,
          });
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
        next.set(key, old);
      }
      inst.blocks = next;
      for (const source of inst.firstSeen.keys())
        if (!ordinals.has(source)) {
          inst.firstSeen.delete(source);
          inst.verdicts.delete(source);
        }
    }

    // Read live, never captured at render: the snapshot only schedules this.
    const palette = readMermaidPalette();
    const ask = (source: string, pal: MermaidPalette, entry: Entry) => {
      if (entry.state !== "pending") return;
      entry.asked = true;
      void requestDiagram(source, pal).then((verdict) => {
        const forSource = inst.verdicts.get(source);
        if (forSource?.get(pal.key) !== entry) return;
        forSource.set(pal.key, verdict);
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
      if (!block || !isLive(inst, block) || block.imageKey === null) return;
      const forSource = inst.verdicts.get(block.source);
      if (!forSource) return;
      forSource.set(block.imageKey, { state: "failed" });
      cacheFailedDiagram(block.source, block.imageKey);
      if (inst.attached) setSettles((n) => n + 1);
    };
    for (const block of inst.blocks.values()) {
      const entry = verdictOf(block.source);
      if (entry.state === "drawn" && palette !== null)
        showDiagram(inst, block, entry.image, palette.key, onImageError);
      else if (entry.state === "failed") showFailed(block, root, rescueFocus);
      // Pending keeps the image the block shows unless that image's own key
      // failed (it broke): then plain code, no note, until the current key settles.
      else if (
        block.shown &&
        block.imageKey !== null &&
        inst.verdicts.get(block.source)?.get(block.imageKey)?.state === "failed"
      )
        showPlain(block, root, rescueFocus);
      else removeNote(block);
    }
    if (rewalked) landFocus(inst);
    if (wait !== Number.POSITIVE_INFINITY)
      timer = setTimeout(() => {
        if (inst.attached) setSettles((n) => n + 1);
      }, wait);
    return cleanup;
  }, [htmlProp, paletteKey, settles, streaming]);

  // The focus record: which block control holds focus, so a re-parse that
  // removes it can hand focus back. A `focusout` toward another element or a
  // press outside the recorded controls clears it; a `focusout` with no
  // destination (a removed node's) leaves it.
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
        (block.img?.contains(target) || block.button?.contains(target))
      )
        return;
      clear();
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      const block = target instanceof Element && inst.controls.get(target);
      if (!block || !isLive(inst, block)) return;
      inst.focus = {
        key: block.key,
        control: target === block.img ? "diagram" : "button",
      };
      doc.addEventListener("pointerdown", onPress, true);
    };
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget !== null) clear();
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
