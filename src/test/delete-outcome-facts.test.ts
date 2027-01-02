import { beforeEach, describe, expect, it, vi } from "vitest";
import { gitDeleteBranch } from "@/lib/git/api/branches";
import { removeWorktree } from "@/lib/git/worktree";
import { invoke } from "@/lib/tauri/invoke";

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(),
}));

const REPO = "C:/repos/demo";
const TIP = "a".repeat(40);

beforeEach(() => {
  vi.mocked(invoke).mockReset();
});

describe("gitDeleteBranch's outcome facts", () => {
  it.each([
    ["a string", "yes"],
    ["undefined", undefined],
    ["null", null],
    ["a number", 1],
  ])("reads a Keep local mark that is %s as marked", async (_label, wire) => {
    vi.mocked(invoke).mockResolvedValueOnce({
      status: "deleted",
      tip: TIP,
      keptLocal: wire,
      upstream: "origin/x",
    });
    expect(await gitDeleteBranch(REPO, "feat", TIP)).toEqual({
      status: "deleted",
      tip: TIP,
      keptLocal: true,
      upstream: "origin/x",
      session: null,
    });
  });

  it("passes an unmarked branch through and drops an upstream that isn't a string", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      status: "deleted",
      tip: TIP,
      keptLocal: false,
      upstream: 42,
    });
    expect(await gitDeleteBranch(REPO, "feat", TIP)).toEqual({
      status: "deleted",
      tip: TIP,
      keptLocal: false,
      upstream: null,
      session: null,
    });
  });

  it.each([
    ["s1", "s1"],
    [null, null],
    [7, null],
  ])("reads the session %j as %j", async (session, read) => {
    vi.mocked(invoke).mockResolvedValueOnce({
      status: "deleted",
      tip: TIP,
      keptLocal: false,
      upstream: null,
      session,
    });
    expect(await gitDeleteBranch(REPO, "feat", TIP)).toMatchObject({
      session: read,
    });
  });

  it("leaves a tip-moved answer as it came", async () => {
    const moved = { status: "tipMoved", expected: TIP, actual: "b".repeat(40) };
    vi.mocked(invoke).mockResolvedValueOnce(moved);
    expect(await gitDeleteBranch(REPO, "feat", TIP)).toEqual(moved);
  });
});

describe("removeWorktree's outcome facts", () => {
  it("reads a deleted branch's mark that isn't a boolean as marked", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      branchCleanup: "deleted",
      branchTip: TIP,
      branchKeptLocal: "yes",
      branchUpstream: 42,
      tipMoved: null,
    });
    expect(await removeWorktree(REPO, "C:/wt", "feat", false, TIP)).toEqual({
      branchCleanup: "deleted",
      branchTip: TIP,
      branchKeptLocal: true,
      branchUpstream: null,
      branchSession: null,
      tipMoved: null,
    });
  });

  it("passes a deleted branch's facts through", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      branchCleanup: "deleted",
      branchTip: TIP,
      branchKeptLocal: false,
      branchUpstream: "origin/feat",
      branchSession: "s1",
      tipMoved: null,
    });
    expect(await removeWorktree(REPO, "C:/wt", "feat", false, TIP)).toEqual({
      branchCleanup: "deleted",
      branchTip: TIP,
      branchKeptLocal: false,
      branchUpstream: "origin/feat",
      branchSession: "s1",
      tipMoved: null,
    });
  });

  it.each([
    ["s1", "s1"],
    [null, null],
    [undefined, null],
    [7, null],
  ])("reads the deleted branch's session %j as %j", async (session, read) => {
    vi.mocked(invoke).mockResolvedValueOnce({
      branchCleanup: "deleted",
      branchTip: TIP,
      branchKeptLocal: false,
      branchUpstream: null,
      branchSession: session,
      tipMoved: null,
    });
    const out = await removeWorktree(REPO, "C:/wt", "feat", false, TIP);
    expect(out.branchSession).toBe(read);
  });

  it("sends the turn only when it is given, beside what the user was shown", async () => {
    const answer = {
      branchCleanup: "notRequested",
      branchTip: null,
      branchKeptLocal: null,
      branchUpstream: null,
      tipMoved: null,
    };
    vi.mocked(invoke).mockClear();
    const first = { repoPath: REPO, path: "C:/wt", branch: null, force: false };
    const shown = { branch: "my/feat", head: "" };
    for (const turn of [undefined, "first", "second"] as const) {
      vi.mocked(invoke).mockResolvedValueOnce(answer);
      await removeWorktree(REPO, "C:/wt", null, false, undefined, turn, shown);
    }
    expect(vi.mocked(invoke).mock.calls).toStrictEqual([
      ["git_worktree_remove", { ...first, shown }],
      ["git_worktree_remove", { ...first, turn: "first", shown }],
      ["git_worktree_remove", { ...first, turn: "second", shown }],
    ]);
  });

  it("sends the worktree the user was shown only when it is given", async () => {
    vi.mocked(invoke).mockClear();
    vi.mocked(invoke).mockResolvedValueOnce({
      branchCleanup: "notRequested",
      branchTip: null,
      branchKeptLocal: null,
      branchUpstream: null,
      tipMoved: null,
    });
    const shown = { branch: "my/feat", head: TIP };
    await removeWorktree(
      REPO,
      "C:/wt",
      null,
      true,
      undefined,
      undefined,
      shown,
    );
    vi.mocked(invoke).mockResolvedValueOnce({ branchCleanup: "notRequested" });
    await removeWorktree(REPO, "C:/wt", null, true);
    const args = { repoPath: REPO, path: "C:/wt", branch: null, force: true };
    expect(vi.mocked(invoke).mock.calls).toStrictEqual([
      ["git_worktree_remove", { ...args, shown }],
      ["git_worktree_remove", args],
    ]);
  });

  it("carries no mark for a branch it spared", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      branchCleanup: "sparedMoved",
      branchTip: null,
      branchKeptLocal: true,
      branchUpstream: null,
      tipMoved: { expected: TIP, actual: "b".repeat(40) },
    });
    expect(
      (await removeWorktree(REPO, "C:/wt", "feat", false, TIP)).branchKeptLocal,
    ).toBeNull();
  });
});
