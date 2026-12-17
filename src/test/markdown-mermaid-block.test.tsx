import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { MERMAID_MAX_SOURCE_CHARS } from "@/components/markdown/markdown-mermaid";
import { renderMermaidSvg } from "@/components/markdown/markdown-mermaid-engine";
import {
  deferred,
  diagramsIn,
  fence,
  flowchart,
  flush,
  installPalette,
  MERMAID_SVG,
  renderWithClient,
  settle,
} from "./markdown-mermaid-fixtures";

vi.mock("@/components/markdown/markdown-mermaid-engine", async (orig) => ({
  ...(await orig<
    typeof import("@/components/markdown/markdown-mermaid-engine")
  >()),
  renderMermaidSvg: vi.fn(),
}));

const engine = vi.mocked(renderMermaidSvg);
let removePalette: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  removePalette = installPalette();
  engine.mockReset();
  engine.mockResolvedValue(MERMAID_SVG);
});
afterEach(() => {
  cleanup();
  removePalette();
  document.documentElement.className = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let seq = 0;
/** A source no other test uses: the render layer's maps are module state. */
const fresh = () => flowchart(`K${++seq}`);

const NOTE = "Diagram · couldn't be drawn";
const bodyOf = (root: ParentNode) =>
  root.querySelector(".markdown-body") as HTMLElement;
const buttonsIn = (root: ParentNode) =>
  Array.from(
    root.querySelectorAll<HTMLButtonElement>("[data-mermaid-block] > button"),
  );
const notesIn = (root: ParentNode) =>
  Array.from(root.querySelectorAll("[data-mermaid-note]"));
const sourcePre = (root: ParentNode) =>
  root.querySelector("pre[data-mermaid-source]");

/** Gives a diagram a natural size and fires its load, so the body's marking
 *  effect makes it a viewer image. */
function loadAsViewerImage(img: HTMLImageElement) {
  Object.defineProperty(img, "naturalWidth", { value: 120 });
  Object.defineProperty(img, "naturalHeight", { value: 60 });
  fireEvent.load(img);
}

/** Expects the failed state: the parse output, the note under it, no image
 *  and no control. */
function expectFailed(root: ParentNode) {
  const pre = sourcePre(root);
  expect(pre).not.toBeNull();
  const notes = notesIn(root);
  expect(notes).toHaveLength(1);
  expect(pre?.nextElementSibling).toBe(notes[0]);
  expect(notes[0].textContent).toBe(NOTE);
  expect(notes[0].querySelector("svg")?.getAttribute("aria-hidden")).toBe(
    "true",
  );
  expect(root.querySelector("[data-mermaid-block]")).toBeNull();
  expect(diagramsIn(root)).toHaveLength(0);
  expect(buttonsIn(root)).toHaveLength(0);
}

describe("the view switch", () => {
  it("swaps the diagram for its source on the same button, across a re-parse", async () => {
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    const block = view.container.querySelector(
      "[data-mermaid-block]",
    ) as HTMLElement;
    const [img] = diagramsIn(view.container);
    const [button] = buttonsIn(view.container);
    expect(button.textContent).toBe("Show source");
    expect(button.type).toBe("button");
    expect(button.hasAttribute("tabindex")).toBe(false);
    expect(button.hasAttribute("role")).toBe(false);
    expect(img.compareDocumentPosition(button)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(sourcePre(view.container)).toBeNull();

    button.focus();
    fireEvent.click(button);
    expect(button.textContent).toBe("Show diagram");
    expect(buttonsIn(view.container)).toEqual([button]);
    expect(document.activeElement).toBe(button);
    expect(view.container.querySelector("img")).toBeNull();
    const pre = sourcePre(view.container);
    expect(pre?.parentElement).toBe(block);
    expect(pre?.textContent).toBe(`${source}\n`);

    view.rerender(<Markdown>{`Intro.\n\n${fence(source)}`}</Markdown>);
    expect(buttonsIn(view.container)).toEqual([button]);
    expect(button.textContent).toBe("Show diagram");
    expect(view.container.querySelector("img")).toBeNull();
    expect(sourcePre(view.container)?.parentElement).toBe(block);

    fireEvent.click(button);
    expect(button.textContent).toBe("Show source");
    expect(diagramsIn(view.container)).toEqual([img]);
    expect(sourcePre(view.container)).toBeNull();
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("puts the diagram ahead of the button in tab order", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const [button] = buttonsIn(view.container);
    loadAsViewerImage(img);
    expect(img.tabIndex).toBe(0);
    expect(button.tabIndex).toBe(0);
    const stops = Array.from(
      bodyOf(view.container).querySelectorAll<HTMLElement>("img, button"),
    );
    expect(stops).toEqual([img, button]);
  });
});

describe("the failed state", () => {
  it.each([
    ["a rejected render", () => engine.mockRejectedValue(new Error("bad"))],
    ["a result that is no image", () => engine.mockResolvedValue("<p>no</p>")],
  ])("shows the source and the note after %s", async (_, arrange) => {
    arrange();
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);
    expectFailed(view.container);
  });

  it("shows the source and the note for an over-long source", async () => {
    const long = `graph TD\n%%${"x".repeat(MERMAID_MAX_SOURCE_CHARS)}`;
    const view = renderWithClient(<Markdown>{fence(long)}</Markdown>);
    await settle();
    expect(engine).not.toHaveBeenCalled();
    expectFailed(view.container);
  });

  it("shows the source and the note while a hued token is no oklch color", async () => {
    const style = document.createElement("style");
    style.textContent = ".unreadable { --merged: #ff0000; }";
    document.head.append(style);
    document.documentElement.className = "unreadable";
    try {
      const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
      await settle();
      expect(engine).not.toHaveBeenCalled();
      expectFailed(view.container);
      expect(view.container.querySelector("img")).toBeNull();
    } finally {
      style.remove();
    }
  });

  it("keeps the note across a re-parse, once", async () => {
    engine.mockRejectedValue(new Error("bad"));
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    view.rerender(<Markdown>{`Intro.\n\n${fence(source)}`}</Markdown>);
    expectFailed(view.container);
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("turns an image that fails to decode into the failed state", async () => {
    const source = fresh();
    const view = renderWithClient(
      <>
        <Markdown className="one">{fence(source)}</Markdown>
        <Markdown className="two">{fence(source)}</Markdown>
      </>,
    );
    await settle();
    const one = view.container.querySelector(".one") as HTMLElement;
    const two = view.container.querySelector(".two") as HTMLElement;
    const [kept] = diagramsIn(two);
    const [img] = diagramsIn(one);
    img.dispatchEvent(new Event("error"));
    await flush();
    expectFailed(one);
    expect(engine).toHaveBeenCalledTimes(1);
    // The other body learns only from its own image.
    expect(diagramsIn(two)).toEqual([kept]);

    const later = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    expectFailed(later.container);
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);

    kept.dispatchEvent(new Event("error"));
    await flush();
    expectFailed(two);
  });

  it("lands a focused diagram replaced by a failed verdict on the body", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    loadAsViewerImage(img);
    img.focus();
    expect(document.activeElement).toBe(img);
    engine.mockRejectedValue(new Error("bad"));
    document.documentElement.className = "dark";
    await flush();
    expect(engine).toHaveBeenCalledTimes(2);
    expectFailed(view.container);
    expect(document.activeElement).toBe(bodyOf(view.container));
  });

  it("shows no note while streaming, over a cached failed verdict too", async () => {
    engine.mockRejectedValue(new Error("bad"));
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    expectFailed(view.container);
    view.rerender(<Markdown streaming>{fence(source)}</Markdown>);
    expect(notesIn(view.container)).toHaveLength(0);
    expect(sourcePre(view.container)).not.toBeNull();

    const other = renderWithClient(
      <Markdown streaming>{fence(source)}</Markdown>,
    );
    await settle();
    expect(notesIn(other.container)).toHaveLength(0);
    expect(engine).toHaveBeenCalledTimes(1);
  });
});

describe("propagation", () => {
  it("keeps the button's click from every ancestor, but not its keys", async () => {
    const onClick = vi.fn();
    const onKeyDown = vi.fn();
    const view = renderWithClient(
      <div onClick={onClick} onKeyDown={onKeyDown}>
        <Markdown>{fence(fresh())}</Markdown>
      </div>,
    );
    await settle();
    const [button] = buttonsIn(view.container);
    fireEvent.click(button);
    expect(button.textContent).toBe("Show diagram");
    expect(onClick).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(button.textContent).toBe("Show source");
    expect(onClick).not.toHaveBeenCalled();

    // Controls: the diagram stops nothing, and the button's keys bubble.
    const [img] = diagramsIn(view.container);
    fireEvent.click(img);
    expect(onClick).toHaveBeenCalledTimes(1);
    button.focus();
    fireEvent.keyDown(button, { key: "Enter" });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });
});

describe("focus across a re-parse", () => {
  const LINK = "[elsewhere](https://example.com/x)";

  async function drawnWithLink() {
    const source = fresh();
    const text = (intro: string) =>
      `${intro} ${LINK}\n\n${fence(source)}\n\nAfter.`;
    const view = renderWithClient(<Markdown>{text("One.")}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const [button] = buttonsIn(view.container);
    loadAsViewerImage(img);
    const reparse = (intro: string) =>
      view.rerender(<Markdown>{text(intro)}</Markdown>);
    return { view, source, img, button, reparse };
  }

  it.each([
    ["the button", false],
    ["the button", true],
    ["the diagram", false],
    ["the diagram", true],
  ])("lands back on %s (focusout dispatched: %s)", async (which, focusout) => {
    const { img, button, reparse } = await drawnWithLink();
    const control = which === "the diagram" ? img : button;
    control.focus();
    expect(document.activeElement).toBe(control);
    // What an engine that reports a removed node's blur would send.
    if (focusout)
      control.dispatchEvent(
        new FocusEvent("focusout", { bubbles: true, relatedTarget: null }),
      );
    reparse("Two.");
    expect(diagramsIn(document)).toEqual([img]);
    expect(document.activeElement).toBe(control);
    expect(img.hasAttribute("data-lightbox")).toBe(true);
  });

  it("stays put when focus moved on to another element", async () => {
    const { view, button, reparse } = await drawnWithLink();
    button.focus();
    const link = bodyOf(view.container).querySelector("a") as HTMLElement;
    link.focus();
    expect(document.activeElement).toBe(link);
    reparse("Two.");
    expect(document.activeElement).not.toBe(button);
  });

  it("never moves focus that sits on another element, record or not", async () => {
    const { button, reparse } = await drawnWithLink();
    const outside = document.createElement("input");
    document.body.append(outside);
    try {
      button.focus();
      // Leaves with no destination, so the record stays set.
      button.blur();
      outside.focus();
      expect(document.activeElement).toBe(outside);
      reparse("Two.");
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("lands nowhere when the focused block's source changed", async () => {
    const { view, button } = await drawnWithLink();
    // The new source is already drawn, so its block has a button to land on.
    const next = fresh();
    const warm = renderWithClient(<Markdown>{fence(next)}</Markdown>);
    await settle();
    warm.unmount();
    button.focus();
    view.rerender(<Markdown>{fence(next)}</Markdown>);
    const buttons = buttonsIn(view.container);
    expect(buttons).toHaveLength(1);
    expect(buttons).not.toContain(button);
    expect(document.activeElement).toBe(document.body);
  });

  it.each(["body text", "an element outside the body"])(
    "forgets the control after a press on %s",
    async (where) => {
      const { view, button, reparse } = await drawnWithLink();
      const outside = document.createElement("div");
      document.body.append(outside);
      try {
        button.focus();
        const target =
          where === "body text"
            ? (bodyOf(view.container).querySelector("p") as HTMLElement)
            : outside;
        target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        reparse("Two.");
        expect(buttonsIn(view.container)).toEqual([button]);
        expect(document.activeElement).not.toBe(button);
      } finally {
        outside.remove();
      }
    },
  );

  it("keeps the record through a press on the recorded control", async () => {
    const { button, reparse } = await drawnWithLink();
    button.focus();
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    reparse("Two.");
    expect(document.activeElement).toBe(button);
  });
});

describe("a settle that lands mid-toggle", () => {
  it("keeps source view while a new palette's drawing is pending", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [button] = buttonsIn(view.container);
    fireEvent.click(button);
    const dark = deferred<string>();
    engine.mockImplementationOnce(() => dark.promise);
    document.documentElement.className = "dark";
    await flush();
    expect(button.textContent).toBe("Show diagram");
    expect(sourcePre(view.container)).not.toBeNull();
    dark.resolve(MERMAID_SVG.replace("123.5 70", "99.5 70.25"));
    await flush();
    expect(button.textContent).toBe("Show diagram");
    expect(view.container.querySelector("img")).toBeNull();
    fireEvent.click(button);
    const [img] = diagramsIn(view.container);
    expect(img.getAttribute("width")).toBe("99.5");
    expect(img.getAttribute("height")).toBe("70.25");
  });

  it("shows plain code while a new palette is pending over a broken image", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    expect(img.getAttribute("width")).toBe("123.5");
    const dark = deferred<string>();
    engine.mockImplementationOnce(() => dark.promise);
    document.documentElement.className = "dark";
    await flush();
    expect(engine).toHaveBeenCalledTimes(2);
    expect(diagramsIn(view.container)).toEqual([img]);

    img.dispatchEvent(new Event("error"));
    await flush();
    expect(sourcePre(view.container)).not.toBeNull();
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    expect(view.container.querySelector("img")).toBeNull();
    expect(notesIn(view.container)).toHaveLength(0);

    dark.resolve(MERMAID_SVG.replace("123.5 70", "99 70"));
    await flush();
    expect(diagramsIn(view.container)).toEqual([img]);
    expect(img.getAttribute("width")).toBe("99");
    expect(sourcePre(view.container)).toBeNull();
    expect(notesIn(view.container)).toHaveLength(0);
  });
});

// jsdom lays nothing out: these pin the attribute-only sizing, the stylesheet
// that keeps natural size and scrolls the frame, and the keys over stubbed
// overflow. That the frame (not the page) scrolls, its padding at full scroll
// and focus without a page jump are a browser's to show.
describe("a diagram wider than the body", () => {
  const WIDE_SVG = MERMAID_SVG.replace("123.5 70", "5476 73");

  it("sizes the drawing by its attributes alone, never inline", async () => {
    engine.mockResolvedValue(WIDE_SVG);
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    expect(img.getAttribute("width")).toBe("5476");
    expect(img.getAttribute("height")).toBe("73");
    expect(img.style.minWidth).toBe("");
    expect(img.style.maxWidth).toBe("");
    expect(img.getAttribute("style")).toBeNull();
    expect(img.parentElement?.hasAttribute("data-mermaid-frame")).toBe(true);
  });

  it("draws at natural size and scrolls the frame in the stylesheet", () => {
    const css = readFileSync(
      join(
        process.cwd(),
        "src",
        "components",
        "markdown",
        "markdown-mermaid.css",
      ),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const rule = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect(start, selector).toBeGreaterThanOrEqual(0);
      return css.slice(start, css.indexOf("}", start));
    };
    const frame = rule(".markdown-body [data-mermaid-frame]");
    expect(frame).toContain("overflow-x: auto;");
    expect(frame).toContain("overflow-y: hidden;");
    expect(frame).not.toContain("justify-content");
    const img = rule(".markdown-body [data-mermaid-frame] > img");
    expect(img).toContain("max-width: none;");
    expect(img).toContain("flex: none;");
    expect(img).toContain("margin: 0 auto;");
    expect(img).not.toMatch(/(?<![\w-])(?:min-)?width:|height:|flex-shrink/);
    // No other rule in the sheet may cap the drawing's width again.
    const imgRules = [
      ...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^}]*)\}/g),
    ].filter(([, selector]) => /\bimg\b/.test(selector));
    expect(imgRules.length).toBeGreaterThan(0);
    for (const [, selector, body] of imgRules)
      for (const [, value] of body.matchAll(/max-width:\s*([^;]+);/g))
        expect(value.trim(), selector).toBe("none");
  });

  /** Gives the frame a scroll box: `scrollWidth` against `clientWidth`. */
  function stubFrame(img: HTMLImageElement, scrollWidth: number) {
    const frame = img.parentElement as HTMLElement;
    let left = 100;
    Object.defineProperty(frame, "scrollWidth", { value: scrollWidth });
    Object.defineProperty(frame, "clientWidth", { value: 600 });
    Object.defineProperty(frame, "scrollLeft", {
      get: () => left,
      set: (value: number) => {
        left = Math.min(scrollWidth - 600, Math.max(0, value));
      },
    });
    return frame;
  }

  it("scrolls an overflowing frame from the focused diagram", async () => {
    engine.mockResolvedValue(WIDE_SVG);
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const frame = stubFrame(img, 3300);
    expect(fireEvent.keyDown(img, { key: "ArrowRight" })).toBe(false);
    expect(frame.scrollLeft).toBe(140);
    expect(fireEvent.keyDown(img, { key: "ArrowLeft" })).toBe(false);
    expect(frame.scrollLeft).toBe(100);
    // Go back's chord and the keys the body owns pass through untouched.
    expect(fireEvent.keyDown(img, { key: "ArrowLeft", altKey: true })).toBe(
      true,
    );
    expect(fireEvent.keyDown(img, { key: "Enter" })).toBe(true);
    expect(frame.scrollLeft).toBe(100);
    expect(img.hasAttribute("tabindex")).toBe(false);
  });

  it("leaves Home and End to the pane's scroll on an overflowing frame", async () => {
    engine.mockResolvedValue(WIDE_SVG);
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const frame = stubFrame(img, 3300);
    for (const key of ["Home", "End"])
      expect(fireEvent.keyDown(img, { key }), key).toBe(true);
    expect(frame.scrollLeft).toBe(100);
  });

  it("leaves every key alone while the frame fits", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const frame = stubFrame(img, 600);
    for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"])
      expect(fireEvent.keyDown(img, { key }), key).toBe(true);
    expect(frame.scrollLeft).toBe(100);
  });
});
