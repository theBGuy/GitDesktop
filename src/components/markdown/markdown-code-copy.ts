/**
 * The copy button of a body's code blocks. The parse side (markdown.tsx's code
 * renderer) marks each block it wrote; this module puts a button into it, beside
 * the `code`, which scrolls on its own so the button never covers it.
 *
 * Anyone can write a body, and its own HTML must not hide a part of what a copy
 * takes. So only a marked block gets a button, whose text the renderer escaped, and
 * only inside plain structure (`showsWhole`); the stylesheet does the rest. What a
 * sideways scroll of the block reaches counts as shown.
 */
import { type RefObject, useLayoutEffect, useRef } from "react";
import { buttonVariants } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";
import { focusIsLost } from "@/lib/focus-lost";
import { cn } from "@/lib/utils";

/** Marks the `pre` of a block the parse side wrote. */
export const CODE_BLOCK_ATTR = "data-code-block";
/** The mark's value on a block without a closing fence, which the end of a text
 *  that still grows may still be writing. */
const OPEN = "open";
/** Marks a fence the parse side wrote as a diagram candidate. */
export const MERMAID_SOURCE_ATTR = "data-mermaid-source";

/** Names the control for assistive tech and the hover tooltip alike. */
const LABEL = "Copy code";
const COPIED = "Code copied";

/** CopyIconButton's look without its fade: a re-parse puts the button in anew,
 *  and a hovered one would start the fade over with every piece of an answer. */
const BUTTON_CLASS = cn(
  buttonVariants({ variant: "ghost", size: "icon-xs" }),
  "text-muted-foreground transition-none",
);

const SVG_NS = "http://www.w3.org/2000/svg";
/** Phosphor's `Copy` icon, regular weight, on its 256-unit viewBox. */
const COPY_ICON_PATH =
  "M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z";

/** Whether `raw`, a code token's source, ends in its closing fence, by marked's
 *  own rule: the opening run again, or a longer one, alone on the last line. */
