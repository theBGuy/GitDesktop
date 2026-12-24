import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import {
  cachedDiagram,
  type DiagramVerdict,
  PROVISIONAL_FAILURE,
  requestDiagram,
} from "@/components/markdown/markdown-mermaid";
import {
  MERMAID_RENDER_BOUND_MS,
  MermaidBusyError,
  MermaidTimeoutError,
  mermaidRecoveries,
  onMermaidRecovered,
  renderMermaidSvg,
} from "@/components/markdown/markdown-mermaid-engine";
import { readMermaidPalette } from "@/components/markdown/markdown-mermaid-palette";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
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

// The engine module is real; the library under it is a pair of spies.
// Held here rather than imported, so "mermaid" stays named by the engine alone.
const mermaid = vi.hoisted(() => ({
  startOnLoad: true,
  initialize: vi.fn(),
  render: vi.fn(),
}));
vi.mock("mermaid", () => ({ default: mermaid }));

const render = mermaid.render;
let removePalette: () => void;
const planted: Element[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  removePalette = installPalette();
  render.mockReset();
});
afterEach(() => {
  cleanup();
  removePalette();
  for (const el of planted.splice(0)) el.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A page element outside every Markdown body that holds the id `cy`. */
function plantCy(): Element {
  const host = document.createElement("section");
  const cy = document.createElement("div");
  cy.id = "cy";
  host.append(cy);
  document.body.append(host);
  planted.push(host);
  return cy;
}

it("never lets a body's raw HTML carry the id cy", () => {
  const view = renderWithClient(
    <Markdown>
      {
        '<div id="cy">a</div><div id="cyan">b</div><div id="x">c</div><div id="CY">d</div>\n\n# cy'
      }
    </Markdown>,
  );
  const divs = Array.from(
    view.container.querySelectorAll("div.markdown-body div"),
  );
  expect(divs.map((d) => d.textContent)).toEqual(["a", "b", "c", "d"]);
  expect(divs.map((d) => d.getAttribute("id"))).toEqual([
    "user-content-cy",
    "user-content-cyan",
    "user-content-x",
    "user-content-CY",
  ]);
  expect(view.container.querySelector("h1")?.hasAttribute("id")).toBe(false);
  expect(document.getElementById("cy")).toBeNull();

  const other = renderWithClient(
    <Markdown>
      {
        '<svg><g id="cy"></g></svg>\n\n<template><div id="cy"></div></template>\n\n<div id=" cy ">e</div>'
      }
    </Markdown>,
  );
  // Template contents sit outside the element tree a selector walks.
  const reachable = (root: ParentNode): Element[] =>
    Array.from(root.querySelectorAll("*")).flatMap((el) =>
      el instanceof HTMLTemplateElement ? [el, ...reachable(el.content)] : [el],
    );
  const elements = reachable(
    other.container.querySelector(".markdown-body") as Element,
  );
  expect(elements.length).toBeGreaterThan(0);
  expect(elements.filter((el) => el.getAttribute("id") === "cy")).toEqual([]);
  expect(document.getElementById("cy")).toBeNull();
});

it("takes a page element's #cy id off for the length of a render", async () => {
  const cy = plantCy();
  let cyDuringRender: Element | null | undefined;
  render.mockImplementation(async () => {
    cyDuringRender = document.querySelector('[id="cy"]');
    return { svg: MERMAID_SVG, diagramType: "flowchart" };
  });
  const view = renderWithClient(
    <Markdown>{fence(flowchart("Guard1"))}</Markdown>,
  );
  await settle();
  expect(render).toHaveBeenCalledTimes(1);
  expect(cyDuringRender).toBeNull();
  expect(cy.getAttribute("id")).toBe("cy");
  expect(diagramsIn(view.container)).toHaveLength(1);
  // mermaid was switched off and configured before its first render.
  expect(mermaid.startOnLoad).toBe(false);
  expect(mermaid.initialize).toHaveBeenCalled();
});

it("restores the id after a render that rejects", async () => {
  const cy = plantCy();
  render.mockRejectedValue(new Error("parse error"));
  const view = renderWithClient(
    <Markdown>{fence(flowchart("Guard2"))}</Markdown>,
  );
  await settle();
  expect(render).toHaveBeenCalledTimes(1);
  expect(cy.getAttribute("id")).toBe("cy");
  expect(diagramsIn(view.container)).toHaveLength(0);
  expect(view.container.querySelector("pre code")?.textContent).toContain(
    "Guard2",
  );
});

it("removes the hidden mount after a render that rejects", async () => {
  let mount: HTMLElement | undefined;
  // Read here, asserted after the settle: the engine turns this rejection
  // into a failed verdict, so an assertion thrown in here would be swallowed.
  let connectedDuringRender: boolean | undefined;
  render.mockImplementation(async (_id, _text, el) => {
    mount = el;
    connectedDuringRender = el?.isConnected;
    throw new Error("draw error");
  });
  const view = renderWithClient(
    <Markdown>{fence(flowchart("Guard7"))}</Markdown>,
  );
  await settle();
  expect(render).toHaveBeenCalledTimes(1);
  expect(mount).toBeInstanceOf(HTMLElement);
  expect(connectedDuringRender).toBe(true);
  expect(mount?.isConnected).toBe(false);
  expect(document.querySelector(".ph-no-capture")).toBeNull();
  expect(diagramsIn(view.container)).toHaveLength(0);
});

describe("the page's Image during a render", () => {
  const realImage = globalThis.Image;
  const realDecode = Object.getOwnPropertyDescriptor(
    HTMLImageElement.prototype,
    "decode",
  );
  // Every image the page constructs, built by the real constructor.
  let built: HTMLImageElement[];
  let pageImage: typeof Image;
  // What ends each held render and each native decode, so a failed test
  // leaves no stuck render behind for the next one.
  const releases: (() => void)[] = [];
  beforeEach(() => {
    built = [];
    const PageImage = function PageImage(
      ...args: ConstructorParameters<typeof Image>
    ) {
      const image = new realImage(...args);
      built.push(image);
      return image;
    };
    PageImage.prototype = realImage.prototype;
    pageImage = PageImage as unknown as typeof Image;
    globalThis.Image = pageImage;
    // jsdom loads nothing; a browser's decode of a URL that never answers.
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: () => {
        const pending = deferred<void>();
        releases.push(() => pending.reject(new Error("test over")));
        return pending.promise;
      },
    });
  });
  afterEach(async () => {
    try {
      // A released render can go on to build an image and wait on a new
      // decode, which adds a release: drained until none is left.
      for (let round = 0; releases.length > 0; round++) {
        if (round === 20) throw new Error("releases keep coming");
        for (const release of releases.splice(0)) release();
        await vi.runAllTimersAsync();
      }
    } finally {
      releases.length = 0;
      globalThis.Image = realImage;
      if (realDecode)
        Object.defineProperty(HTMLImageElement.prototype, "decode", realDecode);
      else Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
    }
  });

  const palette = () => {
    const value = readMermaidPalette();
    if (value === null) throw new Error("no palette");
    return value;
  };

  /** What mermaid's image shape does with a node's image URL. */
  const imageShape = async () => {
    const img = new Image();
    img.src = "https://example.test/never-answers.png";
    await img.decode();
    return { svg: MERMAID_SVG, diagramType: "flowchart" };
  };

  /** A render mermaid holds until the returned `finish` runs. */
  async function holdRender() {
    const held = deferred<{ svg: string; diagramType: string }>();
    releases.push(() =>
      held.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" }),
    );
    render.mockImplementationOnce(() => held.promise);
    const drawing = renderMermaidSvg(flowchart("Held"), palette());
    await vi.advanceTimersByTimeAsync(0);
    expect(render).toHaveBeenCalledTimes(1);
    expect(globalThis.Image).not.toBe(pageImage);
    expect(window.Image).toBe(globalThis.Image);
    return async () => {
      held.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      await expect(drawing).resolves.toBe(MERMAID_SVG);
      expect(globalThis.Image).toBe(pageImage);
      await vi.runAllTimersAsync();
    };
  }

  it("hands every other caller a working image while a render is held", async () => {
    const finish = await holdRender();
    const image = new window.Image(4, 3);
    expect(image).toBeInstanceOf(HTMLImageElement);
    expect(image).toBeInstanceOf(Image);
    expect(built).toHaveLength(1);
    expect(built[0]).toBe(image);
    expect([image.width, image.height]).toEqual([4, 3]);
    image.src = "https://example.test/a.png";
    expect(image.src).toBe("https://example.test/a.png");
    await Promise.resolve();
    expect(image.getAttribute("src")).toBe("https://example.test/a.png");
    const onload = vi.fn();
    const onerror = vi.fn();
    image.onload = onload;
    image.onerror = onerror;
    image.dispatchEvent(new Event("load"));
    image.dispatchEvent(new Event("error"));
    expect(onload).toHaveBeenCalledTimes(1);
    expect(onerror).toHaveBeenCalledTimes(1);
    await finish();
  });

  it("leaves the page's own elements alone while a render is held", async () => {
    const finish = await holdRender();
    const picture = document.createElementNS(
      "http://www.w3.org/2000/svg",
      "image",
    );
    const style = document.createElement("style");
    planted.push(picture, style);
    document.body.append(picture, style);
    picture.setAttribute("href", "https://example.test/a.png");
    style.innerHTML = "a { cursor: url(https://example.test/c.cur), auto }";
    expect(picture.getAttribute("href")).toBe("https://example.test/a.png");
    expect(style.innerHTML).toContain("example.test/c.cur");
    await finish();
    expect(Object.keys(document)).not.toContain("createElement");
    expect(Object.keys(document)).not.toContain("createElementNS");
  });

  it("mounts the app's avatar while a render is held", async () => {
    const finish = await holdRender();
    // Base UI's avatar builds its loader image in a layout effect.
    const view = renderWithClient(
      <Avatar>
        <AvatarImage src="https://example.test/octo.png" alt="Octo" />
        <AvatarFallback>OC</AvatarFallback>
      </Avatar>,
    );
    expect(built).toHaveLength(1);
    expect(view.container.textContent).toBe("OC");
    act(() => {
      built[0].dispatchEvent(new Event("load"));
    });
    expect(view.getByRole("img", { name: "Octo" })).toBeInstanceOf(
      HTMLImageElement,
    );
    await finish();
  });

  it("fails a diagram with an image node without waiting on its URL", async () => {
    render.mockImplementationOnce(imageShape);
    let outcome: string | null = null;
    void renderMermaidSvg(flowchart("Pictured"), palette()).then(
      () => {
        outcome = "drawn";
      },
      (e: unknown) => {
        outcome = e instanceof Error ? e.message : "rejected";
      },
    );
    await vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS - 1);
    expect(outcome).toBe("Diagram images are not loaded");
    expect(globalThis.Image).toBe(pageImage);
    // The image was a real one, built by the page's constructor. It never got its
    // address: the request alone can carry data out.
    expect(built).toHaveLength(1);
    expect(built[0].getAttribute("src")).toBeNull();
    await vi.runAllTimersAsync();

    // A later render proceeds.
    render.mockResolvedValueOnce({ svg: MERMAID_SVG, diagramType: "x" });
    await expect(renderMermaidSvg(flowchart("Later"), palette())).resolves.toBe(
      MERMAID_SVG,
    );
    await vi.runAllTimersAsync();
  });

  it("fails a draw that reaches an image node after its bound, so the stuck render settles", async () => {
    const gate = deferred<void>();
    releases.push(() => gate.resolve());
    render.mockImplementationOnce(async () => {
      await gate.promise;
      return imageShape();
    });
    const before = mermaidRecoveries();
    let outcome: unknown;
    void renderMermaidSvg(flowchart("LateImage"), palette()).catch(
      (e: unknown) => {
        outcome = e;
      },
    );
    await vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS);
    expect(outcome).toBeInstanceOf(MermaidTimeoutError);
    expect(globalThis.Image).not.toBe(pageImage);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1);
    // The late image node got the stand-in's decode, so the render settled.
    expect(built).toHaveLength(1);
    expect(mermaidRecoveries()).toBe(before + 1);
    expect(globalThis.Image).toBe(pageImage);
    await expect((outcome as MermaidTimeoutError).late).rejects.toThrow(
      "Diagram images are not loaded",
    );
  });

  it("shows the body's code for it, and puts the page's Image back on every path", async () => {
    render.mockImplementationOnce(imageShape);
    const view = renderWithClient(
      <Markdown>{fence(flowchart("Guard8"))}</Markdown>,
    );
    await settle();
    expect(render).toHaveBeenCalledTimes(1);
    expect(globalThis.Image).toBe(pageImage);
    expect(diagramsIn(view.container)).toHaveLength(0);
    expect(view.container.querySelector("pre code")?.textContent).toContain(
      "Guard8",
    );

    // Drawn, rejected and thrown renders restore it too.
    render.mockResolvedValueOnce({ svg: MERMAID_SVG, diagramType: "x" });
    render.mockRejectedValueOnce(new Error("parse error"));
    render.mockImplementationOnce(() => {
      throw new Error("sync throw");
    });
    renderWithClient(<Markdown>{fence(flowchart("Guard9"))}</Markdown>);
    renderWithClient(<Markdown>{fence(flowchart("Guard10"))}</Markdown>);
    renderWithClient(<Markdown>{fence(flowchart("Guard11"))}</Markdown>);
    await settle();
    await settle();
    await settle();
    expect(render).toHaveBeenCalledTimes(4);
    expect(globalThis.Image).toBe(pageImage);
  });
});

