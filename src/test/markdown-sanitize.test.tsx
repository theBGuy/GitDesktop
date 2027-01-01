import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import type { MarkdownRefs } from "@/components/markdown/markdown-refs";
import {
  fence,
  flowchart,
  renderWithClient,
} from "./markdown-mermaid-fixtures";

vi.mock("@/components/markdown/markdown-mermaid-engine", async (orig) => ({
  ...(await orig<
    typeof import("@/components/markdown/markdown-mermaid-engine")
  >()),
  renderMermaidSvg: vi.fn(async () => {
    throw new Error("no diagram is drawn here");
  }),
}));

afterEach(cleanup);

const GITHUB: MarkdownRefs = {
  provider: "github",
  repoPath: "C:/repos/app",
  lens: "origin",
};
const GITLAB: MarkdownRefs = { ...GITHUB, provider: "gitlab" };

/** The rendered body. Streaming, so no diagram is asked for. */
function body(text: string, refs?: MarkdownRefs): HTMLElement {
  const { container } = renderWithClient(
    <Markdown streaming refs={refs}>
      {text}
    </Markdown>,
  );
  return container.querySelector(".markdown-body") as HTMLElement;
}

/** Every attribute under `root` whose name matches, as `tag[name=value]`. */
const attrsIn = (root: Element, name: RegExp) =>
  Array.from(root.querySelectorAll("*")).flatMap((el) =>
    Array.from(el.attributes)
      .filter((a) => name.test(a.name))
      .map((a) => `${el.localName}[${a.name}=${a.value}]`),
  );
const OURS_ONLY = /^(style|class|data-.*)$/;

const README = `<h1 align="center">
  <img src="https://example.com/logo.svg" alt="Logo" width="120" height="80">
  <br>Project
</h1>

<p align="center">
  <a href="https://example.com/ci"><img src="https://img.shields.io/badge/ci-passing-green" alt="CI"></a>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.png">
    <img alt="Shot" src="https://example.com/light.png" align="right" width="50%">
  </picture>
</p>

| Left | Mid | Right |
| :--- | :-: | ---: |
| a | b | c |

<details open>
<summary>More</summary>

Press <kbd>Ctrl</kbd>, H<sub>2</sub>O, x<sup>2</sup>.

</details>
`;

describe("what a body keeps", () => {
  it("a README with badges, aligned images and a table", () => {
    const root = body(README, GITHUB);
    const h1 = root.querySelector("h1") as HTMLElement;
    expect(h1.getAttribute("align")).toBe("center");
    const logo = h1.querySelector("img") as HTMLImageElement;
    expect(logo.getAttribute("src")).toBe("https://example.com/logo.svg");
    expect(logo.getAttribute("width")).toBe("120");
    expect(logo.getAttribute("height")).toBe("80");
    expect(root.querySelector("p > a > img")?.getAttribute("alt")).toBe("CI");
    const source = root.querySelector("picture > source");
    expect(source?.getAttribute("srcset")).toBe("https://example.com/dark.png");
    expect(source?.getAttribute("media")).toBe("(prefers-color-scheme: dark)");
    const shot = root.querySelector("picture > img");
    expect(shot?.getAttribute("align")).toBe("right");
    expect(shot?.getAttribute("width")).toBe("50%");
    expect(
      Array.from(root.querySelectorAll("td"), (td) => td.getAttribute("align")),
    ).toEqual(["left", "center", "right"]);
    expect(root.querySelector("details")?.hasAttribute("open")).toBe(true);
    expect(root.querySelector("details > summary")?.textContent).toBe("More");
    expect(root.querySelector("kbd")?.textContent).toBe("Ctrl");
    expect(root.querySelector("sub")?.textContent).toBe("2");
    expect(root.querySelector("sup")?.textContent).toBe("2");
  });

  it("a GitLab body: its references, and its generated blocks without their classes", () => {
    const root = body(
      [
        "Closes #12, see !34 and @jane.",
        "",
        '<div class="gl-alert" data-sourcepos="1:1-2:3" dir="auto"><p>Deployed</p></div>',
        "",
        '<img src="https://gitlab.example.com/uploads/a.png" width="300" class="lazy">',
      ].join("\n"),
      GITLAB,
    );
    expect(
      Array.from(root.querySelectorAll<HTMLElement>("a[data-ref]"), (a) => ({
        ...a.dataset,
      })),
    ).toEqual([
      expect.objectContaining({ ref: "issue", refNum: "12" }),
      expect.objectContaining({ ref: "mr", refNum: "34" }),
      expect.objectContaining({ ref: "user", refUser: "jane" }),
    ]);
    const block = root.querySelector("div") as HTMLElement;
    expect(block.outerHTML).toBe('<div dir="auto"><p>Deployed</p></div>');
    expect(root.querySelector("img")?.getAttribute("width")).toBe("300");
    expect(attrsIn(root, /^class$/)).toEqual([]);
  });

  it("highlighting, on every token of a fence", () => {
    const root = body(
      '```html\n<b class="x">hi</b>\n```\n\n```zz-none\nx\n```',
    );
    const [html, unknown] = root.querySelectorAll("pre > code");
    expect(html.className).toBe("hljs language-html");
    const spans = Array.from(html.querySelectorAll("span"));
    expect(spans.length).toBeGreaterThan(3);
    expect(spans.filter((s) => !s.className.startsWith("hljs-"))).toEqual([]);
    expect(html.textContent).toBe('<b class="x">hi</b>');
    expect(unknown.className).toBe("language-zz-none");
    expect(attrsIn(root, /^data-/)).toEqual([
      "pre[data-code-block=]",
      "pre[data-code-block=]",
    ]);
  });

  it("a mermaid fence as a diagram candidate", () => {
    const pre = body(fence(flowchart("S1"))).querySelector("pre");
    expect(pre?.hasAttribute("data-mermaid-source")).toBe(true);
    expect(pre?.querySelector("code")?.className).toBe("language-mermaid");
  });

  it("an alert as its quote", () => {
    const quote = body("> [!NOTE]\n> Read **this**.").querySelector(
      "blockquote",
    );
    expect(quote?.textContent).toContain("[!NOTE]");
    expect(quote?.querySelector("strong")?.textContent).toBe("this");
  });

  it("a task list's checkboxes, read-only", () => {
    const boxes = Array.from(
      body("- [x] done\n- [ ] open").querySelectorAll("li input"),
      (el) => el as HTMLInputElement,
    );
    expect(boxes.map((b) => [b.type, b.checked, b.disabled])).toEqual([
      ["checkbox", true, true],
      ["checkbox", false, true],
    ]);
  });
});

