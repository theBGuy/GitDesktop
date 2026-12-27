import { describe, expect, it, vi } from "vitest";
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
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => ({ get: async () => store.memory }),
  reloadToleratingEmptyStore: async () => {
    store.memory = store.file;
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
    [
      'a "false" mark',
      { approved: "false" },
      at(A),
      { kind: "current", commit: A },
    ],
    ["a 0 mark", { approved: 0 }, at(A), { kind: "current", commit: A }],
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
  const listed = (newest: string | null): ShownCommits => ({
    kind: "answered",
    newest,
  });
  const held = (why: ApproveHold) => ({ kind: "held", why });
  const allow = (commit: string) => ({ kind: "allow", commit });

  it.each<[string, HeadTip, ShownCommits, boolean, object]>([
    ["a tip not read yet", CHECKING, listed(A), false, held("checking")],
    ["a failed tip read", FAILED, listed(A), false, held("tip-failed")],
    ["a missing branch", MISSING, listed(A), false, held("missing")],
    [
      "a failed tip read over a failed list",
      FAILED,
      { kind: "failed" },
      false,
      held("tip-failed"),
    ],
    ["a pending list", at(A), { kind: "pending" }, true, held("checking")],
    ["a failed list", at(A), { kind: "failed" }, false, held("list-failed")],
    [
      "a list whose newest commit is not the tip",
      at(A),
      listed(B),
      false,
      held("checking"),
    ],
    [
      "a list whose newest commit is the tip",
      at(A),
      listed(A),
      false,
      allow(A),
    ],
    [
      "a list with commits under a read in flight",
      at(A),
      listed(A),
      true,
      allow(A),
    ],
    [
      "a list that spells the tip in uppercase",
      at(A),
      listed(A.toUpperCase()),
      false,
      allow(A),
    ],
    [
      "an empty list under a read in flight",
      at(A),
      listed(null),
      true,
      held("checking"),
    ],
    ["an empty list at rest", at(A), listed(null), false, allow(A)],
  ])("over %s", (_name, tip, shown, readInFlight, gate) => {
    expect(approveGate(tip, shown, readInFlight)).toEqual(gate);
  });
});

describe("the tip against the list", () => {
  const PENDING: ShownCommits = { kind: "pending" };
  const LIST_FAILED: ShownCommits = { kind: "failed" };
  const EMPTY: ShownCommits = { kind: "answered", newest: null };
  const ENDS_IN_TIP: ShownCommits = {
    kind: "answered",
    newest: A.toUpperCase(),
  };
  const ENDS_ELSEWHERE: ShownCommits = { kind: "answered", newest: B };
  const lists = [PENDING, LIST_FAILED, EMPTY, ENDS_IN_TIP, ENDS_ELSEWHERE];

  it.each<[string, HeadTip, boolean[]]>([
    ["a tip not read yet", CHECKING, [false, false, false, false, false]],
    ["a failed tip read", FAILED, [true, true, true, true, true]],
    ["a missing branch", MISSING, [false, false, false, false, false]],
    ["a known tip", at(A), [false, true, false, false, true]],
  ])(
    "asks for a re-read over %s, for a list that is pending, failed, empty, at the tip, elsewhere",
    (_name, tip, want) => {
      expect(lists.map((shown) => approveNeedsReread(tip, shown))).toEqual(
        want,
      );
    },
  );

  it.each<[string, HeadTip, boolean[]]>([
    ["a tip not read yet", CHECKING, [false, false, false, false, false]],
    ["a failed tip read", FAILED, [false, false, false, false, false]],
    ["a missing branch", MISSING, [false, false, false, false, false]],
    ["a known tip", at(A), [false, false, false, false, true]],
  ])(
    "sees another commit over %s, for a list that is pending, failed, empty, at the tip, elsewhere",
    (_name, tip, want) => {
      expect(lists.map((shown) => listEndsElsewhere(tip, shown))).toEqual(want);
    },
  );
});

describe("readLocalPrFromDisk", () => {
  it("answers what the file holds now, not what this window last read", async () => {
    store.memory = [pr({ approved: true, approvedCommit: A })];
    store.file = [pr({ id: "b" }), pr()];
    expect(await readLocalPrFromDisk("C:/repo", "a")).toEqual(pr());
    store.file = [pr({ id: "b" })];
    expect(await readLocalPrFromDisk("C:/repo", "a")).toBeUndefined();
  });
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
    ["an odd mark", { approved: "false" }],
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
