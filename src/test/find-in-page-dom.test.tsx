import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  buildRanges,
  collectText,
  hasSearchableProse,
  inView,
  outermostScrollHostOrPane,
  revealRangeBeside,
  scrollHostsOf,
  searchProse,
  wholeInView,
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

describe("a body's ancestors up to the search root", () => {
  it.each([
    ["a closed details", "<details><summary>s</summary>", "</details>"],
    ["a hidden container", "<div hidden>", "</div>"],
    ["an inline display: none", '<div style="display: none">', "</div>"],
    [
      "a hidden section two levels up",
      "<section hidden><div>",
      "</div></section>",
    ],
  ])("skip a body inside %s", (_, open, close) => {
    const root = rootWith(`${open}${body("<p>foo hidden</p>")}${close}`);
    expect(found(root, "foo")).toEqual([]);
    // Control: the same body outside the wrapper is searched.
    const shown = rootWith(body("<p>foo shown</p>"));
    expect(found(shown, "foo")).toEqual(["foo"]);
  });

  it("stop at the search root: a hidden ancestor above it is not read", () => {
    const outer = rootWith('<div class="root"><p>x</p></div>');
    outer.setAttribute("hidden", "");
    const root = outer.querySelector(".root") as HTMLElement;
    root.innerHTML = body("<p>foo</p>");
    expect(found(root, "foo")).toEqual(["foo"]);
  });

  it("an open details above the body is searched", () => {
    const root = rootWith(
      `<details open><summary>s</summary>${body("<p>foo</p>")}</details>`,
    );
    expect(found(root, "foo")).toEqual(["foo"]);
  });
});

describe("a textarea's mirror", () => {
  const mirror = (text: string) =>
    `<div data-find-mirror><pre>${text}</pre></div><textarea>${text}</textarea>`;

  it("is read once, its whitespace exact, and never the textarea itself", () => {
    const root = rootWith(mirror("a  b\ta b\na  b"));
    expect(found(root, "a  b")).toEqual(["a  b", "a  b"]);
    expect(found(root, "a b")).toEqual(["a b"]);
    expect(hasSearchableProse(root)).toBe(true);
  });

  it("joins a pane's other text in document order, a match never crossing into it", () => {
    const root = rootWith(
      `${mirror("foo one")}${body("<p>foo two</p>")}${mirror("foo three")}`,
    );
    expect(foundIn(root, "foo")).toEqual(["foo one", "foo two", "foo three"]);
    expect(found(root, "onefoo")).toEqual([]);
  });

  it("holds nothing under a hidden wrapper, or while its text is blank", () => {
    const hidden = rootWith(`<div hidden>${mirror("foo")}</div>`);
    expect(found(hidden, "foo")).toEqual([]);
    expect(hasSearchableProse(hidden)).toBe(false);
    expect(hasSearchableProse(rootWith(mirror(" \n<br>")))).toBe(false);
  });
});