describe("what a body's own HTML loses", () => {
  it.each([
    [
      "a style attribute",
      '<div style="position:fixed;inset:0">covered</div>',
      "div[style]",
    ],
    [
      "a field group",
      "<fieldset><legend>covered</legend></fieldset>",
      "fieldset,legend",
    ],
    [
      "suggestions",
      "<datalist><option>covered</option></datalist>",
      "datalist",
    ],
    [
      "an option group",
      "<optgroup><option>covered</option></optgroup>",
      "optgroup",
    ],
    ["an output", '<output for="allow">covered</output>', "output"],
    [
      "an image map",
      '<map name="m"><area href="https://example.com" shape="default"></map>covered',
      "map,area",
    ],
    [
      "a Tab stop",
      '<p tabindex="1">covered</p><a href="https://example.com" tabindex="1">x</a>',
      "[tabindex]",
    ],
    [
      "a role and what it owns",
      '<div role="dialog" aria-modal="true" aria-owns="allow" aria-describedby="allow">covered</div>',
      "[role],[aria-modal],[aria-owns],[aria-describedby]",
    ],
    [
      "playing by itself",
      '<video src="https://example.com/a.mp4" autoplay controls></video><audio src="https://example.com/a.mp3" autoplay></audio>covered',
      "[autoplay]",
    ],
    ["a style block", "covered <style>h1{color:red}</style>", "style"],
    ["app classes", '<p class="fixed inset-0 z-50">covered</p>', "[class]"],
    [
      "a highlighter's class",
      '<pre><code class="hljs language-js">covered</code></pre>',
      "[class]",
    ],
    [
      "a file link's path",
      '<span data-gd-file="../../secret">covered</span>',
      "[data-gd-file]",
    ],
    [
      "a reference",
      '<a data-ref="user" data-ref-user="x" href="https://example.com">covered</a>',
      "[data-ref],[data-ref-user]",
    ],
    [
      "a diagram marker",
      '<pre data-mermaid-source><code class="language-mermaid">covered</code></pre>',
      "[data-mermaid-source],[class]",
    ],
    ["a dialog", "<dialog open><p>covered</p></dialog>", "dialog"],
    ["a label", '<label for="allow">covered</label>', "label"],
    ["a button", '<button type="button">covered</button>', "button"],
    [
      "a text box",
      "<textarea data-agent-composer-input>covered</textarea>",
      "textarea",
    ],
    ["a picker", "<select><option>covered</option></select>", "select,option"],
    [
      "inputs, a checkbox included",
      'covered <input value="x"> <input type="checkbox" checked disabled>',
      "input",
    ],
    [
      "an SVG",
      '<svg width="1" height="1" overflow="visible"><rect x="-900" width="2000" height="900"/></svg>\n\ncovered',
      "svg,rect",
    ],
    [
      "MathML",
      '<math><mpadded voffset="-150px"><mtext>x</mtext></mpadded></math>\n\ncovered',
      "math,mpadded",
    ],
  ])("%s", (_, html, gone) => {
    const root = body(html, GITHUB);
    expect(root.querySelectorAll(gone)).toHaveLength(0);
    expect(attrsIn(root, OURS_ONLY)).toEqual([]);
    // The words stay, and a style sheet's never show.
    expect(root.textContent).toContain("covered");
    expect(root.textContent).not.toContain("color:red");
  });

  it("inside a template", () => {
    const root = body(
      '<template><p class="fixed" style="top:0" data-x>t</p></template>',
    );
    const inert = root.querySelector("template") as HTMLTemplateElement;
    expect(inert.content.querySelector("p")?.outerHTML).toBe("<p>t</p>");
  });

  it("a form whose fields shadow the DOM's own methods, without a throw", () => {
    // A browser hands back the field for `form.getAttributeNames`; jsdom doesn't.
    Object.defineProperty(HTMLFormElement.prototype, "getAttributeNames", {
      configurable: true,
      value: document.createElement("input"),
    });
    try {
      const root = body(
        '<form><input name="nodeName"><input name="getAttributeNames"></form>after',
      );
      expect(root.querySelector("form, input")).toBeNull();
      expect(root.textContent).toContain("after");
    } finally {
      Reflect.deleteProperty(HTMLFormElement.prototype, "getAttributeNames");
    }
  });
});

