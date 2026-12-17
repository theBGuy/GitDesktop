import { describe, expect, it } from "vitest";
import { diagramImageFromSvg } from "@/components/markdown/markdown-mermaid-svg";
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
    // The background comes after the stylesheet and before the drawing.
    const kids = Array.from(root.children).map((el) => el.localName);
    expect(kids).toEqual(["style", "rect", "g"]);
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
    expect(kids).toEqual(["title", "desc", "style", "defs", "rect", "g"]);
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
