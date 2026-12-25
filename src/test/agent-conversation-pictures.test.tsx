import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import type { Access } from "@/features/agent/contract";
import {
  type StepScope,
  StepScopeContext,
} from "@/features/agent/conversation/context";
import { AgentText } from "@/features/agent/conversation/items/TextItem";
import { gatePictures } from "@/features/agent/conversation/pictures";
import { drawPart, resetScreen } from "./fixtures/agent/session-harness";

import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useFetchLinkPreviews: () => true,
}));

const SCOPE: StepScope = {
  sessionId: "s",
  folder: "C:/r",
  folders: ["C:/r"],
  canStopItem: false,
  rewindHold: null,
  forkHold: null,
  isCommitting: false,
};
const FAR = "https://far.example/p.png?d=secret";
const LOADS =
  "img[src], img[srcset], source, video, audio, [background], [poster], image, input[type=image], svg image";

/** What the page would ask the network for. */
const loading = () => [...document.querySelectorAll(LOADS)];

function draw(text: string, access: Access = "edit") {
  const part = (words: string) => (
    <StepScopeContext value={SCOPE}>
      <AgentText text={words} access={access} />
    </StepScopeContext>
  );
  return drawPart(part(text));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  resetScreen();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a picture in the agent's text", () => {
  it.each<Access>(["edit", "research"])(
    "waits for a press, and names its host (%s)",
    async (access) => {
      const { user } = draw(`Before ![the chart](${FAR}) after.`, access);
      expect(loading()).toEqual([]);
      const button = screen.getByRole("button", {
        name: "Show picture from far.example: the chart",
      });
      expect(button.title).toBe(FAR);
      await user.click(button);
      const picture = screen.getByAltText("the chart");
      expect(picture).toHaveAttribute("src", FAR);
      expect(screen.queryByRole("button", { name: /^Show pic/ })).toBeNull();
      // The button left with focus on it.
      expect(document.activeElement?.contains(picture)).toBe(true);
      expect(document.activeElement).not.toBe(document.body);
    },
  );

  it("loads alone: the others still wait", async () => {
    const { user } = draw(
      "![a](https://a.example/1) ![b](https://b.example/2)",
    );
    await user.click(screen.getByRole("button", { name: /a\.example/ }));
    screen.getByRole("button", { name: /b\.example/ });
    expect(loading()).toHaveLength(1);
  });

  it("leaves its link behind", () => {
    draw(`[![build](${FAR})](https://ci.example/run)`);
    const link = screen.getByRole("link", { name: "build" });
    expect(link).toHaveAttribute("href", "https://ci.example/run");
    expect(link.querySelector("button")).toBeNull();
    screen.getByRole("button", { name: /far\.example/ });
  });

  it.each([
    ["inline", `![x](${FAR})`],
    ["by reference", `![x][r]\n\n[r]: ${FAR}`],
    ["with an entity for its colon", "![x](https&#58;//far.example/p)"],
    ["without a scheme", "![x](//far.example/p)"],
    ["without slashes", "![x](https:far.example/p)"],
    ["with backslashes", String.raw`<img src="\\far.example\p">`],
    ["in a list", `- one\n  - ![x](${FAR})`],
    ["in a quote", `> ![x](${FAR})`],
    ["in a quoted tag over two lines", `> <img\n> src="${FAR}">`],
    ["in a table", `| a |\n|---|\n| ![x](${FAR}) |`],
    ["in a heading", `# ![x](${FAR})`],
    ["behind the same words as code", `\`![x](${FAR})\` ![x](${FAR})`],
    ["as a tag", `<img src=${FAR}>`],
    ["as a tag with a quote in it", `<img alt=a"b src=${FAR}>`],
    ["as a tag with an angle in it", `<img alt="a > b" src="${FAR}">`],
    ["as an old tag", `<image src="${FAR}">`],
    ["in capitals", `<IMG SRC="${FAR}">`],
    ["by its sizes", `<img srcset="${FAR} 1x">`],
    [
      "as a set",
      `<picture><source srcset="${FAR}"><img src="${FAR}"></picture>`,
    ],
    [
      "behind a table",
      `<table background="${FAR}"><tr><td>x</td></tr></table>`,
    ],
    ["as a film", `<video poster="${FAR}" src="${FAR}"></video>`],
    ["as a film's source", `<video><source src="${FAR}"></video>`],
    ["as a sound", `<audio src="${FAR}" autoplay></audio>`],
    ["as a button", `<input type="image" src="${FAR}">`],
    ["in a drawing", `<svg><image href="${FAR}"/></svg>`],
    ["in a tag that never ends", `<img src="${FAR}`],
  ])("never loads by itself (%s)", (_, text) => {
    draw(`Start.\n\n${text}\n\nEnd.`);
    expect(loading()).toEqual([]);
    // What stands around it stays.
    screen.getByText("Start.");
  });

  // The shared sanitizer drops these too, so the page can't tell who did it.
  it.each([
    ["a button", `<input type="image" src="${FAR}">`],
    ["a drawing", `<svg><image href="${FAR}"/></svg>`],
  ])("is taken out as %s by the gate itself", (_, text) => {
    const page = document.createElement("template");
    page.innerHTML = gatePictures(`a ${text} b`, new Set()).text;
    expect(page.content.querySelector("svg, input, [src]")).toBeNull();
  });

  // The engine asks for nothing a diagram names (markdown-mermaid-requests.test.ts).
  it("in a diagram is left to the diagram", () => {
    const text = `\`\`\`mermaid\nflowchart\n A@{ img: "${FAR}" }\n\`\`\``;
    expect(gatePictures(text, new Set()).text).toBe(text);
  });

  it("shows a text it can't take apart as it was written", () => {
    // The quote's own marks stand inside the tag.
    const quote = [
      "> ```mermaid",
      "> flowchart",
      `>  A@{ img: "${FAR}" }`,
      "> ```",
      "> <img",
      `> src="${FAR}">`,
    ].join("\n");
    const { container } = draw(`Start.\n\n${quote}\n\nEnd.`);
    expect(loading()).toEqual([]);
    const code = [...container.querySelectorAll("pre code")];
    expect(code.map((one) => one.textContent?.trim())).toEqual([quote]);
    expect(code[0].className).not.toContain("mermaid");
    screen.getByText("End.");
  });

  it.each([
    ["a tag", `See <img\n  src="${FAR}"\n  width="9"> here`],
    ["its words", `See ![a chart\n  of x](${FAR}) here`],
    ["its link", `[![ci](${FAR})\n   ](https://ci.example/run)`],
    ["a heading", `Title ![a\n  b](${FAR})\n===`],
    ["a list item", `- item ![a\n    b](${FAR})`],
    ["a list item continued by a tab", `- a\n\t![x](${FAR}) c\n\td`],
    [
      "its words after a line separator",
      `x\n  ![a${String.fromCharCode(0x2028)}  b](${FAR})`,
    ],
  ])("waits for a press when %s runs on over an indented line", (_, text) => {
    const { container } = draw(text);
    screen.getByRole("button", { name: /^Show picture from far\.example/ });
    expect(loading()).toEqual([]);
    expect(container.querySelector("pre code")).toBeNull();
  });

  it.each([
    ["a list", `text ![a](${FAR})\n    - not a list`],
    ["a heading", `text ![a](${FAR})\n    # not a heading`],
    ["a list inside bold text", `**x ![a](${FAR})\n    - b** end`],
  ])("doesn't turn the indented line after it into %s", (_, text) => {
    draw(text);
    screen.getByRole("button", { name: /^Show picture from far\.example/ });
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("is found where it stands, though the same words follow with less indent", () => {
    const text = `![x\n   y](${FAR}) and ![x\ny](${FAR})`;
    expect(gatePictures(text, new Set()).pictures).toHaveLength(2);
  });

  it("is found in a nested list that goes on without an indent", () => {
    // The lexer's own text for the inner list has more indent than was written.
    const text = `- - ![x](${FAR})\nc\n===`;
    expect(gatePictures(text, new Set()).pictures).toHaveLength(1);
  });

  it("is found behind a blank line that holds spaces", () => {
    const text = `- one\n  \n   ![x](${FAR})`;
    expect(gatePictures(text, new Set()).pictures).toHaveLength(1);
  });

  it("leaves everything around it as it was written", () => {
    const before = "one\n    - two **b\n\t c ";
    const after = " d\n   e** three\n    # four\n  five";
    const { text, pictures } = gatePictures(
      `${before}![a\n    b](${FAR})${after}`,
      new Set(),
    );
    expect(pictures.map(({ url }) => url)).toEqual([FAR]);
    expect(text.split(/<span title="[^"]*">picture<\/span>/)).toEqual([
      before,
      after,
    ]);
  });

  it("isn't asked for by a pointer on a link either", async () => {
    const asks = () => unmockedCommands.includes("fetch_link_preview");
    unmockedCommands.length = 0;
    const text = "[report](https://far.example/p?d=secret)";
    const { user, unmount } = draw(text);
    await user.hover(screen.getByRole("link", { name: "report" }));
    const card = await screen.findByText("far.example");
    expect(card.parentElement?.textContent).toContain(FAR.slice(0, 20));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asks()).toBe(false);
    // Anywhere else the setting decides.
    unmount();
    const other = drawPart(<Markdown>{text}</Markdown>);
    await other.user.hover(screen.getByRole("link", { name: "report" }));
    await waitFor(() => expect(asks()).toBe(true));
  });

  it("stays when it is drawn from the text itself or from the repository", () => {
    const own =
      "![dot](data:image/gif;base64,R0lGODlhAQABAAAAACw=) ![x](docs/a.png)";
    expect(gatePictures(own, new Set())).toEqual({ text: own, pictures: [] });
  });

  it("changes nothing in text without one", () => {
    const text =
      "A `<img>`, `background: red` and\n\n```html\n<img src=x>\n```";
    expect(gatePictures(text, new Set()).text).toBe(text);
  });

  it("brings no other host along when it loads", async () => {
    const { user } = draw(
      `<img alt="x" src="${FAR}" srcset="https://other.example/2 2x">`,
    );
    await user.click(screen.getByRole("button", { name: /far\.example/ }));
    expect(screen.getByAltText("x")).not.toHaveAttribute("srcset");
  });
});
