import { describe, expect, it } from "vitest";
import { isUncommittedRefusal } from "@/lib/git/worktree";

describe("isUncommittedRefusal", () => {
  const message =
    "fatal: 'C:/worktrees/a' contains modified or untracked files, use --force to delete it";

  it("is true of git's own refusal", () => {
    expect(
      isUncommittedRefusal({
        kind: "git",
        message,
        code: 128,
        stderr: message,
      }),
    ).toBe(true);
  });

  it("is false when another worktree's path holds the words", () => {
    expect(isUncommittedRefusal({ kind: "invalidArgument", message })).toBe(
      false,
    );
  });
});
