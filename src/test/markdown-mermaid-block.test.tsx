import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, screen } from "@testing-library/react";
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
/** A body's own placeholder for `source` carrying a tab stop on its `pre`, its
 *  `code` or both, so the nodes a re-parse makes can take focus in jsdom too. */
const rawFence = (
  source: string,
  tabStops: "pre" | "code" | "both" = "pre",
) => {
  const stop = (on: boolean) => (on ? ' tabindex="0"' : "");
  return `<pre data-mermaid-source${stop(tabStops !== "code")}><code class="language-mermaid"${stop(tabStops !== "pre")}>${source.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}\n</code></pre>`;
};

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

  it("opens a diagram whose load fired while its source showed", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const [button] = buttonsIn(view.container);
    fireEvent.click(button);
    expect(img.isConnected).toBe(false);
    Object.defineProperty(img, "complete", { value: true });
    loadAsViewerImage(img);
    fireEvent.click(button);
    expect(img.isConnected).toBe(true);
    vi.useRealTimers();
    img.focus();
    expect(document.activeElement).toBe(img);
    fireEvent.keyDown(img, { key: "Enter" });
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("rings the button on keyboard focus as the app's Button does", () => {
    const css = readFileSync(
      join(process.cwd(), "src/components/markdown/markdown-mermaid.css"),
      "utf8",
    );
    const rule = css.match(
      /\[data-mermaid-block\] > button:focus-visible \{([^}]*)\}/,
    )?.[1];
    expect(rule?.replace(/\s+/g, " ")).toContain(
      "box-shadow: inset 0 0 0 1px var(--ring), 0 0 0 1px color-mix(in oklab, var(--ring) 50%, transparent);",
    );
    // The ring clears the text by inline padding, which a negative start
    // margin offsets: the text starts 0.125rem in, and the row keeps its height.
    const base = css
      .match(/\[data-mermaid-block\] > button \{([^}]*)\}/)?.[1]
      ?.replace(/\/\*[\s\S]*?\*\//g, "");
    const rem = (prop: string) =>
      new RegExp(`\\s${prop}:\\s*([^;]+);`)
        .exec(base ?? "")?.[1]
        .trim()
        .split(/\s+/)
        .map((v) => (v === "0" ? 0 : Number(v.replace(/rem$/, ""))));
    const [block, inline] = rem("padding") ?? [];
    const [start] = rem("margin-inline-start") ?? [];
    expect(block).toBe(0);
    expect(inline).toBeGreaterThanOrEqual(0.25);
    expect(start + inline).toBe(0.125);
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

  // A WebKit mouse click doesn't focus the button, so focus can sit on the
  // view the press removes; the click here is dispatched without focusing.
  it("lands focus on the button when a press removes the focused diagram", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const [button] = buttonsIn(view.container);
    loadAsViewerImage(img);
    img.focus();
    expect(document.activeElement).toBe(img);
    fireEvent.click(button);
    expect(button.textContent).toBe("Show diagram");
    expect(img.isConnected).toBe(false);
    expect(document.activeElement).toBe(button);
  });
});

