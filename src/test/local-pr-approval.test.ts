import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { gitMergeLocalPr } from "@/lib/git/api";
import { useMergeLocalPr } from "@/lib/git/queries";
import type { StoreFile } from "@/lib/plugin-store";
import {
  APPROVAL_HOLD_TEXT,
  type ApprovalState,
  type ApproveHold,
  approvalIsSet,
  approvalLineParts,
  approvalReadsPressed,
  approvalState,
  approveGate,
  approveNeedsReread,
  clearApproval,
  type HeadTip,
  headTipOf,
  listEndsElsewhere,
  type ShownCommits,
  setApproval,
} from "@/lib/pulls/approval";
import { type LocalPr, readLocalPrFromDisk } from "@/lib/pulls/local";

/** The store as this window last read it, and the file another window has written. */
const store = vi.hoisted(() => ({
  memory: [] as unknown[],
  file: [] as unknown[],
  /** What a re-read says it found; only "read" takes the file's records. */
  found: "read" as StoreFile,
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitMergeLocalPr: vi.fn(),
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => ({
    get: async () => store.memory,
    entries: async () => [["C:/repo", store.memory]],
  }),
  reloadToleratingEmptyStore: async () => {
    if (store.found === "read") store.memory = store.file;
    return store.found;
  },
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (repo: string) => repo,
}));

const A = "a1b2c3d4".repeat(5);
const B = "b".repeat(40);
const LONG = "c0ffee12".repeat(8);

const CHECKING: HeadTip = { kind: "checking" };
const FAILED: HeadTip = { kind: "failed" };
const MISSING: HeadTip = { kind: "missing" };
const at = (commit: string): HeadTip => ({ kind: "at", commit });
const empty = (
  tipInBase: Extract<ShownCommits, { kind: "empty" }>["tipInBase"],
): ShownCommits => ({ kind: "empty", tipInBase });
const failed = (newest: string | null, tipAhead = false): ShownCommits => ({
  kind: "failed",
  newest,
  tipAhead,
});

function pr(over: Record<string, unknown> = {}): LocalPr {
  return {
    id: "a",
    title: "PR A",
    body: "",
    base: "main",
    head: "feature",
    status: "open",
    approved: false,
    labels: [],
    comments: [],
    createdAt: "2026-01-01T00:00:00Z",
    ...over,
  } as LocalPr;
}

describe("headTipOf", () => {
  it.each<[string, unknown, HeadTip]>([
    ["null", null, MISSING],
    ["a 40-hex id", A, at(A)],
    ["an uppercase id", A.toUpperCase(), at(A)],
    ["a 64-hex id", LONG, at(LONG)],
    ["a short id", A.slice(0, 7), FAILED],
    ["an empty string", "", FAILED],
    ["a number", 7, FAILED],
    ["no answer", undefined, FAILED],
  ])("reads %s", (_name, answer, tip) => {
    expect(headTipOf(answer)).toEqual(tip);
  });
});

describe("approvalState", () => {
  it.each<[string, Record<string, unknown>, HeadTip, ApprovalState]>([
    ["a true mark", { approved: true }, at(A), { kind: "current", commit: A }],
    ["a false mark", { approved: false }, at(A), { kind: "none" }],
    ["a null mark", { approved: null }, at(A), { kind: "none" }],
    ["a missing mark", { approved: undefined }, at(A), { kind: "none" }],
    ['a "false" mark', { approved: "false" }, at(A), { kind: "none" }],
    ['a "true" mark', { approved: "true" }, at(A), { kind: "none" }],
    ["an empty mark", { approved: "" }, at(A), { kind: "none" }],
    ["a 0 mark", { approved: 0 }, at(A), { kind: "none" }],
    ["a 1 mark", { approved: 1 }, at(A), { kind: "none" }],
    ["an object mark", { approved: {} }, at(A), { kind: "none" }],
    ["a tip not read yet", {}, CHECKING, { kind: "checking", commit: A }],
    [
      "a failed tip read",
      {},
      FAILED,
      { kind: "unreadable", commit: A, missing: false },
    ],
    [
      "a missing branch",
      {},
      MISSING,
      { kind: "unreadable", commit: A, missing: true },
    ],
    ["another tip", {}, at(B), { kind: "changed", commit: A }],
    [
      "an uppercase commit on the same tip",
      { approvedCommit: A.toUpperCase() },
      at(A),
      { kind: "current", commit: A },
    ],
    [
      "an uppercase commit on another tip",
      { approvedCommit: A.toUpperCase() },
      at(B),
      { kind: "changed", commit: A },
    ],
    [
      "a 64-hex commit",
      { approvedCommit: LONG },
      at(LONG),
      { kind: "current", commit: LONG },
    ],
  ])("over %s", (_name, over, tip, state) => {
    expect(
      approvalState(pr({ approved: true, approvedCommit: A, ...over }), tip),
    ).toEqual(state);
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["a number", 7],
    ["39 hex", A.slice(1)],
    ["a branch name", "feature"],
  ])("an approved commit that is %s names none, whatever the tip", (_n, id) => {
    const record = pr({ approved: true, approvedCommit: id });
    for (const tip of [CHECKING, FAILED, MISSING, at(A)])
      expect(approvalState(record, tip)).toEqual({ kind: "unnamed" });
  });

  it("a commit left behind without the mark is no approval", () => {
    expect(approvalState(pr({ approvedCommit: A }), at(A))).toEqual({
      kind: "none",
    });
  });

  it("reads as pressed unless there is no approval or it is known not to count", () => {
    const states: [ApprovalState, boolean][] = [
      [{ kind: "none" }, false],
      [{ kind: "unnamed" }, false],
      [{ kind: "changed", commit: A }, false],
      [{ kind: "checking", commit: A }, true],
      [{ kind: "unreadable", commit: A, missing: false }, true],
      [{ kind: "unreadable", commit: A, missing: true }, true],
      [{ kind: "current", commit: A }, true],
    ];
    for (const [state, pressed] of states)
      expect(approvalReadsPressed(state), state.kind).toBe(pressed);
  });
});

