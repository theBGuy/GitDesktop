import { describe, expect, it } from "vitest";
import {
  FORGE_DIFF_READ_LIMIT_BYTES,
  reachedForgeReadLimit,
} from "@/lib/ai/forge-diff-limit";

// A forge cuts a pull request diff at its read limit on a char boundary, so a
// cut text ends between three bytes under the limit and the limit, in UTF-8.

const HEADER = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+";
const bytes = (text: string) => new TextEncoder().encode(text).length;
const ascii = (n: number) => HEADER + "x".repeat(n - HEADER.length);

describe("whether a forge diff reached the read limit", () => {
  it.each([
    ["exactly the limit", FORGE_DIFF_READ_LIMIT_BYTES, true],
    ["three bytes under the limit", FORGE_DIFF_READ_LIMIT_BYTES - 3, true],
    ["four bytes under the limit", FORGE_DIFF_READ_LIMIT_BYTES - 4, false],
  ] as const)("answers %s", (_, n, reached) => {
    const text = ascii(n);
    expect(bytes(text)).toBe(n);
    expect(reachedForgeReadLimit(text)).toBe(reached);
  });

  it("counts UTF-8 bytes, not UTF-16 code units", () => {
    // Three bytes per character, one code unit each.
    const filler = "\u20ac".repeat(
      Math.ceil((FORGE_DIFF_READ_LIMIT_BYTES - HEADER.length) / 3),
    );
    const text = HEADER + filler;
    expect(text.length).toBeLessThan(FORGE_DIFF_READ_LIMIT_BYTES - 3);
    expect(bytes(text)).toBeGreaterThanOrEqual(FORGE_DIFF_READ_LIMIT_BYTES - 3);
    expect(reachedForgeReadLimit(text)).toBe(true);
  });

  it("answers no for a text one byte under the threshold that ends in a multibyte character", () => {
    const text = ascii(FORGE_DIFF_READ_LIMIT_BYTES - 4 - 3) + "\u20ac";
    expect(bytes(text)).toBe(FORGE_DIFF_READ_LIMIT_BYTES - 4);
    expect(reachedForgeReadLimit(text)).toBe(false);
  });
});
