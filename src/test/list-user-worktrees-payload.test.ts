import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanedUserWorktreesOptions,
  userWorktreesOptions,
  userWorktreesPeekOptions,
  worktreeKey,
} from "@/lib/git/queries";
import { listUserWorktrees } from "@/lib/git/worktree";
import { invoke } from "@/lib/tauri/invoke";

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(async () => []),
}));

const REPO = "C:/repos/demo";
const COMMAND = "git_worktree_list_user";

beforeEach(() => {
  vi.mocked(invoke).mockClear();
});

describe("listUserWorktrees payload", () => {
  it("sends no prune key with prune: true", async () => {
    await listUserWorktrees(REPO, { prune: true });
    expect(vi.mocked(invoke).mock.calls).toStrictEqual([
      [COMMAND, { repoPath: REPO }],
    ]);
  });

  it("sends prune: false when asked to skip the prune", async () => {
    await listUserWorktrees(REPO, { prune: false });
    expect(vi.mocked(invoke).mock.calls).toStrictEqual([
      [COMMAND, { repoPath: REPO, prune: false }],
    ]);
  });
});

describe("user worktree query options", () => {
  it("skips the prune for the shared options and the peek, and keeps it for the cleaned ones", async () => {
    await userWorktreesOptions(REPO).queryFn();
    await userWorktreesPeekOptions(REPO).queryFn();
    await cleanedUserWorktreesOptions(REPO).queryFn({
      client: new QueryClient(),
    });
    expect(vi.mocked(invoke).mock.calls).toStrictEqual([
      [COMMAND, { repoPath: REPO, prune: false }],
      [COMMAND, { repoPath: REPO, prune: false }],
      [COMMAND, { repoPath: REPO }],
    ]);
  });

  it("files all three under the shared key, so one invalidation reaches each", async () => {
    const client = new QueryClient();
    const keys = [
      userWorktreesOptions(REPO).queryKey,
      userWorktreesPeekOptions(REPO).queryKey,
      cleanedUserWorktreesOptions(REPO).queryKey,
    ];
    expect(new Set(keys.map((k) => JSON.stringify(k))).size).toBe(3);
    for (const key of keys) client.setQueryData(key, []);
    await client.invalidateQueries({ queryKey: worktreeKey(REPO) });
    expect(keys.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual(
      [true, true, true],
    );
  });
});