describe("a render past its bound", () => {
  const palette = () => {
    const value = readMermaidPalette();
    if (value === null) throw new Error("no palette");
    return value;
  };

  it("fails, fails later requests at once, and resumes once it settles", async () => {
    const cy = plantCy();
    const realImage = globalThis.Image;
    // What the page looked like each time the recovery signal fired.
    const heard: { mount: boolean | undefined; cy: string | null }[] = [];
    const unsubscribe = onMermaidRecovered(() =>
      heard.push({ mount: mount?.isConnected, cy: cy.getAttribute("id") }),
    );
    const recoveredBefore = mermaidRecoveries();
    const hung = deferred<{ svg: string; diagramType: string }>();
    let mount: HTMLElement | undefined;
    render.mockImplementationOnce((_id, _text, el) => {
      mount = el;
      return hung.promise;
    });
    try {
      const first = renderMermaidSvg(flowchart("Slow"), palette());
      let firstError: unknown;
      const firstOutcome = first.then(
        () => "drawn",
        (e: unknown) => {
          firstError = e;
          return e instanceof Error ? e.message : "rejected";
        },
      );
      await vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS - 1);
      expect(render).toHaveBeenCalledTimes(1);
      expect(mount?.isConnected).toBe(true);
      let early: string | null = null;
      void firstOutcome.then((o) => {
        early = o;
      });
      await Promise.resolve();
      expect(early).toBeNull();
      expect(globalThis.Image).not.toBe(realImage);
      await vi.advanceTimersByTimeAsync(1);
      expect(await firstOutcome).toBe("Diagram took too long to draw");
      // The expired render ran, so it is no refusal; it carries the render.
      expect(firstError).toBeInstanceOf(MermaidTimeoutError);
      expect(firstError).not.toBeInstanceOf(MermaidBusyError);

      // Still stuck: nothing reaches mermaid, and no bound is waited out.
      const start = Date.now();
      const second = renderMermaidSvg(flowchart("Next"), palette());
      let secondError: unknown;
      const secondOutcome = second.then(
        () => "drawn",
        (e: unknown) => {
          secondError = e;
          return "failed";
        },
      );
      // Runs the chain's yields; a wait on a bound would move the clock.
      await vi.runAllTimersAsync();
      expect(await secondOutcome).toBe("failed");
      expect(secondError).toBeInstanceOf(MermaidBusyError);
      expect((secondError as Error).message).toBe(
        "An earlier diagram is still drawing",
      );
      expect(Date.now() - start).toBeLessThan(MERMAID_RENDER_BOUND_MS);
      expect(render).toHaveBeenCalledTimes(1);
      // The stuck render's page changes stay until it settles: the stand-in
      // for `Image` too, so a late image node still fails fast.
      expect(mount?.isConnected).toBe(true);
      expect(cy.hasAttribute("id")).toBe(false);
      expect(globalThis.Image).not.toBe(realImage);
      expect(heard).toEqual([]);
      expect(mermaidRecoveries()).toBe(recoveredBefore);

      hung.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      await vi.runAllTimersAsync();
      expect(mount?.isConnected).toBe(false);
      expect(cy.getAttribute("id")).toBe("cy");
      expect(globalThis.Image).toBe(realImage);
      expect(heard).toEqual([{ mount: false, cy: "cy" }]);
      expect(mermaidRecoveries()).toBe(recoveredBefore + 1);

      render.mockResolvedValueOnce({ svg: MERMAID_SVG, diagramType: "x" });
      await expect(
        renderMermaidSvg(flowchart("After"), palette()),
      ).resolves.toBe(MERMAID_SVG);
      expect(render).toHaveBeenCalledTimes(2);
      // The chain's last yield, before this test's clock goes away.
      await vi.runAllTimersAsync();
      // An ordinary render announces nothing.
      expect(heard).toHaveLength(1);
    } finally {
      unsubscribe();
      hung.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      await vi.runAllTimersAsync();
      globalThis.Image = realImage;
    }
  });

  it("leaves a newer page Image alone when a stuck render settles", async () => {
    const realImage = globalThis.Image;
    const hung = deferred<{ svg: string; diagramType: string }>();
    render.mockImplementationOnce(() => hung.promise);
    const newer = vi.fn() as unknown as typeof Image;
    try {
      void renderMermaidSvg(flowchart("Newer"), palette()).catch(
        () => undefined,
      );
      await vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS);
      globalThis.Image = newer;
      hung.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      await vi.runAllTimersAsync();
      expect(globalThis.Image).toBe(newer);
    } finally {
      hung.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      await vi.runAllTimersAsync();
      globalThis.Image = realImage;
    }
  });

  it.each(["hangs", "draws"])(
    "answers a timed-out source at once until its late answer is cached, while the draw queued behind it %s",
    async (next) => {
      const pal = palette();
      const slow = flowchart(`QueueSlow${next}`);
      const queued = flowchart(`QueueNext${next}`);
      const slowHeld = deferred<{ svg: string; diagramType: string }>();
      const queuedHeld = deferred<{ svg: string; diagramType: string }>();
      render.mockImplementation((_id, text) =>
        text === slow ? slowHeld.promise : queuedHeld.promise,
      );
      const before = mermaidRecoveries();
      const first = requestDiagram(slow, pal);
      void requestDiagram(queued, pal);
      await vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS - 1);
      // Fires just after the bound and before the queue moves on: a second
      // body asks for the timed-out source, then its late answer arrives.
      let answer: DiagramVerdict | undefined;
      let countAtAnswer: number | undefined;
      setTimeout(() => {
        void requestDiagram(slow, pal).then((verdict) => {
          answer = verdict;
          countAtAnswer = mermaidRecoveries();
        });
        slowHeld.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      }, 1);
      try {
        await vi.advanceTimersByTimeAsync(1);
        expect(await first).toBe(PROVISIONAL_FAILURE);
        // Answered before the recovery, so that recovery asks again.
        expect(answer).toBe(PROVISIONAL_FAILURE);
        expect(countAtAnswer).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(mermaidRecoveries()).toBe(before + 1);
        expect(cachedDiagram(slow, pal.key)?.state).toBe("drawn");
        if (next === "draws")
          queuedHeld.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
        await vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS);
        // The timed-out source was drawn once; nothing queued it again.
        expect(render.mock.calls.map(([, text]) => text)).toEqual([
          slow,
          queued,
        ]);
        expect((await requestDiagram(slow, pal)).state).toBe("drawn");
      } finally {
        // No stuck render outlives the test.
        slowHeld.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
        queuedHeld.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
        await vi.runAllTimersAsync();
      }
    },
  );

  it("caches a late rejection as final and lets a refused body draw", async () => {
    const hung = deferred<{ svg: string; diagramType: string }>();
    render.mockImplementationOnce(() => hung.promise);
    render.mockResolvedValue({ svg: MERMAID_SVG, diagramType: "flowchart" });
    let heard = 0;
    const unsubscribe = onMermaidRecovered(() => {
      heard += 1;
    });
    const before = mermaidRecoveries();
    const noteIn = (root: ParentNode) =>
      root.querySelector("[data-mermaid-note]");
    try {
      const failing = renderWithClient(
        <Markdown>{fence(flowchart("LateReject"))}</Markdown>,
      );
      await settle();
      await act(() => vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS));
      await flush();
      const refused = renderWithClient(
        <Markdown>{fence(flowchart("LateRejectOther"))}</Markdown>,
      );
      await settle();
      expect(noteIn(refused.container)).not.toBeNull();
      expect(render).toHaveBeenCalledTimes(1);

      hung.reject(new Error("parse error"));
      await flush();
      await flush();
      expect(heard).toBe(1);
      expect(mermaidRecoveries()).toBe(before + 1);
      // A final failure, never the provisional one that looks the same.
      const cached = cachedDiagram(flowchart("LateReject"), palette().key);
      expect(cached).toEqual({ state: "failed" });
      expect(cached).not.toBe(PROVISIONAL_FAILURE);
      expect(noteIn(failing.container)).not.toBeNull();
      expect(diagramsIn(refused.container)).toHaveLength(1);
      expect(render).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      // Resolved, never rejected: a test that failed before the render took
      // this promise would leave a rejection nobody handles.
      hung.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      await vi.runAllTimersAsync();
    }
  });

  it("refuses a remount at once while stuck, and draws every mounted body once it settles", async () => {
    const hung = deferred<{ svg: string; diagramType: string }>();
    render.mockImplementationOnce(() => hung.promise);
    render.mockResolvedValue({ svg: MERMAID_SVG, diagramType: "flowchart" });
    const stuckSource = fence(flowchart("StuckA"));
    const refusedSource = fence(flowchart("StuckB"));
    const noteIn = (root: ParentNode) =>
      root.querySelector("[data-mermaid-note]");
    // The late answer is cached before anyone hears of the recovery.
    const cachedWhenHeard: unknown[] = [];
    const unsubscribe = onMermaidRecovered(() =>
      cachedWhenHeard.push(
        cachedDiagram(flowchart("StuckA"), palette().key)?.state,
      ),
    );
    try {
      const first = renderWithClient(<Markdown>{stuckSource}</Markdown>);
      await settle();
      await act(() => vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS));
      await flush();
      expect(noteIn(first.container)).not.toBeNull();
      const other = renderWithClient(<Markdown>{refusedSource}</Markdown>);
      await settle();
      expect(noteIn(other.container)).not.toBeNull();

      // A remount of the stuck source is refused too: no second bound to wait.
      first.unmount();
      const start = Date.now();
      const again = renderWithClient(<Markdown>{stuckSource}</Markdown>);
      await settle();
      expect(noteIn(again.container)).not.toBeNull();
      expect(Date.now() - start).toBeLessThan(MERMAID_RENDER_BOUND_MS);
      expect(render).toHaveBeenCalledTimes(1);
      expect(cachedWhenHeard).toEqual([]);

      // Both mounted bodies ask again: only the refused source draws anew.
      hung.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      await flush();
      await flush();
      expect(diagramsIn(again.container)).toHaveLength(1);
      expect(diagramsIn(other.container)).toHaveLength(1);
      expect(noteIn(again.container)).toBeNull();
      expect(render).toHaveBeenCalledTimes(2);
      expect(render.mock.calls[1][1]).toBe(flowchart("StuckB"));
      expect(cachedWhenHeard).toEqual(["drawn"]);
    } finally {
      unsubscribe();
      hung.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
      await vi.runAllTimersAsync();
    }
  });

  it("settles a render inside its bound as drawn, with no stuck state", async () => {
    const quick = deferred<{ svg: string; diagramType: string }>();
    render.mockImplementationOnce(() => quick.promise);
    const first = renderMermaidSvg(flowchart("Quick"), palette());
    await vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS - 1);
    quick.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
    await expect(first).resolves.toBe(MERMAID_SVG);
    // Only the chain's yield is due; the bound's timer was cleared.
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    // Past where the bound would have fired had it been left armed.
    await vi.advanceTimersByTimeAsync(MERMAID_RENDER_BOUND_MS);
    await vi.runAllTimersAsync();
    render.mockResolvedValueOnce({ svg: MERMAID_SVG, diagramType: "x" });
    await expect(
      renderMermaidSvg(flowchart("Quick2"), palette()),
    ).resolves.toBe(MERMAID_SVG);
    await vi.runAllTimersAsync();
  });
});

