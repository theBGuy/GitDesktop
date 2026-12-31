import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useBranchPickerOptions } from "@/features/pulls/useBranchPickerOptions";
import type { Branch } from "@/lib/git/types";

const branch = (name: string, keepLocal = false): Branch =>
  ({ name, archived: false, keepLocal }) as unknown as Branch;

const h = vi.hoisted(() => ({ branches: [] as Branch[] }));

vi.mock("@/lib/git/queries", () => ({
  useBranches: () => ({ data: h.branches }),
  useUserWorktrees: () => ({ data: [] }),
}));

describe("useBranchPickerOptions", () => {
  it("drops agent-session branches whatever their letter case", () => {
    h.branches = [
      branch("GD/Session/x"),
      branch("gd/session/y"),
      branch("feature"),
    ];
    const { result } = renderHook(() => useBranchPickerOptions("/r", true));
    expect(result.current.names).toEqual(["feature"]);
    expect(Object.keys(result.current.items)).toEqual(["feature"]);
  });

  it("keeps the chip of a branch with a name from Object.prototype", () => {
    h.branches = [
      branch("main"),
      branch("constructor", true),
      branch("__proto__", true),
    ];
    const { result } = renderHook(() => useBranchPickerOptions("/r", true));
    expect(Object.keys(result.current.annotations)).toEqual([
      "constructor",
      "__proto__",
    ]);
    expect(result.current.annotations.main).toBeUndefined();
  });
});
