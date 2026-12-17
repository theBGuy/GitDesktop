import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import DOMPurify from "dompurify";
import { Marked } from "marked";
import { Activity, createElement, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { upgradeToFullHljs } from "@/components/markdown/markdown-hljs";
import {
  cachedDiagram,
  MERMAID_CACHE_MAX,
  MERMAID_MAX_SOURCE_CHARS,
  MERMAID_SETTLE_MS,
} from "@/components/markdown/markdown-mermaid";
import { renderMermaidSvg } from "@/components/markdown/markdown-mermaid-engine";
import { mermaidPaletteStore } from "@/components/markdown/markdown-mermaid-palette";
import {
  deferred,
  diagramsIn,
  fence,
  flowchart,
  flush,
  HOSTILE_SVG,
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
vi.mock("@/components/markdown/markdown-mermaid", async (orig) => {
  const real =
    await orig<typeof import("@/components/markdown/markdown-mermaid")>();
  return { ...real, cachedDiagram: vi.fn(real.cachedDiagram) };
});
vi.mock("@/components/markdown/markdown-hljs", async (orig) => ({
  ...(await orig<typeof import("@/components/markdown/markdown-hljs")>()),
  upgradeToFullHljs: vi.fn(),
}));
// Records each string the bodies' private instance sanitizes, so the parse
// output can be read byte for byte.
const parsed = vi.hoisted(() => [] as string[]);
vi.mock("dompurify", async (orig) => {
  const real = (await orig<{ default: typeof DOMPurify }>()).default;
  const factory = (win: typeof window) => {
    const instance = real(win);
    const sanitize = instance.sanitize.bind(instance);
    instance.sanitize = ((dirty: string, config: object) => {
      parsed.push(dirty);
      return sanitize(dirty, config);
    }) as typeof instance.sanitize;
    return instance;
  };
  return { default: Object.assign(factory, real) };
});

const engine = vi.mocked(renderMermaidSvg);
let removePalette: () => void;

/** A distinct svg per palette, so a theme switch shows as a new src. */
const svgFor = (dark: boolean) =>
  MERMAID_SVG.replace(
    'viewBox="-8 -8 123.5 70"',
    `viewBox="0 0 ${dark ? 200 : 100} 50"`,
  );

beforeEach(() => {
  vi.useFakeTimers();
  removePalette = installPalette();
  engine.mockReset();
  engine.mockImplementation(async (_source, palette) => svgFor(palette.dark));
  vi.mocked(cachedDiagram).mockClear();
  vi.mocked(upgradeToFullHljs).mockClear();
  parsed.length = 0;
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
const fresh = () => flowchart(`N${++seq}`);

describe("parse and detection", () => {
  it.each(["mermaid", "Mermaid", "MERMAID", "mermaid title extra"])(
    "writes the placeholder for %j",
    (tag) => {
      const view = renderWithClient(
        <Markdown streaming>{`\`\`\`${tag}\ngraph TD\n\`\`\``}</Markdown>,
      );
      const pre = view.container.querySelector("pre");
      expect(pre?.hasAttribute("data-mermaid-source")).toBe(true);
      expect(pre?.querySelector("code")?.className).toBe("language-mermaid");
    },
  );

  it("is marked's default block plus the marker, escaping included", () => {
    const plain = new Marked({ gfm: true });
    for (const doc of [
      '```mermaid\ngraph TD\n  A["it\'s"] --> B & C <x>\n```',
      "```mermaid\n```",
    ]) {
      parsed.length = 0;
      renderWithClient(<Markdown streaming>{doc}</Markdown>);
      expect(parsed.at(-1)?.replace("<pre data-mermaid-source>", "<pre>")).toBe(
        plain.parse(doc),
      );
      cleanup();
    }
    expect(parsed.at(-1)).toContain('<code class="language-mermaid"></code>');
  });

  it("leaves every other fence as it was", () => {
    renderWithClient(
      <Markdown>{"```\nplain\n```\n\n```mermaidx\nx\n```"}</Markdown>,
    );
    expect(parsed.at(-1)).not.toContain("data-mermaid-source");
    expect(parsed.at(-1)).toContain("<pre><code>plain\n</code></pre>");
  });

  it("never sends a mermaid fence to the highlighter's lazy upgrade", () => {
    renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    expect(upgradeToFullHljs).not.toHaveBeenCalled();
    renderWithClient(<Markdown>{"```zzzunknownlang\nx\n```"}</Markdown>);
    expect(upgradeToFullHljs).toHaveBeenCalled();
  });

  it.each([
    [
      "the marker on a non-pre",
      (s: string) =>
        `<div data-mermaid-source><code class="language-mermaid">${s}</code></div>`,
    ],
    [
      "an element in the code",
      (s: string) =>
        `<pre data-mermaid-source><code class="language-mermaid">${s}<b>x</b></code></pre>`,
    ],
    [
      "a second child",
      (s: string) =>
        `<pre data-mermaid-source><code class="language-mermaid">${s}</code><span>x</span></pre>`,
    ],
    [
      "another class",
      (s: string) =>
        `<pre data-mermaid-source><code class="language-mermaid extra">${s}</code></pre>`,
    ],
    [
      "an anchor",
      (s: string) =>
        `<a href="#x"><pre data-mermaid-source><code class="language-mermaid">${s}</code></pre></a>`,
    ],
    [
      "a summary",
      (s: string) =>
        `<details open><summary><pre data-mermaid-source><code class="language-mermaid">${s}</code></pre></summary></details>`,
    ],
    [
      "a button",
      (s: string) =>
        `<button><pre data-mermaid-source><code class="language-mermaid">${s}</code></pre></button>`,
    ],
    [
      "a label",
      (s: string) =>
        `<div><label><pre data-mermaid-source><code class="language-mermaid">${s}</code></pre></label></div>`,
    ],
    ["a whitespace-only fence", () => "```mermaid\n   \n```"],
  ])("refuses %s, drawing only the valid fence beside it", async (_, html) => {
    const refused = `Refused${++seq}`;
    const valid = fresh();
    const view = renderWithClient(
      <Markdown>{`${html(refused)}\n\n${fence(valid)}`}</Markdown>,
    );
    const body = view.container.querySelector(".markdown-body") as Element;
    const refusedNode = body.firstElementChild as Element;
    const refusedHtml = refusedNode.outerHTML;
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);
    expect(engine.mock.calls[0][0]).toBe(valid);
    expect(diagramsIn(view.container)).toHaveLength(1);
    // The refused nodes are exactly as parsed.
    expect(body.firstElementChild).toBe(refusedNode);
    expect(refusedNode.outerHTML).toBe(refusedHtml);
  });
});

describe("isolation", () => {
  it("shows a hostile but valid result only as an image", async () => {
    engine.mockResolvedValue(HOSTILE_SVG);
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const body = view.container.querySelector(".markdown-body") as Element;
    expect(body.querySelector("svg, script, foreignObject")).toBeNull();
    const images = Array.from(body.querySelectorAll("img"));
    expect(images).toHaveLength(1);
    expect(images[0].src.startsWith("data:image/svg+xml")).toBe(true);
  });

  it("runs no hook added to the default sanitizer", () => {
    const stamp = (node: Element) => node.setAttribute?.("data-stamped", "");
    DOMPurify.addHook("afterSanitizeAttributes", stamp);
    try {
      const view = renderWithClient(<Markdown>{"Hello **there**"}</Markdown>);
      expect(view.container.querySelector("[data-stamped]")).toBeNull();
    } finally {
      DOMPurify.removeHook("afterSanitizeAttributes", stamp);
    }
  });

  it("does nothing for a body with no fence", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    renderWithClient(<Markdown>{"No diagram, `mermaid` in prose."}</Markdown>);
    await settle();
    expect(engine).not.toHaveBeenCalled();
    expect(
      observe.mock.calls.filter(
        ([target]) => target === document.documentElement,
      ),
    ).toEqual([]);
  });

  it("fails an over-long source without asking", async () => {
    const long = `graph TD\n%%${"x".repeat(MERMAID_MAX_SOURCE_CHARS)}`;
    const view = renderWithClient(<Markdown>{fence(long)}</Markdown>);
    await settle();
    expect(engine).not.toHaveBeenCalled();
    expect(diagramsIn(view.container)).toHaveLength(0);
  });
});

describe("timing", () => {
  it("waits for the text to hold still", async () => {
    const view = renderWithClient(<Markdown>{fence("graph TD")}</Markdown>);
    let text = `graph TD\n  T${++seq}`;
    for (let i = 0; i < 8; i++) {
      text += "x";
      view.rerender(<Markdown>{fence(text)}</Markdown>);
      await act(() => vi.advanceTimersByTimeAsync(100));
    }
    expect(engine).not.toHaveBeenCalled();
    expect(view.container.querySelector("[data-mermaid-note]")).toBeNull();
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);
    expect(engine.mock.calls[0][0]).toBe(text);
  });

  it("draws a finished fence while text after it keeps changing", async () => {
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    // The fence's own text last changed at mount: 1 ms short of the quiet
    // period it is still undrawn.
    for (const [i, ms] of [100, 100, MERMAID_SETTLE_MS - 201].entries()) {
      view.rerender(
        <Markdown>{`${fence(source)}\n\n${"more ".repeat(i + 1)}`}</Markdown>,
      );
      await act(() => vi.advanceTimersByTimeAsync(ms));
    }
    expect(engine).not.toHaveBeenCalled();
    expect(diagramsIn(view.container)).toHaveLength(0);
    await act(() => vi.advanceTimersByTimeAsync(1));
    await flush();
    expect(engine).toHaveBeenCalledTimes(1);
    expect(diagramsIn(view.container)).toHaveLength(1);
  });

  it("re-attaches the same image across a re-parse", async () => {
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    Object.defineProperty(img, "naturalWidth", { value: 100 });
    Object.defineProperty(img, "naturalHeight", { value: 50 });
    fireEvent.load(img);
    expect(img.hasAttribute("data-lightbox")).toBe(true);
    view.rerender(<Markdown>{`Intro.\n\n${fence(source)}`}</Markdown>);
    expect(diagramsIn(view.container)).toEqual([img]);
    expect(img.hasAttribute("data-lightbox")).toBe(true);
    expect(engine).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("redraws in place on a theme switch, keeping the old image meanwhile", async () => {
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    const light = img.src;
    const dark = deferred<string>();
    engine.mockImplementationOnce(() => dark.promise);
    document.documentElement.className = "dark";
    await flush();
    expect(engine).toHaveBeenCalledTimes(2);
    expect(engine.mock.calls[1][1].dark).toBe(true);
    expect(diagramsIn(view.container)).toEqual([img]);
    expect(img.src).toBe(light);
    dark.resolve(svgFor(true));
    await flush();
    expect(diagramsIn(view.container)).toEqual([img]);
    expect(img.src).not.toBe(light);
    expect(img.getAttribute("width")).toBe("200");
    document.documentElement.className = "dark slate";
    await flush();
    expect(engine).toHaveBeenCalledTimes(3);
  });

  it("writes only the warm cache when the body unmounted first", async () => {
    const source = fresh();
    const late = deferred<string>();
    engine.mockImplementationOnce(() => late.promise);
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    view.unmount();
    late.resolve(MERMAID_SVG);
    await flush();
    const again = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    expect(diagramsIn(again.container)).toHaveLength(1);
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("drops a settle for a source the body stopped showing", async () => {
    const source = fresh();
    const late = deferred<string>();
    engine.mockImplementationOnce(() => late.promise);
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    view.rerender(<Markdown>{"Gone."}</Markdown>);
    late.resolve(MERMAID_SVG);
    await flush();
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    expect(
      cachedDiagram(source, mermaidPaletteStore.getSnapshot()),
    ).toMatchObject({
      state: "drawn",
    });
  });

  it("paints a settle that landed while hidden when it shows again", async () => {
    const source = fresh();
    const late = deferred<string>();
    engine.mockImplementationOnce(() => late.promise);
    const ui = (mode: "visible" | "hidden") =>
      createElement(Activity, {
        mode,
        children: <Markdown>{fence(source)}</Markdown>,
      });
    const view = renderWithClient(ui("visible"));
    await settle();
    view.rerender(ui("hidden"));
    late.resolve(MERMAID_SVG);
    await flush();
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    view.rerender(ui("visible"));
    await flush();
    expect(diagramsIn(view.container)).toHaveLength(1);
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("asks once for a source two bodies show", async () => {
    const source = fresh();
    const view = renderWithClient(
      <>
        <Markdown>{fence(source)}</Markdown>
        <Markdown>{`Twice:\n\n${fence(source)}\n\n${fence(source)}`}</Markdown>
      </>,
    );
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);
    expect(diagramsIn(view.container)).toHaveLength(3);
  });

  it("wakes only the body whose diagram settled", async () => {
    const first = fresh();
    const second = fresh();
    const a = deferred<string>();
    const b = deferred<string>();
    engine.mockImplementation((source) =>
      source === first ? a.promise : b.promise,
    );
    const view = renderWithClient(
      <>
        <Markdown className="one">{fence(first)}</Markdown>
        <Markdown className="two">{fence(second)}</Markdown>
      </>,
    );
    await settle();
    const two = view.container.querySelector(".two") as Element;
    const nodes = Array.from(two.querySelectorAll("*"));
    vi.mocked(cachedDiagram).mockClear();
    a.resolve(MERMAID_SVG);
    await flush();
    expect(
      diagramsIn(view.container.querySelector(".one") as Element),
    ).toHaveLength(1);
    expect(Array.from(two.querySelectorAll("*"))).toEqual(nodes);
    expect(vi.mocked(cachedDiagram).mock.calls.map(([s]) => s)).not.toContain(
      second,
    );
  });

  it.each([false, true])(
    "keeps a body of more fences than the cache drawn (StrictMode %s)",
    async (strict) => {
      const sources = Array.from({ length: MERMAID_CACHE_MAX + 1 }, fresh);
      const text = sources.map(fence).join("\n\n");
      const ui = (extra: string, mode: "visible" | "hidden" = "visible") => {
        const body = createElement(Activity, {
          mode,
          children: <Markdown>{`${extra}\n\n${text}`}</Markdown>,
        });
        return strict ? <StrictMode>{body}</StrictMode> : body;
      };
      const view = renderWithClient(ui("One."));
      await settle();
      const drawn = diagramsIn(view.container);
      expect(drawn).toHaveLength(sources.length);
      expect(engine).toHaveBeenCalledTimes(sources.length);
      view.rerender(ui("Two."));
      await act(() => vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS * 4));
      view.rerender(ui("Two.", "hidden"));
      await flush();
      view.rerender(ui("Two."));
      await flush();
      expect(diagramsIn(view.container)).toEqual(drawn);
      expect(engine).toHaveBeenCalledTimes(sources.length);
    },
  );

  it("repaints a remount from the warm cache", async () => {
    const fits = Array.from({ length: MERMAID_CACHE_MAX }, fresh);
    const first = renderWithClient(
      <Markdown>{fits.map(fence).join("\n\n")}</Markdown>,
    );
    await settle();
    first.unmount();
    engine.mockClear();
    const again = renderWithClient(
      <Markdown>{fits.map(fence).join("\n\n")}</Markdown>,
    );
    expect(diagramsIn(again.container)).toHaveLength(fits.length);
    expect(engine).not.toHaveBeenCalled();
    again.unmount();

    const over = Array.from({ length: MERMAID_CACHE_MAX + 1 }, fresh);
    const big = renderWithClient(
      <Markdown>{over.map(fence).join("\n\n")}</Markdown>,
    );
    await settle();
    big.unmount();
    engine.mockClear();
    const back = renderWithClient(
      <Markdown>{over.map(fence).join("\n\n")}</Markdown>,
    );
    expect(diagramsIn(back.container)).toHaveLength(over.length - 1);
    expect(engine).not.toHaveBeenCalled();
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);
    expect(engine.mock.calls[0][0]).toBe(over[0]);
    expect(diagramsIn(back.container)).toHaveLength(over.length);
  });

  it("reads the theme current at mount, with nothing mounted before", async () => {
    document.documentElement.className = "dark";
    const bare = mermaidPaletteStore.getSnapshot;
    const key = bare();
    expect(key).toContain("dark");
    renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);
    expect(engine.mock.calls[0][1].key).toBe(key);
  });
});

describe("the image viewer", () => {
  it("opens a loaded diagram and returns focus to it", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    vi.useRealTimers();
    const [img] = diagramsIn(view.container);
    expect(img.alt).toBe("Diagram");
    Object.defineProperty(img, "naturalWidth", { value: 120 });
    Object.defineProperty(img, "naturalHeight", { value: 60 });
    fireEvent.load(img);
    expect(img.getAttribute("role")).toBe("button");
    expect(img.getAttribute("tabindex")).toBe("0");
    expect(img.getAttribute("aria-label")).toBe("View image: Diagram");
    img.focus();
    fireEvent.keyDown(img, { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Diagram");
    expect(
      screen.queryByRole("button", { name: /Open in browser/ }),
    ).toBeNull();
    fireEvent.keyDown(document.activeElement ?? dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(img));
  });

  it("leaves a diagram under the size floor unmarked", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    Object.defineProperty(img, "naturalWidth", { value: 40 });
    Object.defineProperty(img, "naturalHeight", { value: 60 });
    fireEvent.load(img);
    expect(img.hasAttribute("data-lightbox")).toBe(false);
  });
});