it("restores the id when the mount can't be appended", async () => {
  const cy = plantCy();
  const append = vi
    .spyOn(document.body, "append")
    .mockImplementationOnce(() => {
      throw new Error("append failed");
    });
  const view = renderWithClient(
    <Markdown>{fence(flowchart("Guard5"))}</Markdown>,
  );
  await settle();
  expect(append).toHaveBeenCalledTimes(1);
  expect(render).not.toHaveBeenCalled();
  expect(cy.getAttribute("id")).toBe("cy");
  expect(diagramsIn(view.container)).toHaveLength(0);
});

it("leaves alone a remembered element removed during the render", async () => {
  const cy = plantCy();
  render.mockImplementation(async () => {
    cy.remove();
    return { svg: MERMAID_SVG, diagramType: "flowchart" };
  });
  const view = renderWithClient(
    <Markdown>{fence(flowchart("Guard3"))}</Markdown>,
  );
  await settle();
  expect(cy.isConnected).toBe(false);
  expect(cy.hasAttribute("id")).toBe(false);
  expect(diagramsIn(view.container)).toHaveLength(1);
});

it("renders a body without one once, with its own mount", async () => {
  let mountDuringRender: unknown;
  // Read here, asserted after the settle: a throw in here would only turn
  // into a failed verdict.
  let connectedDuringRender: boolean | undefined;
  render.mockImplementation(async (_id, _text, mount) => {
    mountDuringRender = mount;
    connectedDuringRender = mount?.isConnected;
    return { svg: MERMAID_SVG, diagramType: "flowchart" };
  });
  const view = renderWithClient(
    <Markdown>{fence(flowchart("Guard4"))}</Markdown>,
  );
  await settle();
  expect(render).toHaveBeenCalledTimes(1);
  const [id, text, mount] = render.mock.calls[0];
  expect(render.mock.calls[0]).toHaveLength(3);
  expect(id).toMatch(/^[A-Za-z][A-Za-z0-9-]*$/);
  expect(text).toBe(flowchart("Guard4"));
  expect(mount).toBe(mountDuringRender);
  expect(connectedDuringRender).toBe(true);
  const el = mount as HTMLElement;
  expect(el.isConnected).toBe(false);
  expect(el.className).toBe("ph-no-capture");
  expect(el.getAttribute("aria-hidden")).toBe("true");
  expect(el.hasAttribute("inert")).toBe(true);
  expect(el.getAttribute("style")?.startsWith("all: initial")).toBe(true);
  expect(diagramsIn(view.container)).toHaveLength(1);
});

