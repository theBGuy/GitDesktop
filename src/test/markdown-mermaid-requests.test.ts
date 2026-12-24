// The real mermaid through the engine: what a diagram's source names is never asked for
// while it is laid out. jsdom loads nothing, so what would start a request is recorded.
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { renderMermaidSvg } from "@/components/markdown/markdown-mermaid-engine";
import { readMermaidPalette } from "@/components/markdown/markdown-mermaid-palette";
import { installPalette } from "./markdown-mermaid-fixtures";

const BACKSLASH = String.fromCharCode(92);
const REFUSED = "Diagram images are not loaded";

const asked: string[] = [];
let removePalette: () => void;

/** The first render waits for mermaid itself, longer than the engine's bound allows a
 *  loaded machine. */
beforeAll(async () => {
  removePalette = installPalette();
  // jsdom lays nothing out.
  const box = { x: 0, y: 0, width: 10, height: 10 };
  Object.assign(SVGElement.prototype, {
    getBBox: () => box,
    getComputedTextLength: () => 10,
  });

  const src = Object.getOwnPropertyDescriptor(
    HTMLImageElement.prototype,
    "src",
  );
  vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(
    function (this: HTMLImageElement, url: string) {
      asked.push(url);
      src?.set?.call(this, url);
    },
  );
  const { setAttribute, setAttributeNS } = Element.prototype;
  const watch = (node: Element, name: string, value: string) => {
    if (node.localName === "image" && /href$/.test(name) && node.isConnected)
      asked.push(value);
  };
  vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (
    this: Element,
    name,
    value,
  ) {
    watch(this, name, String(value));
    setAttribute.call(this, name, value);
  });
  vi.spyOn(Element.prototype, "setAttributeNS").mockImplementation(function (
    this: Element,
    space: string | null,
    name: string,
    value: string,
  ) {
    watch(this, name, String(value));
    setAttributeNS.call(this, space, name, value);
  });
  new MutationObserver((records) => {
    for (const { target } of records)
      for (const style of (target as Element).querySelectorAll("svg style"))
        if (/far\.example/.test(style.textContent ?? ""))
          asked.push(style.textContent ?? "");
  }).observe(document.body, { childList: true, subtree: true });
  await vi.waitFor(() => draw("flowchart\n A --> B"), {
    timeout: 60_000,
    interval: 500,
  });
}, 60_000);
afterAll(() => {
  removePalette();
  vi.restoreAllMocks();
  for (const name of ["getBBox", "getComputedTextLength"])
    Reflect.deleteProperty(SVGElement.prototype, name);
});
beforeEach(() => {
  asked.length = 0;
});

function draw(source: string): Promise<string> {
  const palette = readMermaidPalette();
  if (!palette) throw new Error("no palette");
  return renderMermaidSvg(source, palette);
}

it.each([
  ["as an address", "https://far.example/p"],
  ["with one slash", "https:/far.example/p"],
  ["without slashes", "https:far.example/p"],
  ["without a scheme", "//far.example/p"],
  ["in YAML's escapes", `https:${BACKSLASH}x2f${BACKSLASH}x2ffar.example/p`],
  ["with backslashes", `https:${BACKSLASH.repeat(4)}far.example/p`],
])("a flowchart's picture is never asked for (%s)", async (_, url) => {
  await expect(draw(`flowchart\n A@{ img: "${url}" }`)).rejects.toThrow(
    REFUSED,
  );
  await new Promise((resolve) => setTimeout(resolve));
  expect(asked).toEqual([]);
});

it("an actor's icon is never asked for, and its diagram is drawn", async () => {
  const icon = JSON.stringify({ icon: "https://far.example/p" });
  const svg = await draw(
    `sequenceDiagram\n participant A\n properties A: ${icon}\n A->>A: Hello`,
  );
  expect(svg).toContain("<image");
  expect(svg).not.toContain("far.example");
  expect(asked).toEqual([]);
});

it.each([
  ["an address", "background-image:url(https://far.example/p)"],
  ["a quoted one", 'background-image:url("https:far.example/p")'],
  // jsdom's CSS keeps these two only in a custom property.
  ["an escaped name", `--q:u${BACKSLASH}72l(https://far.example/p)`],
  ["a set", '--q:image-set("https://far.example/p" 1x)'],
])("a class with %s in its style isn't drawn", async (_, style) => {
  for (const head of ["stateDiagram-v2\n [*] --> A", "block-beta\n A"])
    await expect(
      draw(`${head}\n classDef x ${style}\n class A x`),
    ).rejects.toThrow(REFUSED);
  expect(asked).toEqual([]);
});

it("a class with a plain style is", async () => {
  const svg = await draw(
    "stateDiagram-v2\n [*] --> A\n classDef x fill:#010203\n class A x",
  );
  expect(svg).toMatch(/fill:\s*(?:#010203|rgb\(1, 2, 3\))/);
});