describe("approveGate", () => {
  const listed = (newest: string): ShownCommits => ({ kind: "listed", newest });
  const held = (why: ApproveHold) => ({ kind: "held", why });
  const allow = (commit: string) => ({ kind: "allow", commit });

  it.each<[string, HeadTip, ShownCommits, object]>([
    ["a tip not read yet", CHECKING, listed(A), held("checking")],
    ["a failed tip read", FAILED, listed(A), held("tip-failed")],
    ["a missing branch", MISSING, listed(A), held("missing")],
    [
      "a failed tip read over a failed list",
      FAILED,
      failed(A),
      held("tip-failed"),
    ],
    [
      "a tip not read yet over an empty list",
      CHECKING,
      empty("yes"),
      held("checking"),
    ],
    ["a pending list", at(A), { kind: "pending" }, held("checking")],
    ["a failed list", at(A), failed(null), held("list-failed")],
    ["a failed list at the tip", at(A), failed(A), held("list-failed")],
    ["a failed list elsewhere", at(A), failed(B), held("list-failed")],
    [
      "a failed empty list whose tip the base lacks",
      at(A),
      failed(null, true),
      held("list-failed"),
    ],
    [
      "a list whose newest commit is not the tip",
      at(A),
      listed(B),
      held("checking"),
    ],
    ["a list whose newest commit is the tip", at(A), listed(A), allow(A)],
    [
      "a list that spells the tip in uppercase",
      at(A),
      listed(A.toUpperCase()),
      allow(A),
    ],
    ["an empty list whose tip the base holds", at(A), empty("yes"), allow(A)],
    // The list can be behind the tip, or be another ref's: a branch named
    // `refs/tags/x` beside a tag `x` lists the tag's commits.
    [
      "an empty list whose tip the base lacks",
      at(A),
      empty("no"),
      held("checking"),
    ],
    [
      "an empty list whose tip is not looked up yet",
      at(A),
      empty("checking"),
      held("checking"),
    ],
    [
      "an empty list whose tip couldn't be looked up",
      at(A),
      empty("failed"),
      held("list-failed"),
    ],
  ])("over %s", (_name, tip, shown, gate) => {
    expect(approveGate(tip, shown)).toEqual(gate);
  });
});

describe("the tip against the list", () => {
  const lists: Record<string, ShownCommits> = {
    pending: { kind: "pending" },
    failed: failed(null),
    "failed, at the tip": failed(A.toUpperCase()),
    "failed, elsewhere": failed(B),
    "failed, empty, tip not in the base": failed(null, true),
    "at the tip": { kind: "listed", newest: A.toUpperCase() },
    elsewhere: { kind: "listed", newest: B },
    "empty, unchecked": empty("checking"),
    "empty, check failed": empty("failed"),
    "empty, tip in the base": empty("yes"),
    "empty, tip not in the base": empty("no"),
  };
  /** The lists `holds` answers true for. */
  const where = (holds: (shown: ShownCommits) => boolean) =>
    Object.keys(lists).filter((name) => holds(lists[name]));

  it.each<[string, HeadTip, string[]]>([
    ["a tip not read yet", CHECKING, []],
    ["a failed tip read", FAILED, Object.keys(lists)],
    ["a missing branch", MISSING, []],
    [
      "a known tip",
      at(A),
      [
        "failed",
        "failed, at the tip",
        "failed, elsewhere",
        "failed, empty, tip not in the base",
        "elsewhere",
        "empty, check failed",
        "empty, tip not in the base",
      ],
    ],
  ])("asks for a re-read over %s", (_name, tip, want) => {
    expect(where((shown) => approveNeedsReread(tip, shown))).toEqual(want);
  });

  it.each<[string, HeadTip, string[]]>([
    ["a tip not read yet", CHECKING, []],
    ["a failed tip read", FAILED, []],
    ["a missing branch", MISSING, []],
    [
      "a known tip",
      at(A),
      [
        "failed, elsewhere",
        "failed, empty, tip not in the base",
        "elsewhere",
        "empty, tip not in the base",
      ],
    ],
  ])("sees a contradiction over %s", (_name, tip, want) => {
    expect(where((shown) => listEndsElsewhere(tip, shown))).toEqual(want);
  });
});

