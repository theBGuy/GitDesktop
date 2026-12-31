import { render } from "@testing-library/react";
import hljs from "highlight.js/lib/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIFF_MAX_LINE_CHARS } from "@/features/diff/cap-diff";
import { HighlightedLine } from "@/features/diff/HighlightedLine";
import { HIGHLIGHT_LINE_MAX_CHARS } from "@/features/diff/highlight-budget";

const EMOJI = String.fromCodePoint(0x1f600);
const UNIT = "if(a<b&&c>2){d=1}";
/** A line of exactly `length` characters, in many short tokens. */
const code = (length: number) =>
  UNIT.repeat(Math.ceil(length / UNIT.length)).slice(0, length);

/** The one element the component draws, which is all a flex row may see. */
function draw(content: string, language: string | null) {
  const { container } = render(
    <HighlightedLine content={content} language={language} className="extra" />,
  );
  expect(container.childNodes).toHaveLength(1);
  return container.firstElementChild as HTMLElement;
}

/** A cut line's note, its last child. */
const noteOf = (line: HTMLElement) => line.lastElementChild as HTMLElement;

/** The line's own text, with the note taken off. */
function codeOf(line: HTMLElement) {
  const copy = line.cloneNode(true) as HTMLElement;
  copy.lastElementChild?.remove();
  return copy.textContent;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HighlightedLine", () => {
  it("colors a line at the color limit", () => {
    const content = code(HIGHLIGHT_LINE_MAX_CHARS);
    const html = hljs.highlight(content, {
      language: "javascript",
      ignoreIllegals: true,
    }).value;
    expect(draw(content, "javascript").outerHTML).toBe(
      `<span class="gd-code px-2 whitespace-pre-wrap extra">${html}</span>`,
    );
  });

  it.each([HIGHLIGHT_LINE_MAX_CHARS + 1, DIFF_MAX_LINE_CHARS])(
    "draws a line of %i whole, as any line without colors",
    (length) => {
      const highlight = vi.spyOn(hljs, "highlight");
      const line = draw(code(length), "javascript");
      expect(highlight.mock.calls.length).toBe(0);
      expect(line.className).toBe("px-2 whitespace-pre-wrap extra");
      expect(line.children).toHaveLength(0);
      expect(line.textContent).toBe(code(length));
      expect(line.outerHTML).toBe(draw(code(length), null).outerHTML);
    },
  );

  it("keeps an empty line's height, highlighted or plain", () => {
    expect(draw("", "javascript").textContent).toBe(" ");
    expect(draw("", null).textContent).toBe(" ");
  });

  it.each([
    ["a known language", "javascript"],
    ["an unknown language", "no-such-language"],
    ["no language", null],
  ])("cuts one character past the cap, in %s", (_, language) => {
    const highlight = vi.spyOn(hljs, "highlight");
    const line = draw(code(DIFF_MAX_LINE_CHARS + 1), language);
    expect(highlight.mock.calls.length).toBe(0);
    expect(line.className).toBe("px-2 whitespace-pre-wrap wrap-anywhere extra");
    expect(line.children).toHaveLength(1);
    expect(codeOf(line)).toBe(code(DIFF_MAX_LINE_CHARS));
    expect(noteOf(line).textContent).toBe(
      `… ${(1).toLocaleString()} more character not shown`,
    );
    expect(noteOf(line)).toHaveClass("text-foreground/70", "select-none");
  });

  it("groups a large count's digits", () => {
    const line = draw(code(2_000_000), null);
    expect(noteOf(line).textContent).toBe(
      `… ${(1_996_000).toLocaleString()} more characters not shown`,
    );
  });

  it("leaves out an emoji that straddles the cut", () => {
    const kept = code(DIFF_MAX_LINE_CHARS - 1);
    const line = draw(kept + EMOJI, "javascript");
    expect(codeOf(line)).toBe(kept);
    expect(noteOf(line).textContent).toBe(
      `… ${(2).toLocaleString()} more characters not shown`,
    );
  });
});
