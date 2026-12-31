import { cleanup, render } from "@testing-library/react";
import hljs from "highlight.js/lib/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { DIFF_MAX_LINE_CHARS } from "@/features/diff/cap-diff";
import { HighlightedCode } from "@/features/diff/HighlightedCode";
import {
  MARKDOWN_BODY_CODE_MAX_CHARS,
  MARKDOWN_CODE_MAX_CHARS,
} from "@/features/diff/highlight-budget";
import { renderWithClient } from "./markdown-mermaid-fixtures";

// Many short tokens, never one long word: highlight.js's time grows with the
// square of a word's length, so a failing gate would hang instead of failing.
const UNIT = 'if(a<b&&c>"d"){e=1}';

/** Three lines, the middle one of exactly `length` characters. */
const code = (length: number) => {
  const line = UNIT.repeat(Math.ceil(length / UNIT.length)).slice(0, length);
  return `let first = 1;\n${line}\nlet last = 2;`;
};
const AT = code(DIFF_MAX_LINE_CHARS);
const PAST = code(DIFF_MAX_LINE_CHARS + 1);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("a Markdown code block", () => {
  const draw = (tag: string, text: string) => {
    const { container } = renderWithClient(
      <Markdown>{`before\n\n\`\`\`${tag}\n${text}\n\`\`\`\n\nafter`}</Markdown>,
    );
    return container.querySelector("pre code") as HTMLElement;
  };

  it("has colors when its longest line is at the limit", () => {
    const block = draw("ts", AT);
    expect(block.querySelector(".hljs-keyword")).not.toBeNull();
    expect(block.textContent?.trimEnd()).toBe(AT);
  });

  it("is plain and whole when a line is past the limit", () => {
    const highlight = vi.spyOn(hljs, "highlight");
    const block = draw("ts", PAST);
    expect(highlight.mock.calls.length).toBe(0);
    expect(block.querySelector("span")).toBeNull();
    expect(block.textContent?.trimEnd()).toBe(PAST);
  });

  it("loads no more grammars for a block that stays plain", async () => {
    const grammars = await import("@/components/markdown/markdown-hljs");
    const upgrade = vi.spyOn(grammars, "upgradeToFullHljs").mockReturnValue();
    draw("no-such-language", PAST);
    expect(upgrade.mock.calls.length).toBe(0);
    draw("no-such-language", AT);
    expect(upgrade).toHaveBeenCalled();
  });
});

describe("a long Markdown code block of short lines", () => {
  const ROW = "const total = add(1, 2);\n";
  /** Exactly `length` characters, with no line break at the end. */
  const rows = (length: number) =>
    `${ROW.repeat(Math.ceil(length / ROW.length)).slice(0, length - 1)};`;
  const FULL = rows(MARKDOWN_CODE_MAX_CHARS);
  const fenced = (tag: string, text: string) =>
    `\`\`\`${tag}\n${text}\n\`\`\`\n\n`;
  // Streaming, so no diagram is asked for.
  const draw = (body: string) =>
    renderWithClient(<Markdown streaming>{body}</Markdown>).container;
  const FITTING = MARKDOWN_BODY_CODE_MAX_CHARS / MARKDOWN_CODE_MAX_CHARS;
  /** Colors at no cost: one span around the escaped text. */
  const standIn = () =>
    vi.spyOn(hljs, "highlight").mockImplementation(((code: string) => ({
      value: `<span>${code.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</span>`,
    })) as unknown as typeof hljs.highlight);
  /** Whether each block has colors, in order. */
  const colored = (container: HTMLElement) =>
    [...container.querySelectorAll("pre")].map(
      (el) => el.querySelector("span") !== null,
    );
  const times = (n: number, value: boolean) =>
    Array.from({ length: n }, () => value);

  it("has colors at the block limit", () => {
    const container = draw(fenced("ts", FULL));
    expect(container.querySelector(".hljs-keyword")).not.toBeNull();
  });

  it("is plain and whole past the block limit", () => {
    const highlight = vi.spyOn(hljs, "highlight");
    const past = rows(MARKDOWN_CODE_MAX_CHARS + 1);
    const container = draw(fenced("ts", past));
    expect(highlight.mock.calls.length).toBe(0);
    expect(container.querySelector("pre span")).toBeNull();
    expect(container.querySelector("pre")?.textContent?.trimEnd()).toBe(past);
  });

  it("is plain once its text has colored its share, and the next text starts afresh", () => {
    standIn();
    const container = draw(fenced("ts", FULL).repeat(FITTING + 1));
    expect(colored(container)).toEqual([...times(FITTING, true), false]);
    const last = [...container.querySelectorAll("pre")].at(-1);
    expect(last?.textContent?.trimEnd()).toBe(FULL);
    expect(colored(draw(fenced("ts", FULL)))).toEqual([true]);
  });

  it("has colors only while it fits what is left of that share", () => {
    standIn();
    const container = draw(
      fenced("ts", FULL).repeat(FITTING - 1) +
        fenced("ts", rows(MARKDOWN_CODE_MAX_CHARS - 1)) +
        fenced("ts", "ab") +
        fenced("ts", "a"),
    );
    expect(colored(container)).toEqual([...times(FITTING, true), false, true]);
  });

  it.each(["text", "txt", "plaintext"])(
    "has colors after a full share of %s blocks, which have none",
    (tag) => {
      const container = draw(
        fenced(tag, FULL).repeat(FITTING) + fenced("ts", "let a = 1;"),
      );
      expect(colored(container)).toEqual([...times(FITTING, false), true]);
    },
  );

  it("takes nothing from that share while it stays plain", async () => {
    const grammars = await import("@/components/markdown/markdown-hljs");
    vi.spyOn(grammars, "upgradeToFullHljs").mockReturnValue();
    standIn();
    const container = draw(
      fenced("", FULL) +
        fenced("no-such-language", FULL) +
        fenced("mermaid", FULL) +
        fenced("ts", rows(MARKDOWN_CODE_MAX_CHARS + 1)) +
        fenced("ts", PAST) +
        fenced("ts", FULL).repeat(FITTING),
    );
    expect(colored(container)).toEqual([
      ...times(5, false),
      ...times(FITTING, true),
    ]);
  });
});

describe("a highlighted file", () => {
  const draw = (text: string) => {
    const { container } = render(
      <HighlightedCode path="a.ts" content={text} />,
    );
    return container.firstElementChild as HTMLElement;
  };

  it("has colors when its longest line is at the limit", () => {
    const file = draw(AT);
    expect(file).toHaveClass("gd-code");
    expect(file.querySelector(".hljs-keyword")).not.toBeNull();
    expect(file.textContent).toBe(AT);
  });

  it.each([
    ["has colors", AT, true],
    ["is plain", PAST, false],
  ])("%s by the same limit with CRLF line ends", (_, text, colors) => {
    const file = draw(text.replaceAll("\n", "\r\n"));
    expect(file.classList.contains("gd-code")).toBe(colors);
  });

  it("is plain and whole when a line is past the limit", () => {
    const highlight = vi.spyOn(hljs, "highlight");
    const file = draw(PAST);
    expect(highlight.mock.calls.length).toBe(0);
    expect(file).not.toHaveClass("gd-code");
    expect(file.textContent).toBe(PAST);
  });
});