describe("readLocalPrFromDisk", () => {
  it("answers what the file holds now, not what this window last read", async () => {
    store.memory = [pr({ approved: true, approvedCommit: A })];
    store.file = [pr({ id: "b" }), pr()];
    expect(await readLocalPrFromDisk("C:/repo", "a")).toEqual(pr());
    store.file = [pr({ id: "b" })];
    expect(await readLocalPrFromDisk("C:/repo", "a")).toBeUndefined();
  });

  it.each<StoreFile>(["empty", "missing"])(
    "an approval only memory holds over a file that is %s starts no merge",
    async (found) => {
      vi.mocked(gitMergeLocalPr).mockReset();
      vi.mocked(gitMergeLocalPr).mockRejectedValue(new Error("reached git"));
      const client = new QueryClient();
      const { result } = renderHook(() => useMergeLocalPr("C:/repo"), {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client }, children),
      });
      const run = () =>
        act(() =>
          result.current
            .mutateAsync({
              id: "a",
              base: "main",
              head: "feature",
              message: "m",
              strategy: "merge",
              approvedCommit: A,
              alreadyMergedOnly: false,
            })
            .then(
              () => "merged",
              (e: Error) => e.message,
            ),
        );
      const approved = [pr({ approved: true, approvedCommit: A })];
      Object.assign(store, { memory: approved, file: approved, found });
      expect(await run()).toMatch(/saved record couldn't be read/);
      expect(gitMergeLocalPr).not.toHaveBeenCalled();
      // The same record in a readable file is taken to git.
      store.found = "read";
      expect(await run()).toBe("reached git");
      client.clear();
    },
  );
});

describe("writing an approval", () => {
  it("sets the mark and the commit together", () => {
    expect(setApproval(pr({ approvedCommit: B }), A)).toEqual(
      pr({ approved: true, approvedCommit: A }),
    );
  });

  it("clears nothing on a record that holds neither", () => {
    for (const approved of [false, null, undefined]) {
      const clean = pr({ approved });
      expect(clearApproval(clean)).toBe(clean);
    }
  });

  it.each([
    ["a named approval", { approved: true, approvedCommit: A }],
    ["an unnamed approval", { approved: true }],
    ['a "false" mark', { approved: "false" }],
    ["a 0 mark", { approved: 0 }],
    ["a 1 mark", { approved: 1 }],
    ["an empty mark", { approved: "" }],
    ["an object mark", { approved: {} }],
    ["a commit left behind", { approvedCommit: A }],
  ])("removes %s from the stored record", (_name, over) => {
    const cleared = clearApproval(pr(over));
    expect(approvalIsSet(cleared)).toBe(false);
    const stored = JSON.parse(JSON.stringify(cleared));
    expect(stored).toEqual(pr());
    expect(stored).not.toHaveProperty("approvedCommit");
  });
});

describe("the approval's words", () => {
  const sentence = (state: ApprovalState, head = "feat/import-csv") =>
    approvalLineParts(state, head)
      ?.map((part) => part.text)
      .join("") ?? null;

  it("asks for a new approval after the branch changed, naming the approved commit", () => {
    const state: ApprovalState = { kind: "changed", commit: A };
    expect(sentence(state)).toBe(
      "feat/import-csv changed after a1b2c3d was approved. Approve again to merge.",
    );
    const parts = approvalLineParts(state, "feat/import-csv") ?? [];
    expect(parts.filter((part) => part.kind !== "text")).toEqual([
      { kind: "branch", text: "feat/import-csv" },
      { kind: "commit", text: "a1b2c3d" },
    ]);
  });

  it("asks for a new approval when the stored one names no commit", () => {
    expect(sentence({ kind: "unnamed" })).toBe(
      "This approval doesn't say which commit it was for. Approve again to merge.",
    );
  });

  it.each<ApprovalState>([
    { kind: "none" },
    { kind: "checking", commit: A },
    { kind: "unreadable", commit: A, missing: false },
    { kind: "unreadable", commit: A, missing: true },
    { kind: "current", commit: A },
  ])("has no line for $kind", (state) => {
    expect(sentence(state)).toBeNull();
  });

  it("names the branches in every hold", () => {
    const texts = Object.fromEntries(
      Object.entries(APPROVAL_HOLD_TEXT).map(([why, text]) => [
        why,
        text("feature", "main"),
      ]),
    );
    expect(texts).toEqual({
      checking: "Checking feature for new commits…",
      "tip-failed":
        "Couldn't read feature's latest commit, so approving and merging have to wait.",
      missing:
        "feature is not a local branch, so there is nothing to approve or merge.",
      "list-failed":
        "Couldn't compare feature with main, so approving has to wait.",
    });
  });
});
