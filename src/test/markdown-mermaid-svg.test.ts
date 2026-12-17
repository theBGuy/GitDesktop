import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DIAGRAM_DESCRIPTION_MAX,
  diagramImageFromSvg,
  MERMAID_KEYFRAMES,
  REDUCED_MOTION_CSS,
} from "@/components/markdown/markdown-mermaid-svg";
import { HOSTILE_SVG, MERMAID_SVG } from "./markdown-mermaid-fixtures";

/** The XML the image's data URL carries, parsed back. */
const xmlOf = (src: string) => {
  const prefix = "data:image/svg+xml;charset=utf-8,";
  expect(src.startsWith(prefix)).toBe(true);
  const text = decodeURIComponent(src.slice(prefix.length));
  const doc = new DOMParser().parseFromString(text, "image/svg+xml");
  expect(doc.querySelector("parsererror")).toBeNull();
  return doc.documentElement;
};

describe("diagramImageFromSvg", () => {
  it("writes mermaid's HTML serialization as well-formed, sized SVG", () => {
    const image = diagramImageFromSvg(MERMAID_SVG, "#0a0a0a");
    expect(image).toMatchObject({ width: 123.5, height: 70, title: null });
    const root = xmlOf(image?.src ?? "");
    expect(root.getAttribute("width")).toBe("123.5");
    expect(root.getAttribute("height")).toBe("70");
    expect(root.getAttribute("style") ?? "").not.toContain("max-width");
    // The background comes after the stylesheet and before the drawing; the
    // reduced-motion sheet closes the root.
    const kids = Array.from(root.children).map((el) => el.localName);
    expect(kids).toEqual(["style", "rect", "g", "style"]);
    const rect = root.children[1];
    expect(rect.getAttribute("fill")).toBe("#0a0a0a");
    expect(
      ["x", "y", "width", "height"].map((a) => rect.getAttribute(a)),
    ).toEqual(["-8", "-8", "123.5", "70"]);
    expect(root.querySelector("text")?.textContent).toBe("A\u00a0B");
  });

  it("puts the background after the leading title, desc, style and defs", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20"><title> Flow </title><desc>d</desc><style>a{}</style><defs></defs><g></g></svg>';
    const image = diagramImageFromSvg(svg, "#ffffff");
    expect(image?.title).toBe("Flow");
    const kids = Array.from(xmlOf(image?.src ?? "").children).map(
      (el) => el.localName,
    );
    expect(kids).toEqual([
      "title",
      "desc",
      "style",
      "defs",
      "rect",
      "g",
      "style",
    ]);
  });

  describe("under reduced motion", () => {
    /** mermaid's own sheet first, an edge it animates, a late sheet of its
     *  own, and a label carrying text that reads as markup. */
    const ANIMATED =
      '<svg xmlns="http://www.w3.org/2000/svg" id="m1" viewBox="0 0 10 20"><style>#m1 .edge-animation-fast{animation:dash 20s linear infinite;}@keyframes dash{to{stroke-dashoffset:0;}}</style><g><path class="edge-animation-fast" style="animation:dash 1s linear infinite !important"></path><text>&lt;/style&gt;&lt;style&gt;*{animation:dash 1s}&lt;/style&gt;</text></g><style class="edge-step-style">@media (prefers-reduced-motion: reduce) { #m1 .edge-step-dot { display: none; } }</style></svg>';

    it("closes the image with the module's own stills, after every mermaid sheet", () => {
      const root = xmlOf(diagramImageFromSvg(ANIMATED, "#ffffff")?.src ?? "");
      const sheets = Array.from(root.querySelectorAll("style"));
      expect(sheets).toHaveLength(3);
      const still = sheets[2];
      expect(root.lastElementChild).toBe(still);
      expect(still.textContent).toBe(REDUCED_MOTION_CSS);
      expect(sheets[0].textContent).toContain("@keyframes dash");
      expect(REDUCED_MOTION_CSS).toContain(
        "@media (prefers-reduced-motion: reduce) { @keyframes dash {} @keyframes edge-animation-frame {} }",
      );
      expect(REDUCED_MOTION_CSS).toContain(
        "@layer reduced-motion { @media (prefers-reduced-motion: reduce) { * { animation: none !important; } } }",
      );
    });

    it("keeps a label's markup-looking text inside its label", () => {
      const image = diagramImageFromSvg(ANIMATED, "#ffffff");
      const text = decodeURIComponent(image?.src ?? "");
      // The label's angle brackets stay escaped text, so nothing it holds
      // closes or opens a stylesheet.
      expect(text).toContain(
        "<text>&lt;/style&gt;&lt;style&gt;*{animation:dash 1s}&lt;/style&gt;</text>",
      );
      const root = xmlOf(image?.src ?? "");
      expect(root.querySelectorAll("style")).toHaveLength(3);
      expect(root.querySelector("text")?.textContent).toBe(
        "</style><style>*{animation:dash 1s}</style>",
      );
      expect(text.endsWith(`<style>${REDUCED_MOTION_CSS}</style></svg>`)).toBe(
        true,
      );
    });

    it("stills every keyframes name mermaid's stylesheets define", () => {
      const dir = join(
        process.cwd(),
        "node_modules/mermaid/dist/chunks/mermaid.core",
      );
      const names = new Set<string>();
      for (const file of readdirSync(dir))
        if (file.endsWith(".mjs"))
          for (const [, name] of readFileSync(join(dir, file), "utf8").matchAll(
            /@keyframes\s+([\w-]+)/g,
          ))
            names.add(name);
      expect(names.size).toBeGreaterThan(0);
      expect([...names].sort()).toEqual([...MERMAID_KEYFRAMES].sort());
    });
  });

  it("carries the authored description as one plain line", () => {
    // mermaid's accessibility output: title, then desc, first in the root.
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20" aria-describedby="chart-desc-m"><title id="chart-title-m">Flow</title><desc id="chart-desc-m">  Steps from\n\t start &lt;b&gt;to   end </desc><g><desc>inner</desc></g></svg>';
    const image = diagramImageFromSvg(svg, "#ffffff");
    expect(image?.title).toBe("Flow");
    expect(image?.description).toBe("Steps from start <b>to end");
  });

  it("carries no description when there is none or it is blank", () => {
    expect(diagramImageFromSvg(MERMAID_SVG, "#ffffff")).not.toHaveProperty(
      "description",
    );
    const blank =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20"><desc> \n </desc><g><desc>nested only</desc></g></svg>';
    expect(diagramImageFromSvg(blank, "#ffffff")).not.toHaveProperty(
      "description",
    );
  });

  it("cuts a long description at whole characters", () => {
    const long = `${"a".repeat(DIAGRAM_DESCRIPTION_MAX - 1)}\u{1F600}tail`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 20"><desc>${long}</desc></svg>`;
    const description = diagramImageFromSvg(svg, "#ffffff")?.description;
    expect(Array.from(description ?? "")).toHaveLength(DIAGRAM_DESCRIPTION_MAX);
    expect(description?.endsWith("\u{1F600}")).toBe(true);
  });

  it("keeps a hostile but valid diagram an image", () => {
    const image = diagramImageFromSvg(HOSTILE_SVG, "#ffffff");
    expect(image?.src.startsWith("data:image/svg+xml")).toBe(true);
  });

  it.each([
    ["no svg", "<div>nothing</div>"],
    ["two roots", `${MERMAID_SVG}${MERMAID_SVG}`],
    ["no viewBox", '<svg xmlns="http://www.w3.org/2000/svg"><g></g></svg>'],
    [
      "a zero-width viewBox",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 10"></svg>',
    ],
    [
      "a short viewBox",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10"></svg>',
    ],
  ])("returns null for %s", (_, svg) => {
    expect(diagramImageFromSvg(svg, "#ffffff")).toBeNull();
  });
});
