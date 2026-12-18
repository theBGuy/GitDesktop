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
  cacheFailedDiagram,
  MERMAID_CACHE_MAX,
  MERMAID_MAX_SOURCE_CHARS,
  MERMAID_SETTLE_MS,
  PROVISIONAL_FAILURE,
  requestDiagram,
} from "@/components/markdown/markdown-mermaid";
import {
  MermaidBusyError,
  MermaidTimeoutError,
  renderMermaidSvg,
} from "@/components/markdown/markdown-mermaid-engine";
import {
  mermaidPaletteStore,
  readMermaidPalette,
} from "@/components/markdown/markdown-mermaid-palette";
import { diagramImageFromSvg } from "@/components/markdown/markdown-mermaid-svg";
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

// The engine's recovery signal, driven by the tests through `recover`.
const recovery = vi.hoisted(() => ({
  count: 0,
  listeners: new Set<() => void>(),
}));
vi.mock("@/components/markdown/markdown-mermaid-engine", async (orig) => ({
  ...(await orig<
    typeof import("@/components/markdown/markdown-mermaid-engine")
  >()),
  renderMermaidSvg: vi.fn(),
  onMermaidRecovered: (listener: () => void) => {
    recovery.listeners.add(listener);
    return () => {
      recovery.listeners.delete(listener);
    };
  },
  mermaidRecoveries: () => recovery.count,
}));
vi.mock("@/components/markdown/markdown-mermaid", async (orig) => {
  const real =
    await orig<typeof import("@/components/markdown/markdown-mermaid")>();
  return { ...real, cachedDiagram: vi.fn(real.cachedDiagram) };
});
vi.mock("@/components/markdown/markdown-mermaid-svg", async (orig) => {
  const real =
    await orig<typeof import("@/components/markdown/markdown-mermaid-svg")>();
  return { ...real, diagramImageFromSvg: vi.fn(real.diagramImageFromSvg) };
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

  it("drops a settle for a source the body stopped showing, even once it shows again", async () => {
    const source = fresh();
    const late = deferred<string>();
    engine.mockImplementationOnce(() => late.promise);
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    view.rerender(<Markdown>{"Gone."}</Markdown>);
    view.rerender(<Markdown>{fence(source)}</Markdown>);
    late.resolve(MERMAID_SVG);
    await flush();
    // The settle answered the earlier showing; this one's quiet period runs on.
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    expect(
      cachedDiagram(source, mermaidPaletteStore.getSnapshot()),
    ).toMatchObject({ state: "drawn" });
    await settle();
    expect(diagramsIn(view.container)).toHaveLength(1);
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("asks again after a refusal made only because another render was stuck", async () => {
    const source = fresh();
    engine.mockRejectedValueOnce(new MermaidBusyError());
    const first = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    expect(first.container.querySelector("[data-mermaid-note]")).not.toBeNull();
    expect(diagramsIn(first.container)).toHaveLength(0);
    expect(cachedDiagram(source, mermaidPaletteStore.getSnapshot())).toBeNull();
    const later = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    expect(engine).toHaveBeenCalledTimes(2);
    expect(diagramsIn(later.container)).toHaveLength(1);
    // An ordinary render failure is cached as a final verdict.
    const broken = fresh();
    engine.mockRejectedValueOnce(new Error("bad"));
    renderWithClient(<Markdown>{fence(broken)}</Markdown>);
    await settle();
    expect(cachedDiagram(broken, mermaidPaletteStore.getSnapshot())).toEqual({
      state: "failed",
    });
  });

  it("fails a cached drawing only for the image that broke", async () => {
    const palette = readMermaidPalette();
    if (palette === null) throw new Error("no palette");
    const source = fresh();
    const first = await requestDiagram(source, palette);
    for (const other of Array.from({ length: MERMAID_CACHE_MAX }, fresh))
      await requestDiagram(other, palette);
    expect(cachedDiagram(source, palette.key)).toBeNull();
    const second = await requestDiagram(source, palette);
    if (first.state !== "drawn" || second.state !== "drawn")
      throw new Error("not drawn");
    expect(second.image).not.toBe(first.image);
    cacheFailedDiagram(source, palette.key, first.image);
    expect(cachedDiagram(source, palette.key)).toBe(second);
    cacheFailedDiagram(source, palette.key, second.image);
    expect(cachedDiagram(source, palette.key)).toEqual({ state: "failed" });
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

describe("a stuck engine", () => {
  /** The engine announcing that its stuck render settled. */
  const recover = async () => {
    await act(async () => {
      recovery.count += 1;
      for (const listener of Array.from(recovery.listeners)) listener();
    });
    await flush();
  };
  const notesIn = (root: ParentNode) =>
    root.querySelectorAll("[data-mermaid-note]").length;
  const callsFor = (source: string) =>
    engine.mock.calls.filter(([s]) => s === source).length;
  /** The engine refusing `source` the first time, as it does while stuck. */
  const refuseOnce = (source: string) => {
    let refused = false;
    return (s: string) => {
      if (s !== source || refused) return false;
      refused = true;
      return true;
    };
  };

  it("draws a refused source once the timed-out one settles late, and the timed-out one from its late answer", async () => {
    const slow = fresh();
    const refused = fresh();
    const late = deferred<string>();
    const refuse = refuseOnce(refused);
    engine.mockImplementation(async (source, palette) => {
      if (source === slow) throw new MermaidTimeoutError(late.promise);
      if (refuse(source)) throw new MermaidBusyError();
      return svgFor(palette.dark);
    });
    const view = renderWithClient(
      <Markdown>{`${fence(slow)}\n\n${fence(refused)}`}</Markdown>,
    );
    await settle();
    expect(notesIn(view.container)).toBe(2);
    expect(cachedDiagram(slow, mermaidPaletteStore.getSnapshot())).toBeNull();
    late.resolve(svgFor(false));
    await flush();
    // The late answer is cached, but nothing asks before the signal.
    expect(
      cachedDiagram(slow, mermaidPaletteStore.getSnapshot()),
    ).toMatchObject({ state: "drawn" });
    expect(notesIn(view.container)).toBe(2);
    await recover();
    expect(diagramsIn(view.container)).toHaveLength(2);
    expect(notesIn(view.container)).toBe(0);
    expect(callsFor(slow)).toBe(1);
    expect(callsFor(refused)).toBe(2);
  });

  it("answers a timed-out source at once until its late answer lands, then releases it", async () => {
    const palette = readMermaidPalette();
    if (palette === null) throw new Error("no palette");
    const slow = fresh();
    const late = deferred<string>();
    engine.mockImplementationOnce(() =>
      Promise.reject(new MermaidTimeoutError(late.promise)),
    );
    expect(await requestDiagram(slow, palette)).toBe(PROVISIONAL_FAILURE);
    expect(await requestDiagram(slow, palette)).toBe(PROVISIONAL_FAILURE);
    expect(callsFor(slow)).toBe(1);
    late.resolve(svgFor(false));
    await flush();
    // Once evicted, the source is drawn anew rather than held.
    for (const other of Array.from({ length: MERMAID_CACHE_MAX }, fresh))
      await requestDiagram(other, palette);
    expect(cachedDiagram(slow, palette.key)).toBeNull();
    expect((await requestDiagram(slow, palette)).state).toBe("drawn");
    expect(callsFor(slow)).toBe(2);
  });

  it("keeps the note for a timed-out source whose late answer is a failure", async () => {
    const slow = fresh();
    const late = deferred<string>();
    engine.mockImplementationOnce(() =>
      Promise.reject(new MermaidTimeoutError(late.promise)),
    );
    const view = renderWithClient(<Markdown>{fence(slow)}</Markdown>);
    await settle();
    expect(notesIn(view.container)).toBe(1);
    late.reject(new Error("parse error"));
    await flush();
    // A final failure, never the provisional one that looks the same.
    const cached = cachedDiagram(slow, mermaidPaletteStore.getSnapshot());
    expect(cached).toEqual({ state: "failed" });
    expect(cached).not.toBe(PROVISIONAL_FAILURE);
    await recover();
    expect(notesIn(view.container)).toBe(1);
    expect(diagramsIn(view.container)).toHaveLength(0);
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("draws a theme refused before the signal when it comes back after it", async () => {
    const source = fresh();
    engine.mockRejectedValueOnce(new MermaidBusyError());
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    expect(notesIn(view.container)).toBe(1);
    engine.mockRejectedValueOnce(new MermaidBusyError());
    document.documentElement.className = "dark";
    await flush();
    expect(engine).toHaveBeenCalledTimes(2);
    expect(notesIn(view.container)).toBe(1);
    await recover();
    expect(engine).toHaveBeenCalledTimes(3);
    expect(diagramsIn(view.container)).toHaveLength(1);
    document.documentElement.className = "";
    await flush();
    expect(engine).toHaveBeenCalledTimes(4);
    expect(engine.mock.calls[3][1].dark).toBe(false);
    expect(diagramsIn(view.container)).toHaveLength(1);
    expect(notesIn(view.container)).toBe(0);
  });

  it("retries every fence of a refused source in the body with it", async () => {
    const source = fresh();
    engine.mockRejectedValueOnce(new MermaidBusyError());
    const view = renderWithClient(
      <Markdown>{`${fence(source)}\n\nAgain:\n\n${fence(source)}`}</Markdown>,
    );
    await settle();
    expect(notesIn(view.container)).toBe(2);
    await recover();
    expect(diagramsIn(view.container)).toHaveLength(2);
    expect(notesIn(view.container)).toBe(0);
    expect(engine).toHaveBeenCalledTimes(2);
  });

  it("asks nothing while the engine stays stuck, from a streaming body, or after unmount", async () => {
    const source = fresh();
    engine.mockRejectedValue(new MermaidBusyError());
    const text = (intro: string) => `${intro}\n\n${fence(source)}`;
    const view = renderWithClient(<Markdown>{text("One.")}</Markdown>);
    await settle();
    expect(notesIn(view.container)).toBe(1);
    view.rerender(<Markdown>{text("Two.")}</Markdown>);
    await act(() => vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS * 10));
    await flush();
    expect(engine).toHaveBeenCalledTimes(1);
    expect(notesIn(view.container)).toBe(1);

    // Held as code while streaming: the signal asks nothing until it stops.
    view.rerender(<Markdown streaming>{text("Two.")}</Markdown>);
    await recover();
    expect(engine).toHaveBeenCalledTimes(1);
    engine.mockResolvedValue(svgFor(false));
    view.rerender(<Markdown>{text("Two.")}</Markdown>);
    await flush();
    expect(engine).toHaveBeenCalledTimes(2);
    expect(diagramsIn(view.container)).toHaveLength(1);

    const gone = fresh();
    engine.mockRejectedValueOnce(new MermaidBusyError());
    const other = renderWithClient(<Markdown>{fence(gone)}</Markdown>);
    await settle();
    other.unmount();
    await recover();
    expect(callsFor(gone)).toBe(1);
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

  it("marks a diagram under the size floor, never a body's forged one", async () => {
    const forged =
      '<div data-mermaid-block=""><div data-mermaid-frame=""><img alt="forged" src="https://example.com/f.png"></div></div>';
    const view = renderWithClient(
      <Markdown>{`${fence(fresh())}\n\n${forged}`}</Markdown>,
    );
    await settle();
    const drawn = view.container.querySelector(
      'img[alt="Diagram"]',
    ) as HTMLImageElement;
    const fake = view.container.querySelector(
      'img[alt="forged"]',
    ) as HTMLImageElement;
    for (const img of [drawn, fake]) {
      Object.defineProperty(img, "naturalWidth", { value: 40 });
      Object.defineProperty(img, "naturalHeight", { value: 20 });
      fireEvent.load(img);
    }
    expect(drawn.hasAttribute("data-lightbox")).toBe(true);
    expect(drawn.tabIndex).toBe(0);
    expect(fake.hasAttribute("data-lightbox")).toBe(false);
  });

  it.each([
    ["Login flow", "Login flow"],
    [null, "Diagram"],
  ])(
    "names a diagram titled %j by its title alone, describing it apart",
    async (title, alt) => {
      vi.mocked(diagramImageFromSvg).mockReturnValueOnce({
        src: "data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E",
        width: 120,
        height: 60,
        title,
        description: "Shows how a user signs in.",
      });
      const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
      await settle();
      vi.useRealTimers();
      const [img] = diagramsIn(view.container);
      expect(img.alt).toBe(alt);
      expect(img.getAttribute("aria-description")).toBe(
        "Shows how a user signs in.",
      );
      Object.defineProperty(img, "naturalWidth", { value: 120 });
      Object.defineProperty(img, "naturalHeight", { value: 60 });
      fireEvent.load(img);
      expect(img.getAttribute("aria-label")).toBe(`View image: ${alt}`);
      expect(img.getAttribute("aria-description")).toBe(
        "Shows how a user signs in.",
      );
      img.focus();
      fireEvent.keyDown(img, { key: "Enter" });
      const dialog = await screen.findByRole("dialog");
      const shown = dialog.querySelector("img");
      expect(shown?.alt).toBe(alt);
      expect(dialog.textContent).toContain(alt);
      // Carried for assistive tech by the control focus lands on, once, and
      // never as visible text.
      const zoom = shown?.closest("button");
      expect(zoom?.getAttribute("aria-label")).toBe("Zoom to 100%");
      expect(zoom?.getAttribute("aria-description")).toBe(
        "Shows how a user signs in.",
      );
      expect(shown?.hasAttribute("aria-description")).toBe(false);
      expect(dialog.textContent).not.toContain("signs in");
    },
  );

  it("describes each diagram on the focused control while stepping, and a body's own image not at all", async () => {
    for (const n of [1, 2])
      vi.mocked(diagramImageFromSvg).mockReturnValueOnce({
        src: `data:image/svg+xml;charset=utf-8,%3Csvg%20id%3D%22d${n}%22%2F%3E`,
        width: 120,
        height: 60,
        title: `Flow ${n}`,
        description: `Steps of flow ${n}.`,
      });
    const own =
      '<img alt="shot" aria-description="Forged words." src="https://example.com/shot.png">';
    const view = renderWithClient(
      <Markdown>{`${fence(fresh())}\n\n${fence(fresh())}\n\n${own}`}</Markdown>,
    );
    await settle();
    vi.useRealTimers();
    const shot = view.container.querySelector(
      'img[alt="shot"]',
    ) as HTMLImageElement;
    // The sanitizer keeps the attribute on a body's image.
    expect(shot.getAttribute("aria-description")).toBe("Forged words.");
    const drawn = diagramsIn(view.container);
    expect(drawn).toHaveLength(2);
    expect(
      drawn.map((img) => img.getAttribute("aria-description")).sort(),
    ).toEqual(["Steps of flow 1.", "Steps of flow 2."]);
    for (const img of [...drawn, shot]) {
      Object.defineProperty(img, "naturalWidth", { value: 400 });
      Object.defineProperty(img, "naturalHeight", { value: 300 });
      fireEvent.load(img);
    }
    drawn[0].focus();
    fireEvent.keyDown(drawn[0], { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    const focused = () => {
      const el = document.activeElement as HTMLElement;
      expect(dialog.contains(el)).toBe(true);
      expect(el.getAttribute("aria-label")).toBe("Zoom to 100%");
      expect(el.querySelector("img")).toBe(dialog.querySelector("img"));
      return el;
    };
    await waitFor(() => expect(focused().localName).toBe("button"));
    for (const img of drawn) {
      expect(focused().getAttribute("aria-description")).toBe(
        img.getAttribute("aria-description"),
      );
      expect(dialog.querySelector("img")?.alt).toBe(img.alt);
      fireEvent.keyDown(focused(), { key: "ArrowRight" });
    }
    expect(dialog.querySelector("img")?.alt).toBe("shot");
    expect(focused().hasAttribute("aria-description")).toBe(false);
    expect(dialog.querySelector("[aria-description]")).toBeNull();
  });

  it("carries no description for a diagram without one", async () => {
    const view = renderWithClient(<Markdown>{fence(fresh())}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    expect(img.alt).toBe("Diagram");
    expect(img.hasAttribute("aria-description")).toBe(false);
  });
});