describe("names and links", () => {
  it("keeps a body's label and hidden mark, and prefixes every id and name", () => {
    const root = body(
      '<p id="field">a</p><a name="top">b</a><p id="user-content-c">c</p>' +
        '<a name=" user-content-d ">d</a>' +
        '<a href="https://example.com" aria-label="Docs"><i aria-hidden="true">d</i></a>',
    );
    expect(attrsIn(root, /^(id|name|aria-.*)$/)).toEqual([
      "p[id=user-content-field]",
      "a[name=user-content-top]",
      "p[id=user-content-user-content-c]",
      "a[name=user-content-user-content-d]",
      "a[aria-label=Docs]",
      "i[aria-hidden=true]",
    ]);
  });

  it.each([
    ["#usage", '<h2 id="usage">Target</h2>'],
    ["#user-content-usage", '<h2 id="usage">Target</h2>'],
    ["#caf%C3%A9", '<h2 id="café">Target</h2>'],
    ["#fn1", '<ol><li id="fn1">Target</li></ol>'],
    // An id a document property shadows, which a bare one would lose.
    ["#title", '<h2 id="title">Target</h2>'],
  ])("a link to %s goes to the body's own section", (href, section) => {
    const root = body(`<a href="${href}">go</a>\n\n${section}`);
    const target = Array.from(
      root.querySelectorAll<HTMLElement>("h2, li"),
    ).find((el) => el.textContent === "Target") as HTMLElement;
    const scrolled = vi.fn();
    target.scrollIntoView = scrolled;
    const link = root.querySelector("a") as HTMLElement;
    expect(link.hasAttribute("data-inert-link")).toBe(false);
    fireEvent.click(link);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(target);
  });

  it("keeps an id apart from the same one with GitHub's prefix", () => {
    const root = body(
      '<a href="#usage">one</a> <a href="#user-content-usage">two</a>\n\n' +
        '<h2 id="user-content-usage">Two</h2><h2 id="usage">One</h2>',
    );
    const [two, one] = Array.from(root.querySelectorAll<HTMLElement>("h2"));
    expect(two.id).not.toBe(one.id);
    const [toOne, toTwo] = Array.from(root.querySelectorAll("a"));
    for (const [link, target] of [
      [toOne, one],
      [toTwo, two],
    ] as const) {
      target.scrollIntoView = vi.fn();
      fireEvent.click(link);
      expect(document.activeElement).toBe(target);
    }
  });

  it("a link never goes to an element of the app", () => {
    const app = document.createElement("div");
    app.innerHTML =
      '<p id="field" tabindex="-1">a</p><p id="user-content-field" tabindex="-1">b</p>';
    document.body.append(app);
    try {
      const link = body('<a href="#field">go</a>').querySelector("a");
      expect(link?.hasAttribute("data-inert-link")).toBe(true);
      fireEvent.click(link as HTMLElement);
      expect(app.contains(document.activeElement)).toBe(false);
    } finally {
      app.remove();
    }
  });
});

