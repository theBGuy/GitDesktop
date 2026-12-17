import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import {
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
  render.mockImplementation(async (_id, _text, mount) => {
    mountDuringRender = mount;
    expect(mount?.isConnected).toBe(true);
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
  const el = mount as HTMLElement;
  expect(el.isConnected).toBe(false);
  expect(el.className).toBe("ph-no-capture");
  expect(el.getAttribute("aria-hidden")).toBe("true");
  expect(el.hasAttribute("inert")).toBe(true);
  expect(el.getAttribute("style")?.startsWith("all: initial")).toBe(true);
  expect(diagramsIn(view.container)).toHaveLength(1);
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
