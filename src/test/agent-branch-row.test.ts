// Which row of the branch list is a session's: a name can be another branch's by now, and a copy
// has the mark too.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import {
  branchRowOf,
  useBranchRow,
  usePullNames,
} from "@/features/agent/store/branch-row";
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

describe("the names that pull requests are looked up by", () => {
  const session = (id: string, branch: string) =>
    summary(id, { kept: true, workspace: { ...worktree(id), branch } });
  const draw = (rows?: Branch[]) => {
    const client = new QueryClient();
    const key = branchesOptions(REPO).queryKey;
    if (rows) client.setQueryData(key, rows);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result, rerender } = renderHook(
      () =>
        usePullNames(
          REPO,
          [session("a", "topic"), session("b", "own"), session("c", "gone")],
          false,
        ),
      { wrapper },
    );
    return { client, key, result, rerender };
  };

  it("are each row's, the one on record without a row, and none for another session's", () => {
    const rows = [row("topic", "b"), row("moved", "a")];
    expect(draw(rows).result.current).toEqual({
      a: "moved",
      b: "topic",
      c: "gone",
    });
    expect(draw([row("topic", "x")]).result.current.a).toBeNull();
  });

  it("are the ones on record before the list is read, and when it failed since", async () => {
    const recorded = { a: "topic", b: "own", c: "gone" };
    expect(draw().result.current).toEqual(recorded);
    const { client, key, result } = draw([row("moved", "a")]);
    expect(result.current.a).toBe("moved");
    await act(async () => {
      await client
        .fetchQuery({
          queryKey: key,
          queryFn: () => Promise.reject(new Error("no list")),
          retry: false,
        })
        .catch(() => undefined);
    });
    await waitFor(() => expect(result.current).toEqual(recorded));
  });

  it("stay the same object while nothing changed", async () => {
    const rows = () => [row("main"), row("moved", "a")];
    const { client, key, result, rerender } = draw(rows());
    const was = result.current;
    rerender();
    await act(async () => {
      client.setQueryData(key, [...rows(), row("new")]);
      await new Promise((resolve) => setTimeout(resolve));
    });
    rerender();
    expect(result.current).toBe(was);
  });
});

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