describe("what a body draws", () => {
  it("is clipped to its box, with room for focus rings and list numbers", () => {
    // jsdom lays nothing out: this pins the class a browser reads.
    expect(body("text").classList).toContain("[clip-path:inset(-4px_-1.5rem)]");
  });

  it("keeps a floated image inside that box", () => {
    const { classList } = body('<img align="right" src="https://e.com/a.png">');
    expect(classList).toContain("after:block");
    expect(classList).toContain("after:clear-both");
  });

  it.each(["canvas", "hr", "marquee", "table"])(
    "keeps a %s with a width of its own no wider than its place",
    (tag) => {
      const root = body(`<${tag} width="4000"></${tag}>`);
      expect(root.querySelector(tag)?.getAttribute("width")).toBe("4000");
      expect(root.classList).toContain(`[&_${tag}]:max-w-full`);
    },
  );

  it("wraps a text that asks never to be wrapped", () => {
    const root = body("<nobr>text</nobr>");
    expect(root.querySelector("nobr")).not.toBeNull();
    expect(root.classList).toContain("[&_nobr]:whitespace-normal");
  });
});

describe("telling our tags from the body's", () => {
  it("mints a new key for each parse", () => {
    const keyIn = () =>
      /data-own="([0-9a-f]{16})"/.exec(
        body("<div title='\n\n```js\nx\n```\n\n<div '>shown</div>")
          .querySelector("div[title]")
          ?.getAttribute("title") ?? "",
      )?.[1];
    const first = keyIn();
    cleanup();
    expect(first).toBeDefined();
    expect(keyIn()).not.toBe(first);
  });

  // Each opens a tag and leaves it for the fence or the list below to close.
  it.each([
    ["attributes", '<div class="fixed" style="top:0" data-gd-file="x"'],
    ["none", "<div"],
    ["a slash", "<div/"],
    ["an open value", '<div class="fixed" title='],
    ["an open quote", '<div class="fixed" title="'],
    ["a guessed mark", '<div data-own="0000000000000000" class="fixed"'],
    ["a tag name", "<div class=fixed>a</div><p"],
    ["an open input", '<input value="x"'],
  ])("a tag left open with %s takes nothing from ours", (_, open) => {
    for (const ours of [
      fence(flowchart("S2")),
      "```js\nlet a = 1;\n```",
      "- [x] done",
      "#12",
    ]) {
      const root = body(`${open}\n\n${ours}`, GITHUB);
      const taken = Array.from(root.querySelectorAll("div, p, input")).filter(
        (el) =>
          el.localName === "input"
            ? el.getAttribute("type") !== "checkbox"
            : el.hasAttribute("class") ||
              Array.from(el.attributes).some((a) => a.name.startsWith("data-")),
      );
      expect(taken.map((el) => el.outerHTML)).toEqual([]);
      expect(attrsIn(root, /^(style|data-own|data-gd-file)$/)).toEqual([]);
      cleanup();
    }
  });

  it("a formatting tag reopened inside a fence keeps no class", () => {
    const root = body(
      '<p><code class="fixed inset-0" data-x></p><table>\n\n```js\nlet a = 1;\n```',
    );
    const inFence = root.querySelectorAll("pre code");
    // The open table keeps the parser from reopening the body's `code` until
    // it is inside our `pre`.
    expect(inFence.length).toBeGreaterThan(1);
    expect(
      Array.from(inFence, (el) => el.className).filter((c) => c !== ""),
    ).toEqual(["hljs language-js"]);
    expect(attrsIn(root, /^data-/)).toEqual(["pre[data-code-block=]"]);
  });

  it("a language name can't smuggle a second class", () => {
    const root = body('```x"y<b fixed inset-0\ncode\n```');
    expect(root.querySelector("code")?.classList).toHaveLength(1);
    expect(root.querySelector("code")?.className).toBe('language-x"y<b');
    expect(root.querySelector("b")).toBeNull();
  });

  it("renders the same text to the same HTML each time", () => {
    const text = `${README}\n\n- [x] #12\n\n\`\`\`js\nlet a = 1;\n\`\`\``;
    const first = body(text, GITHUB).innerHTML;
    cleanup();
    expect(body(text, GITHUB).innerHTML).toBe(first);
    expect(first).not.toContain("data-own");
  });
});
