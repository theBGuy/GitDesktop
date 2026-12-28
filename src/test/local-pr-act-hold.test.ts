import { describe, expect, it } from "vitest";
import {
  type LocalPr,
  type LocalPrActHold,
  localPrActHold,
  localPrActRefusal,
  type PendingMerge,
  type PendingUpdate,
} from "@/lib/pulls/local";

const SHOWN = { base: "main", head: "feature" };

const MERGING: PendingMerge = {
  ...SHOWN,
  strategy: "merge",
  message: "m",
  worktreePath: "C:/data/gd-resolve-0123456789ab",
  worktreeId: "0123456789ab",
  opId: "op-1",
  startedAt: "2026-01-01T00:00:00Z",
};
const UPDATING: PendingUpdate = {
  ...SHOWN,
  worktreePath: "C:/data/gd-resolve-ba9876543210",
  worktreeId: "ba9876543210",
  opId: "op-2",
  journalRepo: "C:/repo",
  startedAt: "2026-01-01T00:00:00Z",
};

function pr(over: Record<string, unknown> = {}): LocalPr {
  return {
    id: "a",
    title: "PR A",
    body: "",
    ...SHOWN,
    status: "open",
    approved: false,
    labels: [],
    comments: [],
    createdAt: "2026-01-01T00:00:00Z",
    ...over,
  } as LocalPr;
}

describe("localPrActHold", () => {
  it.each<[string, LocalPr | undefined, LocalPrActHold | null]>([
    ["an unchanged record", pr(), null],
    ["a missing record", undefined, "gone"],
    ["a closed record", pr({ status: "closed" }), "not-open"],
    ["a merged record", pr({ status: "merged" }), "not-open"],
    ["another base", pr({ base: "stable" }), "moved"],
    ["another head", pr({ head: "feature-2" }), "moved"],
    ["a paused merge", pr({ pendingMerge: MERGING }), "merging"],
    ["an unfinished update", pr({ pendingUpdate: UPDATING }), "updating"],
    // The order: each row holds for every later reason too.
    [
      "a closed record on another base with both resolutions",
      pr({
        status: "closed",
        base: "stable",
        pendingMerge: MERGING,
        pendingUpdate: UPDATING,
      }),
      "not-open",
    ],
    [
      "another base with both resolutions",
      pr({ base: "stable", pendingMerge: MERGING, pendingUpdate: UPDATING }),
      "moved",
    ],
    [
      "both resolutions",
      pr({ pendingMerge: MERGING, pendingUpdate: UPDATING }),
      "merging",
    ],
    ["a merge without a worktree", pr({ pendingMerge: {} }), null],
    ["a null merge", pr({ pendingMerge: null }), null],
    ["a text merge", pr({ pendingMerge: "paused" }), null],
    [
      "an update that misses a field",
      pr({ pendingUpdate: { ...UPDATING, opId: null } }),
      null,
    ],
    ["a null update", pr({ pendingUpdate: null }), null],
  ])("over %s", (_name, record, hold) => {
    expect(localPrActHold(record, SHOWN)).toBe(hold);
  });
});

describe("localPrActRefusal", () => {
  it("words every refusal an act can show", () => {
    expect({
      merge: (
        ["gone", "not-open", "moved", "merging", "updating"] as const
      ).map((hold) => localPrActRefusal(hold, "merge")),
      update: (
        ["gone", "not-open", "moved", "merging", "updating"] as const
      ).map((hold) => localPrActRefusal(hold, "update")),
      publish: (["not-open", "moved", "merging", "updating"] as const).map(
        (hold) => localPrActRefusal(hold, "publish"),
      ),
      approve: [localPrActRefusal("moved", "approve")],
      close: (["merging", "updating"] as const).map((hold) =>
        localPrActRefusal(hold, "close"),
      ),
    }).toEqual({
      merge: [
        "This pull request no longer exists, so nothing was merged.",
        "This pull request is no longer open, so nothing was merged.",
        "This pull request's branches changed meanwhile, so nothing was merged. Check them, then merge.",
        "This pull request has a paused merge, so nothing was merged. Finish or abort it first.",
        "This pull request has an unfinished conflict resolution, so nothing was merged. Finish or discard it first.",
      ],
      update: [
        "This pull request no longer exists, so nothing was updated.",
        "This pull request is no longer open, so nothing was updated.",
        "This pull request's branches changed meanwhile, so nothing was updated. Check them, then try again.",
        "This pull request has a paused merge, so nothing was updated. Finish or abort it first.",
        "This pull request has an unfinished conflict resolution, so nothing was updated. Finish or discard it first.",
      ],
      publish: [
        "This pull request is no longer open, so it wasn't published.",
        "This pull request's branches changed meanwhile, so it wasn't published. Check them, then publish.",
        "This pull request has a paused merge, so it wasn't published. Finish or abort it first.",
        "This pull request has an unfinished conflict resolution, so it wasn't published. Finish or discard it first.",
      ],
      approve: [
        "This pull request's branches changed meanwhile, so it wasn't approved. Check them, then approve.",
      ],
      close: [
        "This pull request has a paused merge, so it wasn't closed. Finish or abort it first.",
        "This pull request has an unfinished conflict resolution, so it wasn't closed. Finish or discard it first.",
      ],
    });
  });

  it("has no words for a close over changed branches", () => {
    // @ts-expect-error close never asks about the branches.
    expect(() => localPrActRefusal("moved", "close")).not.toThrow();
  });
});
