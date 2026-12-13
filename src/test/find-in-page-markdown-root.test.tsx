import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { FIND_PROSE_SELECTOR } from "@/features/find/find-dom";
import { unmockedCommands } from "./setup";

// Find in page searches only prose under FIND_PROSE_SELECTOR, so the selector
// must match the root the real Markdown body renders, and no block inside it.

const FIRST = "First needle in a paragraph.";
const SECOND = "Second needle in a raw block.";
// A raw HTML <div> around a paragraph, as GitHub bodies write it: a selector
// that matched any div would claim this inner block instead of the root.
const BODY = [FIRST, "", "<div>", "", SECOND, "", "</div>"].join("\n");

describe("the Markdown body root that find in page searches", () => {
  it("uses a single class selector for prose", () => {
    expect(FIND_PROSE_SELECTOR).toMatch(/^\.[a-zA-Z_][\w-]*$/);
  });

  it("matches FIND_PROSE_SELECTOR on the root holding the text", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={client}>
        <Markdown>{BODY}</Markdown>
      </QueryClientProvider>,
    );
    const root = container.firstElementChild;
    if (!(root instanceof HTMLElement))
      throw new Error("Markdown rendered no root element");
    const first = screen.getByText(FIRST);
    const second = screen.getByText(SECOND);
    expect(root.contains(first)).toBe(true);
    expect(root.contains(second)).toBe(true);
    expect(root.matches(FIND_PROSE_SELECTOR)).toBe(true);
    expect(first.closest(FIND_PROSE_SELECTOR)).toBe(root);
    expect(second.closest(FIND_PROSE_SELECTOR)).toBe(root);
    expect(container.querySelectorAll(FIND_PROSE_SELECTOR)).toHaveLength(1);
    expect(unmockedCommands).toEqual([]);
  });
});
