// Which row of the branch list is a session's: a name can be another branch's by now, and a copy
// has the mark too.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { branchRowOf, useBranchRow } from "@/features/agent/store/branch-row";
import { branchesOptions } from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";
import { REPO, summary, worktree } from "./fixtures/agent/summaries";

const row = (name: string, session: string | null = null) =>
  ({ name, session }) as Branch;

const nameOf = (rows: Branch[], kept: boolean) =>
  branchRowOf(rows, { id: "a", kept, workspace: { branch: "topic" } })?.name;

describe.each([false, true])("kept: %s", (kept) => {
  it.each<[string, Branch[], string | undefined]>([
    ["the one with its name and its mark", [row("topic", "a")], "topic"],
    ["one without any mark, by its name", [row("main"), row("topic")], "topic"],
    ["one renamed elsewhere", [row("main"), row("moved", "a")], "moved"],
    [
      "one renamed elsewhere whose name another session has",
      [row("topic", "b"), row("moved", "a")],
      "moved",
    ],
    [
      "none where only another session's has the name",
      [row("topic", "b")],
      undefined,
    ],
    ["itself beside a copy", [row("copy", "a"), row("topic", "a")], "topic"],
    [
      "none of two that have the mark and neither the name",
      [row("one", "a"), row("two", "a")],
      undefined,
    ],
    [
      "none of two that have the mark where another session has the name",
      [row("one", "a"), row("two", "a"), row("topic", "b")],
      undefined,
    ],
    ["none that is gone", [row("main")], undefined],
  ])("finds %s", (_, rows, name) => {
    expect(nameOf(rows, kept)).toBe(name);
  });
});

it.each<[string, Branch[], string | undefined]>([
  ["the one that has its mark", [row("topic"), row("moved", "a")], "moved"],
  [
    "none of several",
    [row("one", "a"), row("two", "a"), row("topic")],
    undefined,
  ],
])(
  "beside an unmarked branch of its name, a kept one's is %s, and an open one's has the name",
  (_, rows, name) => {
    expect(nameOf(rows, true)).toBe(name);
    expect(nameOf(rows, false)).toBe("topic");
  },
);

describe("whether the branch is gone", () => {
  const isGone = (rows: Branch[] | undefined, kept: boolean) => {
    const client = new QueryClient();
    if (rows) client.setQueryData(branchesOptions(REPO).queryKey, rows);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const one = summary("a", {
      kept,
      workspace: { ...worktree("a"), branch: "topic" },
    });
    const { result } = renderHook(() => useBranchRow(REPO, one, false), {
      wrapper,
    });
    return result.current.isGone;
  };
  it.each<[string, Branch[] | undefined, boolean, boolean]>([
    ["a list that wasn't read", undefined, false, false],
    ["its own row", [row("topic", "a")], false, false],
    ["an unmarked row of its name", [row("topic")], false, false],
    ["a name that isn't listed", [row("main")], true, false],
    ["another session's mark on it", [row("topic", "b")], true, true],
    [
      "another session's mark on it, and its own on another",
      [row("topic", "b"), row("moved", "a")],
      false,
      false,
    ],
  ])("by %s", (_, rows, kept, open) => {
    expect([isGone(rows, true), isGone(rows, false)]).toEqual([kept, open]);
  });
});
