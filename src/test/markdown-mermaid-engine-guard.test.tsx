import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import {
  MERMAID_RENDER_BOUND_MS,
  MermaidBusyError,
  renderMermaidSvg,
} from "@/components/markdown/markdown-mermaid-engine";
import { readMermaidPalette } from "@/components/markdown/markdown-mermaid-palette";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  deferred,
  diagramsIn,
  fence,
  flowchart,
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
    null,
    "cyan",
    "x",
    "CY",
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
      value: () => deferred<void>().promise,
    });
  });
  afterEach(() => {
    globalThis.Image = realImage;
    if (realDecode)
      Object.defineProperty(HTMLImageElement.prototype, "decode", realDecode);
    else Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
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
    // The image was a real one, built by the page's constructor.
    expect(built).toHaveLength(1);
    expect(built[0].getAttribute("src")).toBe(
      "https://example.test/never-answers.png",
    );
    await vi.runAllTimersAsync();

    // A later render proceeds.
    render.mockResolvedValueOnce({ svg: MERMAID_SVG, diagramType: "x" });
    await expect(renderMermaidSvg(flowchart("Later"), palette())).resolves.toBe(
      MERMAID_SVG,
    );
    await vi.runAllTimersAsync();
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
    const hung = deferred<{ svg: string; diagramType: string }>();
    let mount: HTMLElement | undefined;
    render.mockImplementationOnce((_id, _text, el) => {
      mount = el;
      return hung.promise;
    });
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
    await vi.advanceTimersByTimeAsync(1);
    expect(await firstOutcome).toBe("Diagram took too long to draw");
    // The expired render ran, so its failure is an ordinary one.
    expect(firstError).toBeInstanceOf(Error);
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
    // The stuck render's page changes stay until it settles.
    expect(mount?.isConnected).toBe(true);
    expect(cy.hasAttribute("id")).toBe(false);

    hung.resolve({ svg: MERMAID_SVG, diagramType: "flowchart" });
    await vi.runAllTimersAsync();
    expect(mount?.isConnected).toBe(false);
    expect(cy.getAttribute("id")).toBe("cy");
    expect(globalThis.Image).toBe(realImage);

    render.mockResolvedValueOnce({ svg: MERMAID_SVG, diagramType: "x" });
    await expect(renderMermaidSvg(flowchart("After"), palette())).resolves.toBe(
      MERMAID_SVG,
    );
    expect(render).toHaveBeenCalledTimes(2);
    // The chain's last yield, before this test's clock goes away.
    await vi.runAllTimersAsync();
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
