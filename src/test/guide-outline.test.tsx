import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { afterAll, describe, expect, it } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { GUIDE_SECTIONS } from "@/features/help/content";
import {
  GUIDE_BLOCK_SELECTOR,
  GUIDE_HEADING_SELECTOR,
  type GuidePageText,
  nestHeadings,
  readGuidePage,
} from "@/features/help/guide-outline";
import { resolveBody } from "@/features/help/resolve-body";
import { effectiveBindings } from "@/lib/hotkeys/default-binding";
import { unmockedCommands } from "./setup";

// The outline finds headings and blocks by position, so what it reads from the
// source has to line up with what `<Markdown>` draws, element for element.

afterAll(() => expect(unmockedCommands).toEqual([]));

const TEXT_OWNERS = "h1, h2, h3, p, li, pre";
const plain = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();

/** An element's text without that of the headings and blocks nested in it. */
function ownText(el: Element): string {
  let out = "";
  for (const node of el.childNodes) {
    if (node instanceof Element) {
      if (node.localName === "br") out += " ";
      else if (!node.matches(TEXT_OWNERS)) out += ownText(node);
    } else out += node.textContent;
  }
  return out;
}

function draw(body: string): HTMLElement {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Markdown>{body}</Markdown>
    </QueryClientProvider>,
  ).container;
}

/** Reads `body` and compares it with the page drawn from it. */
function expectMatchesDrawn(body: string): GuidePageText {
  const page = readGuidePage(body);
  const root = draw(body);

  const headings = [...root.querySelectorAll(GUIDE_HEADING_SELECTOR)];
  expect(
    headings.map((h) => ({
      level: Number(h.localName.slice(1)),
      text: plain(ownText(h)),
    })),
    "headings",
  ).toEqual(page.headings);

  let above = -1;
  const headingOf = new Map<Element, number>();
  for (const el of root.querySelectorAll(
    `${GUIDE_HEADING_SELECTOR}, ${GUIDE_BLOCK_SELECTOR}`,
  )) {
    if (el.matches(GUIDE_HEADING_SELECTOR)) above++;
    else headingOf.set(el, above);
  }
  const drawn = [...root.querySelectorAll(GUIDE_BLOCK_SELECTOR)]
    .map((el, position) => ({
      position,
      heading: headingOf.get(el),
      text: plain(ownText(el)),
    }))
    .filter((b) => b.text !== "");
  expect(
    drawn,
    "blocks: every element with text of its own, at its position",
  ).toEqual(
    page.blocks.map(({ position, heading, text }) => ({
      position,
      heading,
      text,
    })),
  );
  for (const { lead, text } of page.blocks)
    if (lead !== null) expect(text.startsWith(lead)).toBe(true);

  expect(plain(root.querySelector("h1")?.textContent ?? ""), "title").toBe(
    page.title,
  );

  // Text anywhere else is a shape the module doesn't read.
  const strays: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (plain(node.textContent) && !node.parentElement?.closest(TEXT_OWNERS))
      strays.push(plain(node.textContent));
  }
  expect(strays, "text outside any heading or block").toEqual([]);
  return page;
}

describe("a page's outline against the page as drawn", () => {
  const bindings = effectiveBindings({});
  it.each(
    [true, false].flatMap((ai) =>
      GUIDE_SECTIONS.filter((s) => ai || !s.ai).map((s) => ({
        id: s.id,
        ai,
        body: s.body,
      })),
    ),
  )("$id (AI shown: $ai)", ({ ai, body }) => {
    const page = expectMatchesDrawn(resolveBody(body, ai, bindings));
    expect(page.title).not.toBe("");
    expect(page.blocks.length).toBeGreaterThan(0);
    // The outline's entries and the reader's place go by a heading's text.
    const texts = page.headings.map((h) => h.text);
    expect(texts.filter((t, i) => texts.indexOf(t) !== i)).toEqual([]);
  });
});

describe("the outline's nesting", () => {
  it.each([
    ["none", [], []],
    ["level 2 alone", [2, 2], ["0:", "1:"]],
    ["level 3 under the last level 2", [2, 3, 3, 2, 3], ["0:1,2", "3:4"]],
    ["level 3 before any level 2", [3, 3, 2, 3], ["0:", "1:", "2:3"]],
  ])("%s", (_, levels, nested) => {
    expect(
      nestHeadings(
        levels.map((level, i) => ({ level: level as 2 | 3, text: `H${i}` })),
      ).map(({ heading, under }) => `${heading}:${under}`),
    ).toEqual(nested);
  });
});

