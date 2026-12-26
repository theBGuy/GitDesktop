import { describe, expect, it } from "vitest";
import { withCoAuthorTrailers } from "@/lib/git/co-authors";

const KIM = { name: "Kim", email: "kim@example.com" };
const LEE = { name: "Lee", email: "lee@example.com" };
const TRAILER = "Co-authored-by: Kim <kim@example.com>";

describe("co-author trailers", () => {
  it("leave a message without co-authors as it is", () => {
    expect(withCoAuthorTrailers("  Why\n", [])).toBe("Why");
    expect(withCoAuthorTrailers(" ", [])).toBe("");
  });

  it("are the whole of an empty description", () => {
    expect(withCoAuthorTrailers("", [KIM, LEE])).toBe(
      `${TRAILER}\nCo-authored-by: Lee <lee@example.com>`,
    );
  });

  it.each([
    ["prose", "Why"],
    ["a list", "Why:\n\n- one\n- two"],
    ["trailers above other text", "Signed-off-by: A <a@x>\n\nMore"],
    ["prose with a trailer git doesn't write", "More\nReviewed-by: A <a@x>"],
    [
      "more than three lines of prose per trailer",
      "One\nTwo\nThree\nFour\nSigned-off-by: A <a@x>",
    ],
    ["an indented line above the only trailer", "Why\n\n  x\nReviewed-by: A"],
    ["a bare link", "Why\n\nhttps://example.com/1"],
    ["an indented block", "Why\n\n  code: 1"],
    ["a name with a space", "Why\n\nBREAKING CHANGE: gone"],
    // Text to git once core.commentChar names another character.
    ["a # line among trailers", "Reviewed-by: A <a@x.y>\n# note"],
    [
      "a # line that breaks a sign-off's three to one",
      "One\nTwo\nThree\n# note\nSigned-off-by: A <a@x>",
    ],
  ])("start their own paragraph after %s", (_name, body) => {
    expect(withCoAuthorTrailers(body, [KIM])).toBe(`${body}\n\n${TRAILER}`);
  });

  it.each([
    ["one trailer", "Why\n\nSigned-off-by: A <a@x>"],
    ["a body of trailers alone", "Refs: #1\nSigned-off-by: A <a@x>"],
    ["a trailer that continues", "Why\n\nReviewed-by: A\n  <a@x>"],
    ["a trailer with no space after its colon", "Why\n\nFixes:#12"],
    [
      "a cherry-pick's note",
      "Why\n\nSigned-off-by: A <a@x>\n(cherry picked from commit 1234567)",
    ],
    ["Windows line ends", "Why\r\n\r\nSigned-off-by: A <a@x>"],
    ["a sign-off right under prose", "Explains it.\nSigned-off-by: A <a@x>"],
    [
      "three lines of prose per trailer",
      "One\nTwo\nThree\nSigned-off-by: A <a@x>",
    ],
    [
      "six lines of prose over two trailers",
      "1\n2\n3\n4\n5\n6\nReviewed-by: B\nSigned-off-by: A <a@x>",
    ],
    ["a link beside a trailer", "https://example.com/1\nReviewed-by: A"],
    ["a sign-off beside a # line", "Signed-off-by: A <a@x>\n# note"],
  ])("join %s", (_name, body) => {
    expect(withCoAuthorTrailers(body, [KIM])).toBe(`${body}\n${TRAILER}`);
  });
});
