import { render } from "@testing-library/react";
import hljs from "highlight.js/lib/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DIFF_MAX_LINE_CHARS } from "@/features/diff/cap-diff";
import { HighlightedLine } from "@/features/diff/HighlightedLine";

const EMOJI = String.fromCodePoint(0x1f600);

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
  it("draws a line at the cap whole, with no note", () => {
    const content = `var ${"a".repeat(DIFF_MAX_LINE_CHARS - 4)}`;
    const html = hljs.highlight(content, {
      language: "javascript",
      ignoreIllegals: true,
    }).value;
    expect(draw(content, "javascript").outerHTML).toBe(
      `<span class="gd-code px-2 whitespace-pre-wrap extra">${html}</span>`,
    );
    expect(draw(content, null).outerHTML).toBe(
      `<span class="px-2 whitespace-pre-wrap extra">${content}</span>`,
    );
  });

  it("keeps an empty line's height, highlighted or plain", () => {
    expect(draw("", "javascript").textContent).toBe(" ");
    expect(draw("", null).textContent).toBe(" ");
  });

  it.each([
    ["a known language", "javascript"],
    ["an unknown language", "no-such-language"],
    ["no language", null],
  ])("cuts one character past the cap, in %s", (_, language) => {
    const line = draw(`${"a".repeat(DIFF_MAX_LINE_CHARS)}b`, language);
    expect(line.className).toBe("px-2 whitespace-pre-wrap wrap-anywhere extra");
    expect(codeOf(line)).toBe("a".repeat(DIFF_MAX_LINE_CHARS));
    expect(noteOf(line).textContent).toBe("… 1 more character not shown");
    expect(noteOf(line)).toHaveClass("select-none");
  });

  it("groups a large count's digits", () => {
    // No language: highlight.js's time grows with the square of a word's
    // length, so a failing cut would hang this row instead of failing it.
    const line = draw("a".repeat(2_000_000), null);
    expect(noteOf(line).textContent).toBe(
      `… ${(1_996_000).toLocaleString()} more characters not shown`,
    );
  });

  it("never hands highlight.js more than the cap", () => {
    const highlight = vi.spyOn(hljs, "highlight");
    draw("a".repeat(DIFF_MAX_LINE_CHARS * 5), "javascript");
    expect(highlight).toHaveBeenCalled();
    const longest = Math.max(
      ...highlight.mock.calls.map(([code]) => code.length),
    );
    expect(longest).toBe(DIFF_MAX_LINE_CHARS);
  });

  it("leaves out an emoji that straddles the cut", () => {
    const kept = "a".repeat(DIFF_MAX_LINE_CHARS - 1);
    const line = draw(kept + EMOJI, "javascript");
    expect(codeOf(line)).toBe(kept);
    expect(noteOf(line).textContent).toBe("… 2 more characters not shown");
  });
});