function isClosed(raw: string): boolean {
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
  if (fence === undefined) return false;
  const text = raw.replace(/\n+$/, "");
  const last = text.lastIndexOf("\n");
  if (last === -1) return false;
  const run = /^ {0,3}(`+|~+)[ \t]*$/.exec(text.slice(last + 1))?.[1];
  return run?.startsWith(fence) ?? false;
}

/** `html`, a block starting with its `<pre`, marked as one of ours. */
export const markCodeBlock = (html: string, raw: string) =>
  `<pre ${CODE_BLOCK_ATTR}="${isClosed(raw) ? "" : OPEN}"${html.slice("<pre".length)}`;

/** A block's code as written, without the line break that ends its last line. */
const codeText = (pre: Element) => (pre.textContent ?? "").replace(/\n$/, "");

/** The tags that may stand around a block with a button: all they do is stack or
 *  indent what they hold. Every other one is refused, since a tag can shrink its
 *  text to nothing (`small` in `small`), color it like the background (`font`),
 *  show a slice of it (`marquee`), lay another block over it (the cells of a
 *  `table`) or own the press (`a`, `summary`). */
const PLAIN_ANCESTORS = new Set(
  "article aside blockquote center dd details div dl dt figcaption figure footer header li main ol section ul".split(
    " ",
  ),
);
/** What a body can put on one of them, whatever the value, that hides what it holds
 *  or keeps presses off it. Nothing in a body opens a `popover`. */
const OUT_OF_REACH = "[aria-hidden], [hidden], [inert], [popover]";

/**
 * Whether a freshly parsed `pre` below `root` shows all its text, to assistive
 * tech as well, and a press in it is its own. The parser reopens a tag the body
 * left open inside our `pre`, attributes (`hidden`) included: ahead of our `code`,
 * or, for a `code`, around it.
 */
function showsWhole(pre: Element, root: Element): boolean {
  const code = pre.firstElementChild;
  if (
    code?.localName !== "code" ||
    code.nextSibling !== null ||
    code.querySelector("code") !== null
  )
    return false;
  for (
    let el = pre.parentElement;
    el !== null && el !== root;
    el = el.parentElement
  ) {
    if (!PLAIN_ANCESTORS.has(el.localName) || el.matches(OUT_OF_REACH))
      return false;
    // A task's item is pulled back over its list's indent: without the list, out
    // of the body.
    if (el.localName === "li" && !el.parentElement?.matches("ul, ol"))
      return false;
  }
  return true;
}

/** The buttons this module made, for a reader that tests a block's shape. */
const copyButtons = new WeakSet<Element>();
export const isCodeCopyButton = (el: Element) => copyButtons.has(el);

/** What a press of `el` copies; null on anything but a copy button in its block. */
export const textCopiedBy = (el: Element): string | null =>
  isCodeCopyButton(el) && el.parentElement ? codeText(el.parentElement) : null;

interface Instance {
  /** The blocks of the last parse that may have a button, in order, whether or
   *  not they stand in the document: a drawn diagram takes its own out. */
  blocks: Element[];
  /** The html object the blocks were read from. */
  walked: { __html: string } | null;
  /** By the block's kind and text and its place among the blocks alike in both, so
   *  a re-parse moves a button, with the focus or the press on it, only between
   *  blocks that copy the same. A diagram is a kind of its own: once drawn, it
   *  takes its block's button out of the document. */
  buttons: Map<string, HTMLButtonElement>;
  /** The button that holds focus, kept while a re-parse takes it out. */
  focused: { button: HTMLButtonElement } | null;
  /** The press under way, and whether a re-parse moved its button meanwhile. */
  press: { button: HTMLButtonElement; moved: boolean } | null;
  /** The button a pointer last went down on, until one goes down again. */
  down: HTMLButtonElement | null;
}

/** Whether `e` happened inside `rect`. */
const isWithin = (rect: DOMRect, e: MouseEvent) =>
  e.clientX >= rect.left &&
  e.clientX < rect.right &&
  e.clientY >= rect.top &&
  e.clientY < rect.bottom;

/** The finger, the mouse or the key that an event is about. */
const sourceOf = (e: PointerEvent | KeyboardEvent) =>
  "key" in e ? e.key : e.pointerId;

/**
 * Finishes a press the browser loses while an answer streams under it. It drops
 * the click once a re-parse has taken the pressed node out of the document, and
 * gives it to another element once the view, following the newest text, has
 * scrolled the button away from a pointer that stood still: a release where the
 * button was pressed is a press of it. `began` is the `pointerdown` or, for
 * Space, the `keydown`, which is no press once the app has prevented it. A touch
 * has no part in this: the browser sends its click after all.
 */
function watchPress(
  inst: Instance,
  button: HTMLButtonElement,
  began: PointerEvent | KeyboardEvent,
) {
  const keydown = "key" in began ? began : null;
  const press = { button, moved: false };
  inst.press = press;
  const doc = button.ownerDocument;
  const pressedAt = button.getBoundingClientRect();
  // The next press of the same pointer ends one whose release was lost, as where
  // another window took it.
  const ends = keydown
    ? ["keyup"]
    : ["pointerup", "pointercancel", "pointerdown"];
  const end = (e: Event) => {
    if (sourceOf(e as typeof began) !== sourceOf(began)) return;
    for (const type of ends) doc.removeEventListener(type, end, true);
    if (inst.press !== press) return;
    inst.press = null;
    if (!e.type.endsWith("up") || keydown?.defaultPrevented) return;
    // Gone with its text, or into a drawn diagram's source.
    if (!button.isConnected) return;
    if (e.target instanceof Node && button.contains(e.target)) {
      // The browser sends this click itself.
      if (!press.moved) return;
    } else if (keydown || !isWithin(pressedAt, e as PointerEvent)) return;
    button.click();
  };
  for (const type of ends) doc.addEventListener(type, end, true);
}

/** CopyIconButton's DOM twin (`src/test/markdown-code-copy.test.tsx` compares the
 *  two): a portal per block would cost every body a second render, and React a
 *  full set of listeners on each block. */
function buildButton(inst: Instance): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = BUTTON_CLASS;
  button.title = LABEL;
  button.setAttribute("aria-label", LABEL);
  const glyph = document.createElementNS(SVG_NS, "svg");
  glyph.setAttribute("viewBox", "0 0 256 256");
  glyph.setAttribute("fill", "currentColor");
  glyph.setAttribute("aria-hidden", "true");
  glyph.setAttribute("class", "size-3.5");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", COPY_ICON_PATH);
  glyph.append(path);
  button.append(glyph);
  button.addEventListener("click", (e) => {
    // A host that activates on a click beneath it never sees this one.
    e.stopPropagation();
    // A finger's click goes to what is under it at its end, which a re-parse can
    // have made another block's button. A mouse's never does, and a key's click,
    // or a script's, has no detail.
    const taps = e.detail > 0 && e.pointerType !== "mouse";
    if (taps && inst.down !== button) return;
    const text = textCopiedBy(button);
    if (text !== null) void copyText(text, COPIED);
  });
  button.addEventListener("pointerdown", (e) => {
    inst.down = button;
    const end = () => {
      if (inst.down === button) inst.down = null;
    };
    // Meets only the next one, like the `focusin` below.
    button.ownerDocument.addEventListener("pointerdown", end, {
      capture: true,
      once: true,
    });
    if (e.button === 0 && e.pointerType === "mouse")
      watchPress(inst, button, e);
  });
  button.addEventListener("keydown", (e) => {
    if (e.key !== " " && e.key !== "Enter") return;
    // A held key is one press. The browser takes each repeat for another: Enter's
    // clicks at once, Space's as it is let go.
    if (e.repeat) e.preventDefault();
    else if (e.key === " ") watchPress(inst, button, e);
  });
  // `focusin`, so the listener it adds meets only the next one: focus that moves
  // on ends the record even where a removed node sends no blur.
  button.addEventListener("focusin", () => {
    const record = { button };
    inst.focused = record;
    const end = () => {
      if (inst.focused === record) inst.focused = null;
    };
    button.ownerDocument.addEventListener("focusin", end, {
      capture: true,
      once: true,
    });
  });
  button.addEventListener("blur", () => {
    // The window losing focus leaves the button the active element.
    if (document.activeElement === button) return;
    // Chromium also blurs a focused node it removes, so the record lasts until
    // the commit that removed it, whose walk reads it, is over.
    const record = inst.focused;
    queueMicrotask(() => {
      if (inst.focused === record) inst.focused = null;
    });
  });
  copyButtons.add(button);
  return button;
}

/** Puts a button into every block that is complete, and takes back the focus a
 *  re-parse dropped: onto the same button, else (it is gone, or its `details` are
 *  closed again) onto `root`. */
function equip(
  inst: Instance,
  root: HTMLElement,
  streaming: boolean,
  rescueFocus: (home: HTMLElement) => void,
) {
  const next = new Map<string, HTMLButtonElement>();
  const seen = new Map<string, number>();
  for (const pre of inst.blocks) {
    if (streaming && pre.getAttribute(CODE_BLOCK_ATTR) === OPEN) continue;
    const text = codeText(pre);
    if (text === "") continue;
    const alike = `${pre.hasAttribute(MERMAID_SOURCE_ATTR)}\n${text}`;
    const nth = seen.get(alike) ?? 0;
    seen.set(alike, nth + 1);
    const key = `${nth}\n${alike}`;
    const button = inst.buttons.get(key) ?? buildButton(inst);
    next.set(key, button);
    if (button.parentNode === pre) continue;
    if (inst.press?.button === button) inst.press.moved = true;
    pre.append(button);
  }
  const inUse = (button: HTMLButtonElement) =>
    button === inst.press?.button || button === inst.focused?.button;
  for (const [key, button] of inst.buttons) {
    if (next.has(key)) continue;
    const isDiagram = button.parentElement?.hasAttribute(MERMAID_SOURCE_ATTR);
    button.remove();
    if (isDiagram || !inUse(button)) continue;
    // One of the blocks alike is gone, and nothing tells which: the last one left
    // copies the same. Not so for diagrams, where that one may be drawn.
    const alike = key.slice(key.indexOf("\n") + 1);
    const last = `${(seen.get(alike) ?? 0) - 1}\n${alike}`;
    const peer = next.get(last);
    if (peer === undefined || inUse(peer)) continue;
    peer.replaceWith(button);
    next.set(last, button);
    if (inst.press?.button === button) inst.press.moved = true;
  }
  inst.buttons = next;

  const held = inst.focused?.button;
  if (held === undefined || document.activeElement === held) return;
  if (focusIsLost()) {
    held.focus({ preventScroll: true });
    if (document.activeElement === held) return;
    rescueFocus(root);
  }
  inst.focused = null;
}

/**
 * Gives this body's code blocks their copy buttons. While its text may still
 * change (`streaming`), a block without its closing fence waits for its own, so
 * a press never copies half of it.
 *
 * Runs ahead of useMermaidBlocks, which moves whole blocks, button included: a
 * new parse has all of them in the document until then.
 */
export function useCodeCopy(
  bodyRef: RefObject<HTMLElement | null>,
  htmlProp: { __html: string },
  streaming: boolean,
  rescueFocus: (home: HTMLElement) => void,
): void {
  const hasBlocks = htmlProp.__html.includes(CODE_BLOCK_ATTR);
  // Built on first need: a body that never held a block allocates nothing.
  const instanceRef = useRef<Instance | null>(null);

  useLayoutEffect(() => {
    const root = bodyRef.current;
    if (!root || (!hasBlocks && instanceRef.current === null)) return;
    const inst = (instanceRef.current ??= {
      blocks: [],
      walked: null,
      buttons: new Map(),
      focused: null,
      press: null,
      down: null,
    });
    if (inst.walked !== htmlProp) {
      inst.walked = htmlProp;
      inst.blocks = Array.from(
        root.querySelectorAll(`pre[${CODE_BLOCK_ATTR}]`),
      ).filter((pre) => showsWhole(pre, root));
    }
    equip(inst, root, streaming, rescueFocus);
  }, [bodyRef, htmlProp, hasBlocks, streaming, rescueFocus]);
}