describe("an svg mermaid's text measurement leaves on the body", () => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  /** A direct child of the body, removed after the test. */
  const onBody = <E extends Element>(el: E): E => {
    document.body.append(el);
    planted.push(el);
    return el;
  };

  it("is removed after a render that rejects, while what the page had stays", async () => {
    const older = onBody(document.createElementNS(SVG_NS, "svg"));
    let portal: HTMLElement | undefined;
    let measure: Element | undefined;
    render.mockImplementationOnce(async () => {
      // A portal the app opens while the render waits, then the measurement
      // svg a zero-sized box leaves behind when mermaid throws.
      portal = onBody(document.createElement("div"));
      measure = onBody(document.createElementNS(SVG_NS, "svg"));
      measure.append(document.createElementNS(SVG_NS, "text"));
      throw new Error("svg element not in render tree");
    });
    const view = renderWithClient(
      <Markdown>{fence(flowchart("Measured"))}</Markdown>,
    );
    await settle();
    expect(render).toHaveBeenCalledTimes(1);
    expect(diagramsIn(view.container)).toHaveLength(0);
    expect(measure?.isConnected).toBe(false);
    expect(portal?.parentElement).toBe(document.body);
    expect(older.parentElement).toBe(document.body);
    expect(
      Array.from(document.body.children).filter((c) => c.localName === "svg"),
    ).toEqual([older]);
  });
});

it("keeps a direct child of the body holding #cy in place, id restored", async () => {
  const cy = document.createElement("div");
  cy.id = "cy";
  document.body.append(cy);
  planted.push(cy);
  render.mockResolvedValue({ svg: MERMAID_SVG, diagramType: "flowchart" });
  const view = renderWithClient(
    <Markdown>{fence(flowchart("Guard6"))}</Markdown>,
  );
  await settle();
  expect(render).toHaveBeenCalledTimes(1);
  expect(cy.isConnected).toBe(true);
  expect(cy.parentElement).toBe(document.body);
  expect(cy.getAttribute("id")).toBe("cy");
  expect(diagramsIn(view.container)).toHaveLength(1);
});
