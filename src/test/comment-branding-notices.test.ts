import { describe, expect, it } from "vitest";
import {
  buildAiCommentBody,
  REVIEWER_WARNINGS_LEAD,
} from "@/lib/ai/comment-branding";

const base = {
  kind: "review",
  model: "m",
  automated: true,
  text: "Looks good.",
  neutralizeRefs: true,
} as const;

/** The body's lines that carry the warnings disclosure. */
const warningLines = (body: string) =>
  body.split("\n").filter((l) => l.includes(REVIEWER_WARNINGS_LEAD));

describe("an automated comment's warnings line", () => {
  it("joins every notice into one code span after the lead, on one line", () => {
    const body = buildAiCommentBody({
      ...base,
      notices: ["A step for @alice on #5 was denied.", "Line one\nline two."],
    });
    expect(warningLines(body)).toEqual([
      `_${REVIEWER_WARNINGS_LEAD}\`A step for @alice on #5 was denied. Line one line two.\`_`,
    ]);
  });

  it("drops the characters that could close the span or form a link or tag", () => {
    const body = buildAiCommentBody({
      ...base,
      notices: [
        "See [the docs](https://example.com/x) or <https://example.com/y>.",
        "Bare https://example.com/z and snake_case_name.",
        "An unpaired ` then @alice <b>bold</b>.",
      ],
    });
    const [line] = warningLines(body);
    expect(line).toBe(
      `_${REVIEWER_WARNINGS_LEAD}\`See the docs(https://example.com/x) or https://example.com/y. Bare https://example.com/z and snake_case_name. An unpaired then @alice bbold/b.\`_`,
    );
    // Exactly the span's own two backticks: nothing inside can close it early.
    expect(line.split("`")).toHaveLength(3);
  });

  it("is absent when every notice strips to nothing", () => {
    expect(
      warningLines(buildAiCommentBody({ ...base, notices: ["`[]<>", "  "] })),
    ).toEqual([]);
  });

  it("is absent when the run sent no notice", () => {
    expect(warningLines(buildAiCommentBody({ ...base, notices: [] }))).toEqual(
      [],
    );
    expect(warningLines(buildAiCommentBody(base))).toEqual([]);
  });
});