describe("a focused diagram that loses its viewer marks", () => {
  /** A focused viewer diagram whose next load reports no size, so the body's
   *  load handler takes its marks off. */
  async function focusedViewerDiagram() {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const size = (px: number) => {
      for (const key of ["naturalWidth", "naturalHeight"])
        Object.defineProperty(img, key, { value: px, configurable: true });
    };
    size(120);
    fireEvent.load(img);
    expect(img.hasAttribute("data-lightbox")).toBe(true);
    img.focus();
    expect(document.activeElement).toBe(img);
    size(0);
    return { view, img };
  }

  it("lands focus on the body", async () => {
    const { view, img } = await focusedViewerDiagram();
    fireEvent.load(img);
    expect(img.hasAttribute("data-lightbox")).toBe(false);
    expect(document.activeElement).toBe(bodyOf(view.container));
  });

  // jsdom keeps focus on an image that loses its tab stop; an engine that
  // blurs it at once runs the blur's handlers inside the removal, which the
  // stub stands in for.
  it("leaves focus a handler moved while the marks came off", async () => {
    const { img } = await focusedViewerDiagram();
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    try {
      const removeAttribute = img.removeAttribute.bind(img);
      vi.spyOn(img, "removeAttribute").mockImplementation((name) => {
        removeAttribute(name);
        if (name === "tabindex") elsewhere.focus();
      });
      fireEvent.load(img);
      expect(img.hasAttribute("data-lightbox")).toBe(false);
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });
});

describe("session replay", () => {
  it("blocks the drawing's frame from before its image has a src or enters the body", async () => {
    const blockedAtSrc: boolean[] = [];
    const desc = Object.getOwnPropertyDescriptor(
      HTMLImageElement.prototype,
      "src",
    ) as PropertyDescriptor;
    vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(
      function (this: HTMLImageElement, value: string) {
        blockedAtSrc.push(
          this.closest("[data-mermaid-frame]")?.classList.contains(
            "ph-no-capture",
          ) ?? false,
        );
        desc.set?.call(this, value);
      },
    );
    const classWrites: MutationRecord[] = [];
    const watch = new MutationObserver((r) => classWrites.push(...r));
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    watch.observe(bodyOf(view.container), {
      attributes: true,
      attributeFilter: ["class"],
      subtree: true,
    });
    await settle();
    classWrites.push(...watch.takeRecords());
    watch.disconnect();
    const [img] = diagramsIn(view.container);
    const frame = img.parentElement as HTMLElement;
    expect(blockedAtSrc).toEqual([true]);
    expect(frame.classList.contains("ph-no-capture")).toBe(true);
    // Never added once the frame stood in the body.
    expect(classWrites.filter((r) => r.target === frame)).toEqual([]);
    // Its box is the drawing's alone: the button and the body stay recorded.
    expect(frame.parentElement?.classList.contains("ph-no-capture")).toBe(
      false,
    );
    expect(bodyOf(view.container).closest(".ph-no-capture")).toBeNull();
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

  // jsdom fires no blur on removal, so the handler's move runs inside the
  // block's own removal.
  it("leaves focus a handler moved while a failed verdict removed the focused block, and forgets the block", async () => {
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    const [button] = buttonsIn(view.container);
    const block = button.parentElement as HTMLElement;
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    try {
      button.focus();
      const remove = block.remove.bind(block);
      const removal = vi.spyOn(block, "remove").mockImplementation(() => {
        remove();
        elsewhere.focus();
      });
      engine.mockRejectedValue(new Error("bad"));
      document.documentElement.className = "dark";
      await flush();
      expectFailed(view.container);
      expect(removal).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(elsewhere);
      // The removed control can't clear its record, so the diverted landing
      // does: focus leaving for the page, then a re-parse, takes none.
      elsewhere.blur();
      expect(document.activeElement).toBe(document.body);
      view.rerender(<Markdown>{`${fence(source)}\n\nMore.`}</Markdown>);
      expectFailed(view.container);
      expect(document.activeElement).toBe(document.body);
    } finally {
      elsewhere.remove();
    }
  });

  it.each(["pre", "code"] as const)(
    "keeps focus on a source in Show source view when a failed verdict puts it back as code, from its %s",
    async (target) => {
      const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
      await settle();
      const [button] = buttonsIn(view.container);
      fireEvent.click(button);
      const pre = sourcePre(view.container) as HTMLElement;
      expect(pre.parentElement).toBe(button.parentElement);
      // An overflowing `pre` takes focus in Chromium; jsdom needs a tab stop.
      // A body's raw HTML can give the inner `code` one as well.
      pre.tabIndex = 0;
      const code = pre.querySelector("code") as HTMLElement;
      code.tabIndex = 0;
      const focused = { pre, code }[target];
      focused.focus();
      expect(document.activeElement).toBe(focused);
      engine.mockRejectedValue(new Error("bad"));
      document.documentElement.className = "dark";
      await flush();
      expectFailed(view.container);
      expect(sourcePre(view.container)).toBe(pre);
      expect(document.activeElement).toBe(pre);
    },
  );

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

describe("a settle elsewhere in the body", () => {
  it("writes no label and moves no note it already placed", async () => {
    const drawn = fresh();
    const broken = fresh();
    const late = fresh();
    const lateRender = deferred<string>();
    engine.mockImplementation((source) => {
      if (source === broken) return Promise.reject(new Error("bad"));
      if (source === late) return lateRender.promise;
      return Promise.resolve(MERMAID_SVG);
    });
    const view = renderWithClient(
      <Markdown>{[drawn, broken, late].map(fence).join("\n\n")}</Markdown>,
    );
    await settle();
    const [button] = buttonsIn(view.container);
    const [note] = notesIn(view.container);
    expect(button.textContent).toBe("Show source");
    const records: MutationRecord[] = [];
    const watch = new MutationObserver((r) => records.push(...r));
    watch.observe(bodyOf(view.container), {
      childList: true,
      characterData: true,
      subtree: true,
    });
    lateRender.resolve(MERMAID_SVG);
    await flush();
    records.push(...watch.takeRecords());
    watch.disconnect();
    expect(diagramsIn(view.container)).toHaveLength(2);
    expect(notesIn(view.container)).toEqual([note]);
    const touched = records.filter(
      (r) =>
        button.contains(r.target) ||
        [...r.removedNodes, ...r.addedNodes].includes(note),
    );
    expect(touched).toEqual([]);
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

  it("lands on the body when the focused block's source changed", async () => {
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
    expect(document.activeElement).toBe(bodyOf(view.container));
  });

  /** Two drawn fences, A then B, with a re-parse that shows `which`. */
  async function twoDrawn() {
    const a = fresh();
    const b = fresh();
    const text = (which: string[]) => which.map(fence).join("\n\nMid.\n\n");
    const view = renderWithClient(<Markdown>{text([a, b])}</Markdown>);
    await settle();
    const show = (which: string[]) =>
      view.rerender(<Markdown>{text(which)}</Markdown>);
    return { view, a, b, show };
  }

  it("lands a removed block's focus on the body while another block stays", async () => {
    const { view, b, show } = await twoDrawn();
    const [buttonA, buttonB] = buttonsIn(view.container);
    buttonA.focus();
    show([b]);
    expect(buttonsIn(view.container)).toEqual([buttonB]);
    expect(document.activeElement).toBe(bodyOf(view.container));
  });

  it("takes no focus for a removed block whose control focus had left for the page", async () => {
    const { view, b, show } = await twoDrawn();
    const [buttonA] = buttonsIn(view.container);
    buttonA.focus();
    buttonA.blur();
    expect(document.activeElement).toBe(document.body);
    // The blur's verdict waits a microtask; the control is still there then.
    await Promise.resolve();
    show([b]);
    expect(document.activeElement).toBe(document.body);
  });

  it("lands focus on the body when the removal itself blurs the control first", async () => {
    const { view, b, show } = await twoDrawn();
    const [buttonA] = buttonsIn(view.container);
    buttonA.focus();
    // Chromium's removal: focus leaves for the page while the control is
    // still connected, then the commit removes it, all in one task.
    buttonA.blur();
    show([b]);
    expect(document.activeElement).toBe(bodyOf(view.container));
  });

  it("forgets a removed block, so its source returning takes no focus", async () => {
    const { view, a, b, show } = await twoDrawn();
    const [buttonA] = buttonsIn(view.container);
    buttonA.focus();
    show([b]);
    const body = bodyOf(view.container);
    expect(document.activeElement).toBe(body);
    // Focus leaves with no destination, which keeps any record that survived.
    body.blur();
    expect(document.activeElement).toBe(document.body);
    show([a, b]);
    expect(buttonsIn(view.container)).toHaveLength(2);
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

  it("keeps the record when a press on the focused button swaps the view", async () => {
    const { button, reparse } = await drawnWithLink();
    button.focus();
    fireEvent.click(button);
    expect(button.textContent).toBe("Show diagram");
    expect(document.activeElement).toBe(button);
    reparse("Two.");
    expect(document.activeElement).toBe(button);
  });

  it("keeps the record through a press on the recorded control", async () => {
    const { button, reparse } = await drawnWithLink();
    button.focus();
    button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    reparse("Two.");
    expect(document.activeElement).toBe(button);
  });

  // jsdom focuses a connected button under a `hidden` ancestor; a browser
  // doesn't, which the stubbed `focus` stands in for.
  it("lands on the body when the control refuses focus", async () => {
    const { view, button, reparse } = await drawnWithLink();
    button.focus();
    vi.spyOn(button, "focus").mockImplementation(() => undefined);
    reparse("Two.");
    expect(document.activeElement).toBe(bodyOf(view.container));
  });

  it("leaves focus that another handler moved during the attempt", async () => {
    const { button, reparse } = await drawnWithLink();
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    try {
      button.focus();
      vi.spyOn(button, "focus").mockImplementation(() => elsewhere.focus());
      reparse("Two.");
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it("leaves focus that another handler moved while the diagram was tried, never trying the button", async () => {
    const { img, button, reparse } = await drawnWithLink();
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    try {
      img.focus();
      expect(document.activeElement).toBe(img);
      vi.spyOn(img, "focus").mockImplementation(() => elsewhere.focus());
      const buttonFocus = vi.spyOn(button, "focus");
      reparse("Two.");
      expect(document.activeElement).toBe(elsewhere);
      expect(buttonFocus).not.toHaveBeenCalled();
    } finally {
      elsewhere.remove();
    }
  });

  it("lands a focused source in Show source view on its replacement", async () => {
    const source = fresh();
    const text = (intro: string) => `${intro}\n\n${rawFence(source)}`;
    const view = renderWithClient(<Markdown>{text("One.")}</Markdown>);
    await settle();
    const [button] = buttonsIn(view.container);
    fireEvent.click(button);
    const pre = sourcePre(view.container) as HTMLElement;
    expect(pre.parentElement).toBe(button.parentElement);
    pre.focus();
    expect(document.activeElement).toBe(pre);
    view.rerender(<Markdown>{text("Two.")}</Markdown>);
    const next = sourcePre(view.container);
    expect(next).not.toBe(pre);
    expect(next?.parentElement).toBe(button.parentElement);
    expect(button.textContent).toBe("Show diagram");
    expect(document.activeElement).toBe(next);
  });

  it("lands on the body when a copy of the focused fence appears above it", async () => {
    const held = deferred<string>();
    engine.mockImplementation(() => held.promise);
    const source = fresh();
    const view = renderWithClient(
      <Markdown>{`Intro.\n\n${rawFence(source)}`}</Markdown>,
    );
    await settle();
    const pre = sourcePre(view.container) as HTMLElement;
    pre.focus();
    expect(document.activeElement).toBe(pre);
    view.rerender(
      <Markdown>{`${rawFence(source)}\n\nIntro.\n\n${rawFence(source)}`}</Markdown>,
    );
    const pres = view.container.querySelectorAll("pre[data-mermaid-source]");
    expect(pres).toHaveLength(2);
    expect(pres[0].getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(bodyOf(view.container));
    held.resolve(MERMAID_SVG);
    await flush();
  });

  it("lands on the body when a copy of the focused fence appears below it, as any change in that source's count does", async () => {
    const held = deferred<string>();
    engine.mockImplementation(() => held.promise);
    const source = fresh();
    const view = renderWithClient(
      <Markdown>{`Intro.\n\n${rawFence(source)}`}</Markdown>,
    );
    await settle();
    const pre = sourcePre(view.container) as HTMLElement;
    pre.focus();
    expect(document.activeElement).toBe(pre);
    view.rerender(
      <Markdown>{`Intro.\n\n${rawFence(source)}\n\nOutro.\n\n${rawFence(source)}`}</Markdown>,
    );
    const pres = view.container.querySelectorAll("pre[data-mermaid-source]");
    expect(pres).toHaveLength(2);
    expect(pres[0].getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(bodyOf(view.container));
    held.resolve(MERMAID_SVG);
    await flush();
  });

  it("lands on the body when a copy of the focused fence appears above it while streaming", async () => {
    const source = fresh();
    const view = renderWithClient(
      <Markdown streaming>{`Intro.\n\n${rawFence(source)}`}</Markdown>,
    );
    const pre = sourcePre(view.container) as HTMLElement;
    pre.focus();
    expect(document.activeElement).toBe(pre);
    view.rerender(
      <Markdown streaming>
        {`${rawFence(source)}\n\nIntro.\n\n${rawFence(source)}`}
      </Markdown>,
    );
    const pres = view.container.querySelectorAll("pre[data-mermaid-source]");
    expect(pres).toHaveLength(2);
    expect(pres[0].getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(bodyOf(view.container));
    expect(engine).not.toHaveBeenCalled();
  });

  it("lands focus on a source's inner code on the replacement source while streaming", async () => {
    const source = fresh();
    const body = rawFence(source, "both");
    const view = renderWithClient(<Markdown streaming>{body}</Markdown>);
    const pre = sourcePre(view.container) as HTMLElement;
    const code = pre.querySelector("code") as HTMLElement;
    expect(code.getAttribute("tabindex")).toBe("0");
    code.focus();
    expect(document.activeElement).toBe(code);
    view.rerender(<Markdown streaming>{`${body}\n\nMore prose.`}</Markdown>);
    const next = sourcePre(view.container);
    expect(next).not.toBe(pre);
    expect(next?.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(next);
  });

  it("lands focus on a source's inner code on the replacement's inner code when only the code has a tab stop", async () => {
    const source = fresh();
    const text = (outro: string) => `${rawFence(source, "code")}\n\n${outro}`;
    const view = renderWithClient(<Markdown>{text("One.")}</Markdown>);
    await settle();
    const [button] = buttonsIn(view.container);
    fireEvent.click(button);
    const pre = sourcePre(view.container) as HTMLElement;
    expect(pre.parentElement).toBe(button.parentElement);
    expect(pre.hasAttribute("tabindex")).toBe(false);
    const code = pre.querySelector("code") as HTMLElement;
    code.focus();
    expect(document.activeElement).toBe(code);
    view.rerender(<Markdown>{text("Two.")}</Markdown>);
    const next = sourcePre(view.container);
    expect(next).not.toBe(pre);
    expect(next?.parentElement).toBe(button.parentElement);
    const nextCode = next?.querySelector("code");
    expect(nextCode?.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(nextCode);
  });

  it("lands back on the second of two identical fences across an unrelated re-parse", async () => {
    const source = fresh();
    const text = (intro: string) =>
      `${intro}\n\n${fence(source)}\n\nMid.\n\n${fence(source)}`;
    const view = renderWithClient(<Markdown>{text("One.")}</Markdown>);
    await settle();
    const buttons = buttonsIn(view.container);
    expect(buttons).toHaveLength(2);
    buttons[1].focus();
    view.rerender(<Markdown>{text("Two.")}</Markdown>);
    expect(buttonsIn(view.container)).toEqual(buttons);
    expect(document.activeElement).toBe(buttons[1]);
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

describe("an unrelated settle", () => {
  it("leaves a block already showing its drawing untouched", async () => {
    const [first, second, late] = [fresh(), fresh(), fresh()];
    const held = deferred<string>();
    engine.mockImplementation(async (source) =>
      source === late ? held.promise : MERMAID_SVG,
    );
    const view = renderWithClient(
      <Markdown>{[first, second, late].map(fence).join("\n\n")}</Markdown>,
    );
    await settle();
    const drawn = diagramsIn(view.container);
    expect(drawn).toHaveLength(2);
    const blocks = drawn.map((img) => img.closest("[data-mermaid-block]"));
    const reads = drawn.map((img) => vi.spyOn(img, "getAttribute"));
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) =>
      changes.push(...records),
    );
    for (const block of blocks)
      observer.observe(block as Element, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    held.resolve(MERMAID_SVG);
    await flush();
    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(diagramsIn(view.container)).toHaveLength(3);
    expect(diagramsIn(view.container).slice(0, 2)).toEqual(drawn);
    expect(drawn.map((img) => img.closest("[data-mermaid-block]"))).toEqual(
      blocks,
    );
    // Without the skip nothing is written either (each write is guarded); the
    // `src` read the skip saves is what tells the two apart.
    expect(changes).toEqual([]);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });
});

describe("a source holding focus when its diagram settles", () => {
  /** An overflowing `pre` takes focus in Chromium; jsdom needs a tab stop. */
  function focusSource(root: ParentNode) {
    const pre = sourcePre(root) as HTMLElement;
    pre.tabIndex = 0;
    pre.focus();
    expect(document.activeElement).toBe(pre);
    return pre;
  }

  it("hands focus to the block's button while the new diagram can't be opened", async () => {
    const held = deferred<string>();
    engine.mockImplementationOnce(() => held.promise);
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const pre = focusSource(view.container);
    held.resolve(MERMAID_SVG);
    await flush();
    expect(pre.isConnected).toBe(false);
    expect(diagramsIn(view.container)).toHaveLength(1);
    expect(document.activeElement).toBe(buttonsIn(view.container)[0]);
  });

  // jsdom focuses a button inside a disabled fieldset; a browser doesn't,
  // which the stubbed `focus` stands in for.
  it("lands on the body when a settle swaps in a block whose controls refuse focus", async () => {
    const held = deferred<string>();
    engine.mockImplementationOnce(() => held.promise);
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const pre = focusSource(view.container);
    vi.spyOn(HTMLButtonElement.prototype, "focus").mockImplementation(
      () => undefined,
    );
    held.resolve(MERMAID_SVG);
    await flush();
    expect(pre.isConnected).toBe(false);
    expect(buttonsIn(view.container)).toHaveLength(1);
    expect(document.activeElement).toBe(bodyOf(view.container));
  });

  it("leaves focus a handler moved while a settle's swap tried the block", async () => {
    const held = deferred<string>();
    engine.mockImplementationOnce(() => held.promise);
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    focusSource(view.container);
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    try {
      vi.spyOn(HTMLButtonElement.prototype, "focus").mockImplementation(() =>
        elsewhere.focus(),
      );
      held.resolve(MERMAID_SVG);
      await flush();
      expect(buttonsIn(view.container)).toHaveLength(1);
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it.each([false, true])(
    "hands focus to the block when one commit re-parses its source and draws it from a warm cache (removal blurs first: %s)",
    async (blurs) => {
      const source = fresh();
      const warm = renderWithClient(<Markdown>{fence(source)}</Markdown>);
      await settle();
      warm.unmount();
      const view = renderWithClient(
        <Markdown streaming>{fence(source)}</Markdown>,
      );
      const pre = focusSource(view.container);
      // The text finishes with more prose: the re-parse replaces the
      // focused node before the walk sees the new one. Chromium blurs a
      // removed node while it is still connected, in the same task.
      if (blurs) pre.blur();
      view.rerender(<Markdown>{`${fence(source)}\n\nMore prose.`}</Markdown>);
      expect(pre.isConnected).toBe(false);
      expect(diagramsIn(view.container)).toHaveLength(1);
      expect(document.activeElement).toBe(buttonsIn(view.container)[0]);
    },
  );

  it("lands on the body when the block has nothing focusable yet, and spends the landing", async () => {
    const held = deferred<string>();
    engine.mockImplementationOnce(() => held.promise);
    const source = fresh();
    const text = (intro: string) => `${intro}\n\n${fence(source)}`;
    const view = renderWithClient(<Markdown>{text("One.")}</Markdown>);
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);
    const pre = focusSource(view.container);
    // The block's diagram is pending, so it has no control yet.
    view.rerender(<Markdown>{text("Two.")}</Markdown>);
    expect(pre.isConnected).toBe(false);
    expect(buttonsIn(view.container)).toHaveLength(0);
    expect(document.activeElement).toBe(bodyOf(view.container));
    // The user moves on; neither the settle nor a later re-parse pulls focus.
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    try {
      elsewhere.focus();
      held.resolve(MERMAID_SVG);
      await flush();
      expect(diagramsIn(view.container)).toHaveLength(1);
      expect(document.activeElement).toBe(elsewhere);
      view.rerender(<Markdown>{text("Three.")}</Markdown>);
      expect(buttonsIn(view.container)).toHaveLength(1);
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it("leaves focus on the body after its landing when a later settle draws the block", async () => {
    const held = deferred<string>();
    engine.mockImplementationOnce(() => held.promise);
    const source = fresh();
    const text = (intro: string) => `${intro}\n\n${fence(source)}`;
    const view = renderWithClient(<Markdown>{text("One.")}</Markdown>);
    await settle();
    focusSource(view.container);
    view.rerender(<Markdown>{text("Two.")}</Markdown>);
    expect(document.activeElement).toBe(bodyOf(view.container));
    held.resolve(MERMAID_SVG);
    await flush();
    expect(buttonsIn(view.container)).toHaveLength(1);
    expect(document.activeElement).toBe(bodyOf(view.container));
    // The landing spent the record: focus leaving the body, then a re-parse
    // before the focusout's microtask could clear anything, takes no focus.
    bodyOf(view.container).blur();
    view.rerender(<Markdown>{text("Three.")}</Markdown>);
    expect(document.activeElement).toBe(document.body);
  });

  it("lands on the new source when it takes focus while the diagram is pending", async () => {
    const held = deferred<string>();
    engine.mockImplementationOnce(() => held.promise);
    const source = fresh();
    const view = renderWithClient(
      <Markdown>{`One.\n\n${fence(source)}`}</Markdown>,
    );
    await settle();
    const pre = focusSource(view.container);
    // A body's own `pre` of the same source, carrying a tab stop.
    const code = source.replace(">", "&gt;");
    view.rerender(
      <Markdown>
        {`Two.\n\n<pre data-mermaid-source tabindex="0"><code class="language-mermaid">${code}\n</code></pre>`}
      </Markdown>,
    );
    const next = sourcePre(view.container);
    expect(next).not.toBe(pre);
    expect(next?.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(next);
    held.resolve(MERMAID_SVG);
    await flush();
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("keeps focus on a source in Show source view when a settle draws its block again", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const [button] = buttonsIn(view.container);
    fireEvent.click(button);
    const dark = deferred<string>();
    engine.mockImplementationOnce(() => dark.promise);
    document.documentElement.className = "dark";
    await flush();
    // The light drawing breaks while the dark one is pending: plain code.
    img.dispatchEvent(new Event("error"));
    await flush();
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    const pre = focusSource(view.container);
    dark.resolve(MERMAID_SVG);
    await flush();
    expect(button.textContent).toBe("Show diagram");
    expect(pre.parentElement).toBe(button.parentElement);
    expect(document.activeElement).toBe(pre);
  });

  it("hands focus to the diagram when its image is a viewer image", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    Object.defineProperty(img, "complete", { value: true });
    loadAsViewerImage(img);
    const dark = deferred<string>();
    engine.mockImplementationOnce(() => dark.promise);
    document.documentElement.className = "dark";
    await flush();
    img.dispatchEvent(new Event("error"));
    await flush();
    focusSource(view.container);
    dark.resolve(MERMAID_SVG.replace("123.5 70", "99 70"));
    await flush();
    expect(diagramsIn(view.container)).toEqual([img]);
    expect(img.hasAttribute("data-lightbox")).toBe(true);
    expect(document.activeElement).toBe(img);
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