describe("inline style", () => {
  it("skips text under display: none and visibility: hidden or collapse", () => {
    const root = rootWith(
      body(
        '<p><span style="display:none">foo a</span><span style="visibility: hidden">foo b</span><span style="visibility:collapse">foo c</span><span>foo d</span></p>',
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo d"]);
  });

  it("a nearer visibility: visible shows its text again", () => {
    const root = rootWith(
      body(
        '<div style="visibility:hidden"><p>foo hidden</p><p style="visibility:visible">foo shown</p></div>',
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo shown"]);
  });

  it("visibility: hidden above the body hides it, unless the body undoes it", () => {
    const hidden = rootWith(
      `<div style="visibility:hidden">${body("<p>foo</p>")}</div>`,
    );
    expect(found(hidden, "foo")).toEqual([]);
    const undone = rootWith(
      `<div style="visibility:hidden"><div class="markdown-body" style="visibility:visible"><p>foo</p></div></div>`,
    );
    expect(found(undone, "foo")).toEqual(["foo"]);
  });
});

describe("hasSearchableProse", () => {
  it("is false for a body holding only an image and whitespace", () => {
    expect(
      hasSearchableProse(rootWith(body('<p> <img alt="badge"> </p>\n'))),
    ).toBe(false);
    // Control: one character of text makes it searchable.
    expect(
      hasSearchableProse(rootWith(body('<p> <img alt="badge"> x</p>'))),
    ).toBe(true);
  });
});

describe("block boundaries", () => {
  it.each([
    ["an hr", "foo<hr>bar"],
    ["an empty div", "foo<div></div>bar"],
    ["an empty p", "foo<p></p>bar"],
    ["a block holding text", "foo<p>x</p>bar"],
  ])("%s between two text nodes is a boundary", (_, inner) => {
    const root = rootWith(body(`<div>${inner}</div>`));
    expect(found(root, "foobar")).toEqual([]);
    expect(found(root, "foo")).toEqual(["foo"]);
  });

  it("control: an inline element between them is not", () => {
    const root = rootWith(body("<div>foo<span></span>bar</div>"));
    expect(found(root, "foobar")).toEqual(["foobar"]);
  });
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

describe("where the webview has checkVisibility, the browser decides", () => {
  // A stand-in for layout: `nobox` is display: none (a stylesheet's hidden),
  // `vh` / `vv` set visibility (inherited), `cvh` is content-visibility:
  // hidden. Closed dialogs and titles are display: none, as Chromium's UA has.
  const INLINE = new Set(["span", "em", "strong", "a", "code", "b"]);
  const has = (el: Element, c: string) => el.classList.contains(c);
  // `dib` / `dif` are inline-block / inline-flex (atomic, so containment
  // applies), `dc` is display: contents (no box of its own).
  const display = (el: Element) => {
    if (has(el, "nobox")) return "none";
    if (has(el, "dib")) return "inline-block";
    if (has(el, "dif")) return "inline-flex";
    if (has(el, "dc")) return "contents";
    if (has(el, "di")) return "inline";
    if (el.localName === "title") return "none";
    if (el.localName === "dialog" && !el.hasAttribute("open")) return "none";
    return INLINE.has(el.localName) ? "inline" : "block";
  };
  const contained = (el: Element) =>
    has(el, "cvh") && !["inline", "contents"].includes(display(el));
  const visibility = (el: Element): string => {
    if (has(el, "vh")) return "hidden";
    if (has(el, "vv")) return "visible";
    return el.parentElement ? visibility(el.parentElement) : "visible";
  };
  let calls = { visibility: 0, style: 0, display: 0 };
  let restore: () => void = () => undefined;
  const proto = Element.prototype as { checkVisibility?: () => boolean };

  function stubLayout() {
    calls = { visibility: 0, style: 0, display: 0 };
    // As Chromium answers: false for a boxless contents element, and for any
    // element under one whose content-visibility: hidden applies.
    proto.checkVisibility = function (this: Element) {
      calls.visibility += 1;
      if (display(this) === "contents") return false;
      for (let el: Element | null = this; el; el = el.parentElement)
        if (display(el) === "none") return false;
      for (let el = this.parentElement; el; el = el.parentElement)
        if (contained(el)) return false;
      return true;
    };
    const spy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((el: Element) => {
        calls.style += 1;
        const cv = has(el, "cvh") ? "hidden" : "visible";
        return {
          get display() {
            calls.display += 1;
            return display(el);
          },
          visibility: visibility(el),
          getPropertyValue: (p: string) =>
            p === "content-visibility" ? cv : "",
        } as unknown as CSSStyleDeclaration;
      });
    restore = () => {
      delete proto.checkVisibility;
      spy.mockRestore();
    };
  }
  afterEach(() => restore());

  it.each([
    ["the tag rules", false],
    ["checkVisibility", true],
  ])(
    "an inline image or control parts the words around it (%s)",
    (_, layout) => {
      if (layout) stubLayout();
      const root = rootWith(
        body(
          '<p>build<img class="di" alt="badge">status</p><p>a<button class="di">btn</button>b</p><p>c<textarea class="di">x</textarea>d</p>',
        ),
      );
      expect(found(root, "buildstatus")).toEqual([]);
      expect(
        searchProse(root, "build", { matchCase: false, wholeWord: true }),
      ).toHaveLength(1);
      expect(found(root, "abtn")).toEqual([]);
      expect(found(root, "btnb")).toEqual([]);
      expect(found(root, "btn")).toEqual(["btn"]);
      expect(found(root, "cd")).toEqual([]);
      // Control: an inline element that isn't replaced joins its words.
      expect(
        found(rootWith(body("<p>build<span>status</span></p>")), "buildstatus"),
      ).toEqual(["buildstatus"]);
    },
  );

  it.each([
    [
      "the tag rules",
      false,
      'style="visibility: hidden"',
      'style="visibility: visible"',
      'style="display: none"',
    ],
    ["checkVisibility", true, 'class="vh"', 'class="vv"', 'class="nobox"'],
  ])(
    "invisible non-blank text parts the words around it (%s)",
    (_, layout, hidden, visible, none) => {
      if (layout) stubLayout();
      const parted = rootWith(body(`<p>foo<span ${hidden}>gap</span>bar</p>`));
      expect(found(parted, "foobar")).toEqual([]);
      expect(found(parted, "foo")).toEqual(["foo"]);
      expect(found(parted, "bar")).toEqual(["bar"]);
      // A blank run is read as whitespace, beside other whitespace or alone.
      for (const html of [
        `<p>foo<span ${hidden}> </span>bar</p>`,
        `<p>foo <span ${hidden}> </span>bar</p>`,
      ]) {
        const blank = rootWith(body(html));
        expect(found(blank, "foo bar")).toHaveLength(1);
        expect(found(blank, "foobar")).toEqual([]);
      }
      // Control: content with no box joins its neighbours.
      const joined = rootWith(body(`<p>foo<span ${none}>gap</span>bar</p>`));
      // The range spans the unrendered span, so its DOM text includes it.
      expect(found(joined, "foobar")).toEqual(["foogapbar"]);
      const nested = rootWith(
        body(`<p>foo<span ${hidden}>gap<span ${visible}>mid</span></span></p>`),
      );
      expect(found(nested, "mid")).toEqual(["mid"]);
      expect(found(nested, "foomid")).toEqual([]);
    },
  );

  it("skips text hidden by a class, a closed dialog or an HTML title", () => {
    const html = body(
      '<p>foo one</p><p class="nobox">foo two</p><dialog>foo three</dialog><title>foo four</title>',
    );
    // Control: the tag rules alone count the class-hidden and dialog text.
    expect(found(rootWith(html), "foo").length).toBeGreaterThan(1);
    stubLayout();
    expect(foundIn(rootWith(html), "foo")).toEqual(["foo one"]);
  });

  it("reads inherited visibility, undone by a visible child", () => {
    stubLayout();
    const root = rootWith(
      body('<p class="vh">foo gone <span class="vv">foo back</span></p>'),
    );
    expect(foundIn(root, "foo")).toEqual(["foo back"]);
  });

  it("skips a block's content-visibility: hidden contents but not an inline's", () => {
    stubLayout();
    const root = rootWith(
      body(
        '<div class="cvh">foo block <em>foo nested</em></div><p><span class="cvh">foo inline</span></p>',
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo inline"]);
  });

  it("takes block boundaries from computed display, center included", () => {
    const html = body("<div>foo<center>bar</center></div>");
    // Control: the tag list has no center, so the fallback joins the lines.
    expect(found(rootWith(html), "foobar")).toEqual(["foobar"]);
    stubLayout();
    expect(found(rootWith(html), "foobar")).toEqual([]);
    expect(found(rootWith(body("<p>foo<em>bar</em></p>")), "foobar")).toEqual([
      "foobar",
    ]);
  });

  it("reads each element once per collect: 200 paragraphs", () => {
    stubLayout();
    const root = rootWith(body("<p>foo</p>".repeat(200)));
    calls = { visibility: 0, style: 0, display: 0 };
    expect(found(root, "foo")).toHaveLength(200);
    // One box read each for the root, the body and the 200 paragraphs; one
    // computed style and one display read each for the paragraphs.
    expect(calls).toEqual({ visibility: 202, style: 200, display: 200 });
  });

  it("reads each display once per collect: 200 inline elements in one block", () => {
    stubLayout();
    const root = rootWith(body(`<p>${"<em>foo</em> ".repeat(200)}</p>`));
    calls = { visibility: 0, style: 0, display: 0 };
    expect(found(root, "foo")).toHaveLength(200);
    expect(calls.display).toBe(calls.style);
  });

  it("content-visibility: hidden hides an inline-block's or inline-flex's contents, not an inline's", () => {
    stubLayout();
    const root = rootWith(
      body(
        '<p><span class="dib cvh">foo block</span> <span class="dif cvh">foo flex</span> <span class="cvh">foo inline</span></p>',
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo inline"]);
  });

  it("a contents element takes its parent's answer, never its own", () => {
    stubLayout();
    const root = rootWith(
      body(
        '<div class="cvh">foo hidden <span class="dc">foo wrapped</span></div><p><span class="dc cvh">foo own</span></p><p class="vh"><span class="dc">foo invisible</span></p>',
      ),
    );
    expect(foundIn(root, "foo")).toEqual(["foo own"]);
  });

  it("never collects text in an svg's reference-only containers", () => {
    const html = body(
      "<svg><defs><text>foo defs</text></defs><symbol><text>foo symbol</text></symbol><clipPath><text>foo clip</text></clipPath><mask><text>foo mask</text></mask><pattern><text>foo pattern</text></pattern><marker><text>foo marker</text></marker><linearGradient><text>foo linear</text></linearGradient><radialGradient><text>foo radial</text></radialGradient><text>foo drawn</text></svg>",
    );
    expect(foundIn(rootWith(html), "foo")).toEqual(["foo drawn"]);
    stubLayout();
    expect(foundIn(rootWith(html), "foo")).toEqual(["foo drawn"]);
  });
});

describe("inView", () => {
  /** A button drawn at `rect`, inside a vertical scroller whose visible box
   *  runs from y 12 to 112 when `clip` is set, else straight in the page. */
  function drawnAt(rect: DOMRect, clip: boolean) {
    const host = document.createElement("div");
    if (clip) {
      host.style.overflowY = "auto";
      Object.defineProperty(host, "clientHeight", { value: 100 });
      host.getBoundingClientRect = () => new DOMRect(0, 12, 200, 100);
    }
    const target = document.createElement("button");
    target.getBoundingClientRect = () => rect;
    host.append(target);
    document.body.append(host);
    onTestFinished(() => host.remove());
    return target;
  }

  it("needs an overlap of positive area with a clipping ancestor's visible box", () => {
    // Ending exactly at the top edge, starting exactly at the bottom edge.
    expect(inView(drawnAt(new DOMRect(0, -8, 50, 20), true))).toBe(false);
    expect(inView(drawnAt(new DOMRect(0, 112, 50, 20), true))).toBe(false);
    // Control: one pixel inside on either edge.
    expect(inView(drawnAt(new DOMRect(0, -7, 50, 20), true))).toBe(true);
    expect(inView(drawnAt(new DOMRect(0, 111, 50, 20), true))).toBe(true);
    // Under a pixel showing: a rounded client size can't vouch for it.
    expect(inView(drawnAt(new DOMRect(0, 111.5, 50, 20), true))).toBe(false);
  });

  it("needs an overlap of positive area with the viewport", () => {
    const { innerWidth: w, innerHeight: h } = window;
    for (const rect of [
      new DOMRect(0, h, 50, 20),
      new DOMRect(0, -20, 50, 20),
      new DOMRect(w, 10, 50, 20),
      new DOMRect(-50, 10, 50, 20),
    ])
      expect(inView(drawnAt(rect, false)), JSON.stringify(rect)).toBe(false);
    // Control: one pixel inside the bottom and right edges.
    expect(inView(drawnAt(new DOMRect(0, h - 1, 50, 20), false))).toBe(true);
    expect(inView(drawnAt(new DOMRect(w - 1, 10, 50, 20), false))).toBe(true);
  });

  it("applies the touching rule per axis, by the box's own extent on it", () => {
    const w = window.innerWidth;
    // No width: touching the right edge is enough. A width: it is not.
    expect(inView(drawnAt(new DOMRect(w, 10, 0, 1), false))).toBe(true);
    expect(inView(drawnAt(new DOMRect(w, 10, 1, 0), false))).toBe(false);
  });

  it("answers true for a zero-size box with no layout, under a clipping ancestor", () => {
    const host = document.createElement("div");
    host.style.overflow = "auto";
    const target = document.createElement("button");
    host.append(target);
    document.body.append(host);
    onTestFinished(() => host.remove());
    expect(inView(target)).toBe(true);
  });
});

/** jsdom has no layout for ranges: every one is drawn at `rect()`. */
function drawRanges(rect: () => DOMRect) {
  Range.prototype.getBoundingClientRect = rect;
  onTestFinished(() => {
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });
}

describe("wholeInView of a range", () => {
  it("is cut by the element holding the range, allowing a pixel per edge", () => {
    const root = rootWith("some text");
    root.style.overflowY = "auto";
    Object.defineProperty(root, "clientHeight", { value: 100 });
    root.getBoundingClientRect = () => new DOMRect(0, 12, 200, 100);
    const range = document.createRange();
    range.selectNodeContents(root.firstChild as Text);
    let top = 92;
    drawRanges(() => new DOMRect(0, top, 30, 20));
    expect(wholeInView(range)).toBe(true);
    top = 93;
    expect(wholeInView(range)).toBe(true);
    top = 94;
    expect(wholeInView(range)).toBe(false);
  });
});

describe("revealRangeBeside", () => {
  /** A 100 x 100 px column scrolling 1000 x 1000 px, a 20 px row at (0, 0) of
   *  its content and a range at (`x`, `y`), started where only the range shows. */
  function column(x: number, y: number) {
    const host = rootWith("<div></div><p>match</p>");
    const [row, p] = Array.from(host.children) as HTMLElement[];
    host.style.overflowX = "auto";
    host.style.overflowY = "auto";
    Object.defineProperties(host, {
      clientHeight: { value: 100 },
      clientWidth: { value: 100 },
      scrollHeight: { value: 1000 },
      scrollWidth: { value: 1000 },
    });
    const at = (left: number, top: number, width: number) =>
      new DOMRect(left - host.scrollLeft, top - host.scrollTop, width, 20);
    host.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    row.getBoundingClientRect = () => at(0, 0, 50);
    drawRanges(() => at(x, y, 30));
    host.scrollLeft = 150;
    host.scrollTop = 60;
    const range = document.createRange();
    range.selectNodeContents(p);
    revealRangeBeside(range, row, host);
    return [host.scrollLeft, host.scrollTop];
  }

  it("keeps the move that shows both whole", () => {
    expect(column(60, 70)).toEqual([0, 0]);
  });

  // Control: restore one axis only; red: the other's offset.
  it("puts both axes back when the two can't show together", () => {
    expect(column(200, 130)).toEqual([150, 60]);
  });

  it("moves nothing where ranges have no layout", () => {
    const host = rootWith("<div></div><p>match</p>");
    const range = document.createRange();
    range.selectNodeContents(host.lastElementChild as Element);
    host.style.overflowY = "auto";
    Object.defineProperty(host, "scrollHeight", { value: 1000 });
    const row = host.firstElementChild as HTMLElement;
    row.getBoundingClientRect = () => new DOMRect(0, 300, 50, 20);
    revealRangeBeside(range, row, host);
    expect(host.scrollTop).toBe(0);
  });
});

describe("the scroll hosts above a pane", () => {
  /** Nested divs, outermost first, each with the given vertical overflow
   *  (empty for none), and a pane inside the innermost. */
  function nest(...overflows: string[]) {
    const els = overflows.map((overflow) => {
      const el = document.createElement("div");
      if (overflow) el.style.overflowY = overflow;
      return el;
    });
    els.reduce((outer, inner) => {
      outer.append(inner);
      return inner;
    });
    const pane = document.createElement("div");
    els[els.length - 1].append(pane);
    document.body.append(els[0]);
    onTestFinished(() => els[0].remove());
    return { els, pane };
  }

  it("resolves the outermost of two scrolling ancestors, listing them nearest first", () => {
    const { els, pane } = nest("auto", "", "scroll");
    expect(outermostScrollHostOrPane(pane)).toBe(els[0]);
    expect(scrollHostsOf(pane)).toEqual([els[2], els[0]]);
  });

  it("falls back to the pane when nothing above it scrolls", () => {
    const { pane } = nest("", "");
    expect(outermostScrollHostOrPane(pane)).toBe(pane);
    expect(scrollHostsOf(pane)).toEqual([]);
  });

  it("ignores a clipping ancestor that doesn't scroll, as the app root is", () => {
    const { els, pane } = nest("clip", "hidden", "auto");
    expect(outermostScrollHostOrPane(pane)).toBe(els[2]);
    expect(scrollHostsOf(pane)).toEqual([els[2]]);
  });
});
