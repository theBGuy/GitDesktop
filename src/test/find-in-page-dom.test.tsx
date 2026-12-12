import { afterEach, describe, expect, it } from "vitest";
import {
  buildRanges,
  collectText,
  searchProse,
} from "@/features/find/find-dom";
import { findMatches } from "@/features/find/find-text";

const OPTIONS = { matchCase: false, wholeWord: false };

/** A search root holding `html`, attached so ranges and selectors behave as
 *  they do in the app. */
function rootWith(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

const body = (html: string) => `<div class="markdown-body">${html}</div>`;

/** The text of every match of `query` under `root`, in document order. */
function found(root: Element, query: string): string[] {
  return searchProse(root, query, OPTIONS).map((r) => r.toString());
}

/** The parent element's text of each match, to tell same-text matches apart. */
function foundIn(root: Element, query: string): string[] {
  return searchProse(root, query, OPTIONS).map(
    (r) => r.startContainer.parentElement?.textContent ?? "",
  );
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("collectText", () => {
  it("a closed details counts only its first summary", () => {
    const root = rootWith(
      body(
        "<details><summary>foo summary</summary><p>foo inside</p><summary>foo second</summary></details>",
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo summary"]);
  });

  it("an open details counts everything in it", () => {
    const root = rootWith(
      body(
        "<details open><summary>foo summary</summary><p>foo inside</p></details>",
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo summary", "foo inside"]);
  });

  it("skips a hidden subtree", () => {
    const root = rootWith(
      body("<div hidden><p>foo hidden</p></div><p>foo shown</p>"),
    );
    expect(foundIn(root, "foo")).toEqual(["foo shown"]);
  });

  it("skips text outside a prose body", () => {
    const root = rootWith(`<p>foo chrome</p>${body("<p>foo prose</p>")}`);
    expect(foundIn(root, "foo")).toEqual(["foo prose"]);
  });

  it("a br starts a block, so a match never crosses it", () => {
    const root = rootWith(body("<p>foo<br>bar</p>"));
    expect(found(root, "foobar")).toEqual([]);
    expect(found(root, "bar")).toEqual(["bar"]);
  });

  it("two paragraphs are two blocks: no match across them", () => {
    const root = rootWith(body("<p>foo</p><p>bar</p>"));
    expect(found(root, "foobar")).toEqual([]);
  });

  it("a match runs across inline elements in one block", () => {
    const root = rootWith(body("<p>fo<strong>ob</strong>ar</p>"));
    const ranges = searchProse(root, "foobar", OPTIONS);
    expect(ranges).toHaveLength(1);
    expect(ranges[0].toString()).toBe("foobar");
  });

  it("keeps whitespace under pre and folds it elsewhere", () => {
    const root = rootWith(body("<pre>a b</pre><p>a b</p>"));
    expect(foundIn(root, "a  b")).toEqual(["a b"]);
    expect(
      searchProse(root, "a  b", OPTIONS)[0].startContainer.parentElement
        ?.localName,
    ).toBe("p");
    const pre = rootWith(body("<pre>x  y</pre>"));
    expect(found(pre, "x  y")).toEqual(["x  y"]);
  });

  it("two bodies are searched in document order", () => {
    const root = rootWith(
      `${body("<p>foo first</p>")}<p>between</p>${body("<p>foo second</p>")}`,
    );
    expect(foundIn(root, "foo")).toEqual(["foo first", "foo second"]);
  });

  it("a nested prose body is collected once", () => {
    const root = rootWith(body(`<p>foo outer</p>${body("<p>foo inner</p>")}`));
    expect(foundIn(root, "foo")).toEqual(["foo outer", "foo inner"]);
    const { nodes } = collectText(root);
    expect(new Set(nodes).size).toBe(nodes.length);
  });

  it("skips script, style and template text", () => {
    const root = rootWith(
      body(
        "<p>foo shown</p><script>var foo</script><style>.foo {}</style><template></template>",
      ),
    );
    // The parser moves template markup into its content fragment; a node put
    // under the element itself is what the rule has to skip.
    root
      .querySelector("template")
      ?.append(document.createTextNode("foo template"));
    expect(foundIn(root, "foo")).toEqual(["foo shown"]);
  });

  it("skips an inline svg's title, desc, metadata and style but keeps its text", () => {
    const root = rootWith(
      body(
        "<svg><title>foo title</title><desc>foo desc</desc><metadata>foo meta</metadata><style>.foo {}</style><text>foo drawn</text></svg>",
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo drawn"]);
  });

  it("skips option and textarea text", () => {
    const root = rootWith(
      body(
        "<p>foo shown</p><select><option>foo option</option></select><textarea>foo typed</textarea>",
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo shown"]);
  });
});

describe("buildRanges", () => {
  it("builds one range per span over the collected nodes", () => {
    const root = rootWith(body("<p>ab<em>cd</em></p><p>abcd</p>"));
    const { pieces, nodes } = collectText(root);
    const ranges = buildRanges(nodes, findMatches(pieces, "bc", OPTIONS));
    expect(ranges.map((r) => r.toString())).toEqual(["bc", "bc"]);
    expect(ranges[0].startContainer).toBe(nodes[0]);
    expect(ranges[0].endContainer).toBe(nodes[1]);
  });
});