describe("shapes a guide body may take", () => {
  const texts = (page: GuidePageText) => page.blocks.map((b) => b.text);

  it("an empty body", () => {
    expect(expectMatchesDrawn("")).toEqual({
      title: "",
      headings: [],
      blocks: [],
    });
  });

  it("level 3 headings, equal texts and a second title", () => {
    const page = expectMatchesDrawn(
      "# Page\n\nintro\n\n## Same\n\none\n\n### Under\n\ntwo\n\n## Same\n\n# Second\n\nthree",
    );
    expect(page.title).toBe("Page");
    expect(page.headings).toEqual([
      { level: 2, text: "Same" },
      { level: 3, text: "Under" },
      { level: 2, text: "Same" },
    ]);
    expect(page.blocks.map((b) => [b.text, b.heading])).toEqual([
      ["intro", -1],
      ["one", 0],
      ["two", 1],
      ["three", 2],
    ]);
  });

  it("no entry for a level 4 heading", () => {
    expect(readGuidePage("#### Deep\n\ntext").headings).toEqual([]);
  });

  it("a heading, a fence and a nested list inside a list item", () => {
    const page = expectMatchesDrawn(
      "- **Lead** rest\n  ## Inside\n  - nested **b**\n    - deeper\n  ```\n  code\n  ```\n- next",
    );
    expect(page.headings).toEqual([{ level: 2, text: "Inside" }]);
    expect(page.blocks).toEqual([
      { position: 0, heading: -1, lead: "Lead", text: "Lead rest" },
      { position: 1, heading: 0, lead: null, text: "nested b" },
      { position: 2, heading: 0, lead: null, text: "deeper" },
      { position: 3, heading: 0, lead: null, text: "code" },
      { position: 4, heading: 0, lead: null, text: "next" },
    ]);
  });

  it("a list item whose text goes on after a fence", () => {
    const page = expectMatchesDrawn(
      "- before\n  ```\n  code\n  ```\n  after\n",
    );
    expect(texts(page)).toEqual(["before after", "code"]);
  });

  it("a loose list, whose items hold their text in paragraphs", () => {
    const page = expectMatchesDrawn(
      "- **One.** first\n\n- two\n\n  more\n\nend",
    );
    expect(page.blocks).toEqual([
      { position: 1, heading: -1, lead: "One.", text: "One. first" },
      { position: 3, heading: -1, lead: null, text: "two" },
      { position: 4, heading: -1, lead: null, text: "more" },
      { position: 5, heading: -1, lead: null, text: "end" },
    ]);
  });

  it("a blockquote with a list", () => {
    const page = expectMatchesDrawn(
      "before\n\n> quoted\n> - item\n>\n> ## Quoted heading\n\nafter",
    );
    expect(texts(page)).toEqual(["before", "quoted", "item", "after"]);
    expect(page.headings).toEqual([{ level: 2, text: "Quoted heading" }]);
  });

  it("a fence whose text looks like Markdown", () => {
    const page = expectMatchesDrawn(
      "```sh\n## not a heading\n- **not** an item &amp;\n```\n\nafter",
    );
    expect(page.headings).toEqual([]);
    expect(texts(page)).toEqual([
      "## not a heading - **not** an item &amp;",
      "after",
    ]);
  });

  it("bold, code and link text inside a heading", () => {
    const page = expectMatchesDrawn(
      "## The **bold** `code` [link](https://example.com) *em*",
    );
    expect(page.headings).toEqual([
      { level: 2, text: "The bold code link em" },
    ]);
  });

  it("entities, decoded in text and literal in code", () => {
    const page = expectMatchesDrawn(
      "a &amp; b &lt;c&gt; &quot;d&quot; e&nbsp;f &#39;g&#x27; &amp;lt; `&lt;x>` \\<y",
    );
    expect(texts(page)).toEqual(["a & b <c> \"d\" e f 'g' &lt; &lt;x> <y"]);
  });

  it("a hard line break, a wrapped line and an unknown inline tag", () => {
    const page = expectMatchesDrawn(
      "first  \nsecond\nthird <parent> fourth <unknown>kept</unknown>",
    );
    expect(texts(page)).toEqual(["first second third fourth kept"]);
  });

  it("a bold run counts as a lead only at the start", () => {
    const page = expectMatchesDrawn(
      "**All of it**\n\nnot **here**\n\n- [ ] **Task** to do\n- `code` **no**",
    );
    expect(page.blocks.map((b) => b.lead)).toEqual([
      "All of it",
      null,
      "Task",
      null,
    ]);
  });
});
