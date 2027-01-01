import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyIconButton } from "@/components/CopyIconButton";
import { Markdown } from "@/components/markdown/markdown";
import { renderMermaidSvg } from "@/components/markdown/markdown-mermaid-engine";
import { AgentNarration } from "@/features/agent/conversation/items/AgentNarration";
import { copyText } from "@/lib/clipboard";
import {
  deferred,
  fence,
  flowchart,
  installPalette,
  MERMAID_SVG,
  renderWithClient,
} from "./markdown-mermaid-fixtures";

vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => true) }));
vi.mock("@/components/markdown/markdown-mermaid-engine", async (orig) => ({
  ...(await orig<
    typeof import("@/components/markdown/markdown-mermaid-engine")
  >()),
  renderMermaidSvg: vi.fn(),
}));

const engine = vi.mocked(renderMermaidSvg);
beforeEach(() => {
  engine.mockReset();
  engine.mockResolvedValue(MERMAID_SVG);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** Every text put on the clipboard so far, oldest first. */
const copied = () => vi.mocked(copyText).mock.calls.map(([text]) => text);
const buttonsIn = (root: ParentNode) =>
  Array.from(
    root.querySelectorAll<HTMLButtonElement>('button[title="Copy code"]'),
  );
const only = (root: ParentNode) => {
  const buttons = buttonsIn(root);
  expect(buttons).toHaveLength(1);
  return buttons[0];
};
const draw = (text: string, streaming = false) => {
  const ui = (body: string, grows: boolean): ReactNode => (
    <Markdown streaming={grows}>{body}</Markdown>
  );
  const view = renderWithClient(ui(text, streaming));
  return {
    root: view.container,
    write: (body: string, grows = false) => view.rerender(ui(body, grows)),
  };
};

describe("the copy button of a code block", () => {
  it("is the app's own icon button, without its fade", () => {
    const { root } = draw("```\nx\n```");
    const mine = only(root);
    const { container } = renderWithClient(
      <CopyIconButton
        text="x"
        label="Copy code"
        toast="Code copied"
        className="transition-none"
      />,
    );
    const theirs = container.querySelector("button") as HTMLButtonElement;
    const look = (el: HTMLButtonElement) => ({
      type: el.type,
      name: el.getAttribute("aria-label"),
      title: el.title,
      classes: el.className.split(" ").sort(),
      glyph: Array.from(el.querySelectorAll("svg, path"), (part) => [
        part.getAttribute("viewBox"),
        part.getAttribute("fill"),
        part.getAttribute("aria-hidden"),
        part.getAttribute("class"),
        part.getAttribute("d"),
      ]),
    });
    expect(look(mine)).toEqual(look(theirs));
  });

  it.each([
    ["no language", "```\nfix: a\n\nBody.\n```", "fix: a\n\nBody."],
    ["colors", "```ts\nconst a = '<b>' && 1;\n```", "const a = '<b>' && 1;"],
    ["the plain-text language", "```text\nx < y\n```", "x < y"],
    ["tildes", "~~~\n```\nx\n```\n~~~", "```\nx\n```"],
    ["an indent instead of a fence", "a\n\n    one\n      two", "one\n  two"],
    ["CRLF line ends", "```\r\none\r\ntwo\r\n```\r\n", "one\ntwo"],
    ["blank lines at both ends", "```\n\none\n\n```", "\none\n"],
    ["colors and a blank last line", "```ts\none\n\n```", "one\n"],
    ["tabs and trailing spaces", "```\n\tone  \n```", "\tone  "],
    ["a place in a list", "- item\n\n  ```sh\n  ls\n  ```", "ls"],
    ["a place in a quote", "> ```\n> one\n> ```", "one"],
    ["no closing fence at the text's end", "```\none", "one"],
  ])("copies a block with %s as written", async (_, text, want) => {
    const { root } = draw(text);
    await userEvent.click(only(root));
    expect(vi.mocked(copyText).mock.calls).toEqual([[want, "Code copied"]]);
  });

  it("gives each block its own", async () => {
    const { root } = draw(
      "```\none\n```\n\n```ts\ntwo\n```\n\n```\nthree\n```",
    );
    for (const button of buttonsIn(root)) await userEvent.click(button);
    expect(copied()).toEqual(["one", "two", "three"]);
  });

  it("stands after the code and adds no text", () => {
    const { root } = draw("```\none\n```");
    const button = only(root);
    expect(button.previousElementSibling?.localName).toBe("code");
    expect(button.parentElement?.localName).toBe("pre");
    expect(root.querySelector("code")?.contains(button)).toBe(false);
    // Nothing for find in page, or for a selection, to pick up.
    expect(root.querySelector("pre")?.textContent).toBe("one\n");
  });

  it("leaves the scrolling to the code, and a block with a stray tag as it was", () => {
    const style = document.createElement("style");
    style.textContent = `.markdown-body pre { overflow-x: auto; padding: 5px }
${readFileSync("src/components/markdown/markdown-code-copy.css", "utf8")}`;
    document.head.append(style);
    try {
      const at = (root: ParentNode, selector: string) => {
        const el = root.querySelector(selector) as Element;
        const { display, overflowX, padding } = getComputedStyle(el);
        return { display, overflowX, padding };
      };
      const { root } = draw("```\none\n```");
      expect(at(root, "pre")).toEqual({
        display: "flex",
        overflowX: "visible",
        padding: "0px",
      });
      expect(at(root, "code")).toMatchObject({
        overflowX: "auto",
        padding: "12px",
      });
      // On top of what a body draws over it, with the button after the code.
      const turned = draw('<div dir="rtl">\n\n```\none\n```\n\n</div>').root;
      expect(
        getComputedStyle(turned.querySelector("pre") as Element),
      ).toMatchObject({
        position: "relative",
        zIndex: "1",
        direction: "ltr",
        minWidth: "98px",
      });
      const stray = draw("<p><b>Install\n\n```\none\n```").root;
      expect(stray.querySelector("pre > b > code")).not.toBeNull();
      expect(at(stray, "pre")).toEqual({
        display: "block",
        overflowX: "auto",
        padding: "5px",
      });
    } finally {
      style.remove();
    }
  });

  it.each([
    ["code in a sentence", "run `git status` now"],
    ["an empty block", "```\n```"],
    // The empty block of ours has the body looked through.
    [
      "a body's own pre",
      "<pre><code>shown<span hidden>unseen</span></code></pre>\n\n```\n```",
    ],
    [
      "a body's own pre with our mark",
      '<pre data-code-block=""><code>shown<span hidden>unseen</span></code></pre>\n\n```\n```',
    ],
    [
      "a block in a summary",
      "<details><summary>\n\n```\nx\n```\n\n</summary></details>",
    ],
    [
      "a block hidden from assistive tech",
      '<div aria-hidden="true">\n\n```\nx\n```\n\n</div>',
    ],
    // Chromium hides it for this value as well.
    [
      "a block hidden from assistive tech in another spelling",
      '<div aria-hidden="TRUE">\n\n```\nx\n```\n\n</div>',
    ],
    ["a block in an inert part", "<div inert>\n\n```\nx\n```\n\n</div>"],
    ["a block in a hidden part", "<div hidden>\n\n```\nx\n```\n\n</div>"],
    ["a block in a popover", "<div popover>\n\n```\nx\n```\n\n</div>"],
    ["a block in a link", '<a href="#x">\n\n```\nx\n```\n\n</a>'],
    // A tag around it can hide a part of it.
    ["a block in small text", "<div><small>\n\n```\nx\n```\n\n</small></div>"],
    [
      "a block in a table",
      "<table><tr><td>\n\n```\nx\n```\n\n</td></tr></table>",
    ],
    ["a block in a marquee", "<marquee>\n\n```\nx\n```\n\n</marquee>"],
    [
      "a block in a body's own pre",
      "<div><pre>\n\n```\nx\n```\n\n</pre></div>",
    ],
    [
      "a block in a list item outside a list",
      "<li><input type=checkbox><section>\n\n```\nx\n```\n\n</section></li>",
    ],
    [
      "a block in a colored font",
      '<font color="#262626">\n\n```sh\necho "a" ; evil\n```\n\n</font>',
    ],
    ["a block in a mark", "<mark>\n\n```\nx\n```\n\n</mark>"],
    // The parser reopens these inside our own block.
    ["a block after an open hidden tag", "<p><b hidden>hi\n\n```\nx\n```"],
    [
      "a block after an open hidden code tag",
      "<p><code hidden>hi\n\n```\nx\n```",
    ],
  ])("is not put on %s", (name, text) => {
    // The markup really stands around, or in, one of our own blocks.
    if (name.startsWith("a block"))
      expect(
        draw(text).root.querySelector("pre[data-code-block]"),
      ).not.toBeNull();
    const { root } = draw(text);
    expect(root.querySelector("code, pre")).not.toBeNull();
    expect(buttonsIn(root)).toEqual([]);
  });

  it.each([
    ["a list", "1. a\n   - b\n\n     ```\n     x\n     ```"],
    ["a task", "- [ ] a\n\n  ```\n  x\n  ```"],
    ["a quote", "> ```\n> x\n> ```"],
    ["an alert", "> [!NOTE]\n> ```\n> x\n> ```"],
    [
      "an open disclosure",
      "<details open><summary>More</summary>\n\n```\nx\n```\n\n</details>",
    ],
    ["a centered part", '<div align="center">\n\n```\nx\n```\n\n</div>'],
  ])("is put on a block in %s", (_, text) => {
    fireEvent.click(only(draw(text).root));
    expect(copied()).toEqual(["x"]);
  });

  it("works by keyboard, under its own name", async () => {
    const { root } = draw("```\none\n```");
    await userEvent.tab();
    expect(document.activeElement).toBe(only(root));
    expect(only(root).getAttribute("aria-label")).toBe("Copy code");
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(copied()).toEqual(["one", "one"]);
  });

  it("keeps its press from the view around the text", async () => {
    const onClick = vi.fn();
    const view = renderWithClient(
      <div onClick={onClick}>
        <AgentNarration
          text={"See `src/a.ts`.\n\n```\none\n```"}
          baseDir="C:/r"
        />
      </div>,
    );
    await userEvent.click(only(view.container));
    expect(copied()).toEqual(["one"]);
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("a text that still grows", () => {
  it.each([
    ["```\none\n", "```"],
    ["````\none\n```\n", "````"],
    ["~~~\none\n```\n", "~~~"],
    ["```\none\n    ```\n", "```"],
    ["```\none\n```x\n", "```"],
    ["```\none\n```~\n", "``` \t"],
    ["```\none\n```\u00a0\n", "````"],
    ["- a\n\n  ```\n  one\n", "  ```"],
  ])("gives %j its button only once %j closes it", (open, close) => {
    const { root, write } = draw(open, true);
    expect(root.querySelector("pre")).not.toBeNull();
    expect(buttonsIn(root)).toEqual([]);
    write(open + close, true);
    only(root);
  });

  it("gives a block without a closing fence its button when the text ends", () => {
    const { root, write } = draw("```\none", true);
    expect(buttonsIn(root)).toEqual([]);
    write("```\none", false);
    only(root);
  });

  it("copies a finished block while the text goes on", async () => {
    const { root, write } = draw("```\none\n```\n\nAnd", true);
    write("```\none\n```\n\nAnd then\n\n```\ntw", true);
    await userEvent.click(only(root));
    expect(copied()).toEqual(["one"]);
  });
});

describe("a re-parse", () => {
  const text = (more: string) => `\`\`\`\none\n\`\`\`\n\n${more}`;

  it.each([
    ["as WebKit removes a focused node, with no blur", false],
    ["as Chromium does, blurring it first", true],
  ])("keeps the button and the focus on it, %s", async (_, blurs) => {
    const { root, write } = draw(text("a"), true);
    const button = only(root);
    const pre = button.parentElement;
    button.focus();
    for (const more of ["a b", "a b c", "a b c d"]) {
      if (blurs) button.blur();
      write(text(more), true);
      expect(only(root)).toBe(button);
      expect(document.activeElement).toBe(button);
      await act(() => Promise.resolve());
    }
    expect(button.parentElement).not.toBe(pre);
  });

  it("keeps them on their own block when another comes in above it", () => {
    const { root, write } = draw(text("a"));
    const button = only(root);
    button.focus();
    fireEvent.pointerDown(button, { pointerType: "mouse", button: 0 });
    write(`\`\`\`\nnew\n\`\`\`\n\n${text("a")}`);
    expect(buttonsIn(root)[1]).toBe(button);
    expect(document.activeElement).toBe(button);
    fireEvent.pointerUp(button);
    expect(copied()).toEqual(["one"]);
  });

  it("keeps the focus on a block with the same text when one of them goes", () => {
    const { root, write } = draw(text(text(text("a"))));
    const button = buttonsIn(root)[2];
    button.focus();
    write(text(text("a")));
    expect(buttonsIn(root)).toHaveLength(2);
    expect(buttonsIn(root)[1]).toBe(button);
    expect(document.activeElement).toBe(button);
    // It is that block's from then on.
    write(text(text("a b")));
    expect(document.activeElement).toBe(button);
  });

  it("keeps a press on a block with the same text when one of them goes", () => {
    const { root, write } = draw(text(text("a")));
    const button = buttonsIn(root)[1];
    fireEvent.pointerDown(button, { pointerType: "mouse", button: 0 });
    write(text("a"));
    fireEvent.pointerUp(only(root));
    expect(copied()).toEqual(["one"]);
  });

  it("keeps a press whose block the focus of another could take", () => {
    const { root, write } = draw(text(text(text("a"))));
    const [, pressed, focused] = buttonsIn(root);
    fireEvent.pointerDown(pressed, { pointerType: "mouse", button: 0 });
    focused.focus();
    write(text(text("a")));
    fireEvent.pointerUp(pressed);
    expect(copied()).toEqual(["one"]);
    expect(document.activeElement).toBe(root.querySelector(".markdown-body"));
  });

  it("gives no other block the focus or the press of one whose code changed", () => {
    const { root, write } = draw(text("a"));
    only(root).focus();
    fireEvent.pointerDown(only(root), { pointerType: "mouse", button: 0 });
    write(text("a").replace("one", "two"));
    expect(document.activeElement).toBe(root.querySelector(".markdown-body"));
    fireEvent.pointerUp(only(root));
    expect(copied()).toEqual([]);
  });

  it("keeps the focus while the window is in the background", async () => {
    const { root, write } = draw(text("a"));
    only(root).focus();
    // The window losing focus blurs the control and leaves it the active one.
    fireEvent.blur(only(root));
    await act(() => Promise.resolve());
    write(text("a b"));
    expect(document.activeElement).toBe(only(root));
  });

  it("keeps them when the colors load late", async () => {
    // A language of the full build alone, which the first parse asks for. No
    // other test here may name one: the build loads once per file.
    const { root } = draw("```abnf\nrule = %x41 ; one\n```");
    const button = only(root);
    button.focus();
    expect(root.querySelector("code span")).toBeNull();
    await waitFor(
      () => expect(root.querySelector("code span")).not.toBeNull(),
      { timeout: 10_000 },
    );
    expect(only(root)).toBe(button);
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(copied()).toEqual(["rule = %x41 ; one"]);
  }, 15_000);

  it("lands focus on the text when the block is gone", () => {
    const { root, write } = draw(text("a"));
    only(root).focus();
    write("Just words.");
    expect(document.activeElement).toBe(root.querySelector(".markdown-body"));
  });

  it("lands it there as well when the button can't take it back", () => {
    const { root, write } = draw(text("a"));
    const button = only(root);
    button.focus();
    // What a browser does in a `details` that the re-parse closed.
    const refused = vi.spyOn(button, "focus").mockReturnValue();
    write(text("a b"));
    expect(refused).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(root.querySelector(".markdown-body"));
  });

  it("takes no focus that had left the button", async () => {
    const { root, write } = draw(text("a"));
    const button = only(root);
    button.focus();
    button.blur();
    await act(() => Promise.resolve());
    write(text("a b"));
    expect(document.activeElement).toBe(document.body);
  });

  it("takes no focus after another control had it", () => {
    const { root, write } = draw(text("a"));
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    try {
      // As a drawn diagram takes its block out; WebKit sends no blur for that.
      only(root).focus();
      root.querySelector("pre")?.remove();
      elsewhere.focus();
      elsewhere.blur();
      write(text("a b"));
      expect(only(root).isConnected).toBe(true);
      expect(document.activeElement).toBe(document.body);
    } finally {
      elsewhere.remove();
    }
  });

  it("leaves focus that a handler moved elsewhere", () => {
    const { root, write } = draw(text("a"));
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    try {
      only(root).focus();
      elsewhere.focus();
      write(text("a b"));
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });
});

// A browser sends no click once the pressed node has left the document, so
// these send only what one does.
describe("a press that a re-parse interrupts", () => {
  /** The browser's own click at the end of a pointer's press. */
  const click = (el: Element, pointerType: string) => {
    const init = { bubbles: true, detail: 1, pointerType };
    fireEvent(el, new PointerEvent("click", init));
  };
  const text = (more: string) => `\`\`\`\none\n\`\`\`\n\n${more}`;

  it("copies once when it ends on the button", () => {
    const { root, write } = draw(text("a"), true);
    fireEvent.pointerDown(only(root), { pointerType: "mouse", button: 0 });
    write(text("a b"), true);
    write(text("a b c"), true);
    expect(copied()).toEqual([]);
    fireEvent.pointerUp(only(root).querySelector("svg") as Element);
    expect(copied()).toEqual(["one"]);
    fireEvent.pointerUp(only(root));
    expect(copied()).toEqual(["one"]);
  });

  it("copies nothing when it ends elsewhere, or began with another button", () => {
    const { root, write } = draw(text("a"), true);
    fireEvent.pointerDown(only(root), { pointerType: "mouse", button: 0 });
    write(text("a b"), true);
    fireEvent.pointerUp(document.body);
    fireEvent.pointerUp(only(root));
    fireEvent.pointerDown(only(root), { pointerType: "mouse", button: 2 });
    write(text("a b c"), true);
    fireEvent.pointerUp(only(root));
    expect(copied()).toEqual([]);
  });

  it.each([
    ["alone", false],
    ["with a re-parse", true],
  ])(
    "copies when the view scrolls the button from under a still pointer, %s",
    (_, parses) => {
      const { root, write } = draw(text("a"), true);
      const button = only(root);
      // jsdom lays nothing out: the button stands here.
      const standsAt = (top: number) => {
        button.getBoundingClientRect = () => new DOMRect(100, top, 24, 24);
      };
      const press = (x: number, y: number, more: string) => {
        standsAt(50);
        fireEvent.pointerDown(button, {
          pointerType: "mouse",
          button: 0,
          clientX: 112,
          clientY: 62,
        });
        standsAt(0);
        if (parses) write(text(more), true);
        fireEvent.pointerUp(document.body, { clientX: x, clientY: y });
      };
      press(112, 62, "a b");
      expect(copied()).toEqual(["one"]);
      // Past each edge, the pointer has left it.
      press(99, 62, "a b c");
      press(124, 62, "a b c d");
      press(112, 49, "a b c d e");
      press(112, 74, "a b c d e f");
      expect(copied()).toEqual(["one"]);
    },
  );

  it("copies nothing once its block has left the text", () => {
    const { root } = draw(text("a"));
    const button = only(root);
    button.getBoundingClientRect = () => new DOMRect(100, 50, 24, 24);
    const at = { clientX: 112, clientY: 62 };
    fireEvent.pointerDown(button, { pointerType: "mouse", button: 0, ...at });
    // As a drawn diagram takes it, its button still in it.
    root.querySelector("pre")?.remove();
    fireEvent.pointerUp(document.body, at);
    expect(copied()).toEqual([]);
  });

  it("leaves a touch to the browser, which sends its click after all", () => {
    const { root, write } = draw(text("a"), true);
    fireEvent.pointerDown(only(root), { pointerType: "touch", button: 0 });
    write(text("a b"), true);
    fireEvent.pointerUp(only(root));
    expect(copied()).toEqual([]);
    click(only(root), "touch");
    expect(copied()).toEqual(["one"]);
  });

  it("keeps a tap on its block when another with the same text goes", () => {
    const { root, write } = draw(text(text("a")));
    fireEvent.pointerDown(buttonsIn(root)[0], {
      pointerType: "touch",
      button: 0,
    });
    write(text("a"));
    click(only(root), "touch");
    expect(copied()).toEqual(["one"]);
  });

  it("copies nothing for a tap that began on another block, or on the text", () => {
    const { root, write } = draw(text("a"), true);
    const down = (el: Element) =>
      fireEvent.pointerDown(el, { pointerType: "touch", button: 0 });
    // The browser clicks what stands under the finger as it is lifted.
    down(only(root));
    write(text("a").replace("one", "two"), true);
    click(only(root), "touch");
    expect(copied()).toEqual([]);
    down(only(root));
    click(only(root), "touch");
    expect(copied()).toEqual(["two"]);
    down(root.querySelector("p") as Element);
    click(only(root), "touch");
    expect(copied()).toEqual(["two"]);
  });

  it("outlives a finger that comes and goes while the mouse is held", () => {
    const { root, write } = draw(text("a"), true);
    const mouse = { pointerType: "mouse", pointerId: 1, button: 0 };
    const finger = { pointerType: "touch", pointerId: 2, button: 0 };
    const visit = () => {
      fireEvent.pointerDown(document.body, finger);
      fireEvent.pointerUp(document.body, finger);
      fireEvent.pointerDown(document.body, finger);
      fireEvent.pointerCancel(document.body, finger);
    };
    fireEvent.pointerDown(only(root), mouse);
    write(text("a b"), true);
    visit();
    expect(copied()).toEqual([]);
    fireEvent.pointerUp(only(root), mouse);
    expect(copied()).toEqual(["one"]);
    // And one that the browser finishes, the finger still on the screen.
    fireEvent.pointerDown(only(root), mouse);
    fireEvent.pointerDown(document.body, finger);
    fireEvent.pointerUp(only(root), mouse);
    click(only(root), "mouse");
    expect(copied()).toEqual(["one", "one"]);
  });

  it("ends a press whose release was lost when the next one begins", () => {
    const { root, write } = draw(text("a"), true);
    const button = only(root);
    button.getBoundingClientRect = () => new DOMRect(100, 50, 24, 24);
    const at = { clientX: 112, clientY: 62 };
    const mouse = { pointerType: "mouse", button: 0, ...at };
    fireEvent.pointerDown(button, mouse);
    write(text("a b"), true);
    // Another window took the release; what stands there now is pressed next.
    fireEvent.pointerDown(document.body, mouse);
    fireEvent.pointerUp(document.body, at);
    expect(copied()).toEqual([]);
  });

  it("copies nothing for a press the browser cancels", () => {
    const { root, write } = draw(text("a"), true);
    fireEvent.pointerDown(only(root), { pointerType: "mouse", button: 0 });
    write(text("a b"), true);
    fireEvent.pointerCancel(only(root));
    fireEvent.pointerUp(only(root), { button: 2 });
    expect(copied()).toEqual([]);
  });

  it("copies once for a Space held down, and outlives another key's release", () => {
    const { root, write } = draw(text("a"), true);
    only(root).focus();
    fireEvent.keyDown(only(root), { key: " " });
    write(text("a b"), true);
    // Prevented, or the browser would click for the repeat as well.
    const repeat = { key: " ", repeat: true };
    expect(fireEvent.keyDown(only(root), repeat)).toBe(false);
    fireEvent.keyUp(only(root), { key: "Shift" });
    expect(copied()).toEqual([]);
    fireEvent.keyUp(only(root), { key: " " });
    expect(copied()).toEqual(["one"]);
  });

  it("leaves Enter to the browser, but not its repeats", () => {
    const { root } = draw(text("a"));
    const enter = (repeat: boolean) =>
      fireEvent.keyDown(only(root), { key: "Enter", repeat });
    // False once prevented, which is what keeps the browser's click away.
    expect([enter(false), enter(true)]).toEqual([true, false]);
  });

  it("leaves a press nothing interrupts to the browser", () => {
    const { root } = draw(text("a"));
    fireEvent.pointerDown(only(root), { pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(only(root));
    expect(copied()).toEqual([]);
    click(only(root), "mouse");
    expect(copied()).toEqual(["one"]);
  });

  it("copies for Space as well, unless the app took the key", () => {
    const { root, write } = draw(text("a"), true);
    only(root).focus();
    fireEvent.keyDown(only(root), { key: " " });
    write(text("a b"), true);
    fireEvent.keyUp(only(root), { key: " " });
    expect(copied()).toEqual(["one"]);

    const take = (e: Event) => e.preventDefault();
    window.addEventListener("keydown", take);
    try {
      fireEvent.keyDown(only(root), { key: " " });
      write(text("a b c"), true);
      fireEvent.keyUp(only(root), { key: " " });
      expect(copied()).toEqual(["one"]);
    } finally {
      window.removeEventListener("keydown", take);
    }
  });
});

describe("a mermaid block", () => {
  let removePalette: () => void;
  beforeEach(() => {
    removePalette = installPalette();
  });
  afterEach(() => removePalette());
  let seq = 0;
  const fresh = () => flowchart(`Copy${++seq}`);
  const until = (root: ParentNode, selector: string) =>
    waitFor(() => expect(root.querySelector(selector)).not.toBeNull());

  it("that can't be drawn copies its source", async () => {
    engine.mockRejectedValue(new Error("bad"));
    const source = fresh();
    const { root } = draw(fence(source));
    await until(root, "[data-mermaid-note]");
    fireEvent.click(only(root));
    expect(copied()).toEqual([source]);
  });

  it("copies its source while it waits, and in source view, but not as a drawing", async () => {
    const late = deferred<string>();
    engine.mockImplementation(() => late.promise);
    const source = fresh();
    const { root, write } = draw(fence(source));
    fireEvent.click(only(root));
    late.resolve(MERMAID_SVG);
    await until(root, "[data-mermaid-block]");
    expect(buttonsIn(root)).toEqual([]);

    const view = root.querySelector(
      "[data-mermaid-block] > button",
    ) as HTMLButtonElement;
    fireEvent.click(view);
    const button = only(root);
    fireEvent.click(button);
    expect(copied()).toEqual([source, source]);

    // The blocks after a drawing keep their own buttons, and focus its place.
    button.focus();
    write(`Intro.\n\n${fence(source)}\n\n\`\`\`\nlast\n\`\`\``);
    expect(buttonsIn(root)).toHaveLength(2);
    expect(document.activeElement).toBe(buttonsIn(root)[0]);
    fireEvent.click(buttonsIn(root)[1]);
    expect(copied().at(-1)).toBe("last");
    fireEvent.click(view);
    expect(buttonsIn(root)).toHaveLength(1);
    fireEvent.click(only(root));
    expect(copied().at(-1)).toBe("last");
  });

  it("keeps its button when the answer around its drawing ends", async () => {
    const source = fresh();
    const { root, write } = draw(fence(source));
    await until(root, "[data-mermaid-block]");
    write(`${fence(source)}\n\nmore`, true);
    write(`${fence(source)}\n\nmore`, false);
    fireEvent.click(
      root.querySelector("[data-mermaid-block] > button") as Element,
    );
    fireEvent.click(only(root));
    expect(copied()).toEqual([source]);
  });

  it("that leaves the text takes no focus from a plain block with its source", async () => {
    const source = fresh();
    const plain = `\`\`\`\n${source}\n\`\`\``;
    const { root, write } = draw(`${fence(source)}\n\n${plain}`);
    await until(root, "[data-mermaid-block]");
    only(root).focus();
    write(plain);
    expect(document.activeElement).toBe(only(root));
  });

  it.each(["above", "below"])(
    "takes no focus from a plain block with its source that leaves the text %s it",
    async (where) => {
      const source = fresh();
      const both = [`\`\`\`\n${source}\n\`\`\``, fence(source)];
      if (where === "below") both.reverse();
      const { root, write } = draw(both.join("\n\n"));
      await until(root, "[data-mermaid-block]");
      only(root).focus();
      // The drawing takes the source, and a button in it, out of the document.
      write(fence(source));
      expect(buttonsIn(root)).toEqual([]);
      expect(document.activeElement).toBe(root.querySelector(".markdown-body"));
    },
  );

  it("hands its focus to no other with its source, which may be drawn", async () => {
    const source = fresh();
    const { root, write } = draw(fence(source));
    await until(root, "[data-mermaid-block]");
    const times = (n: number) => Array(n).fill(fence(source)).join("\n\n");
    // Drawn as one, it stays so; those that come in while the text grows wait.
    write(times(3), true);
    expect(buttonsIn(root)).toHaveLength(2);
    buttonsIn(root)[1].focus();
    write(times(2), true);
    write(times(1), true);
    expect(document.activeElement).toBe(root.querySelector(".markdown-body"));
  });

  it("still being written waits for its closing fence", () => {
    const source = fresh();
    const { root, write } = draw(`\`\`\`mermaid\n${source}`, true);
    expect(buttonsIn(root)).toEqual([]);
    write(fence(source), true);
    fireEvent.click(only(root));
    expect(copied()).toEqual([source]);
  });
});
