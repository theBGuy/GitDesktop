// The cleanup of a deleted or closed pull request's unfinished update, over the real store: the
// worktree holds the user's conflict work, so a delete or close whose save is refused must not
// reach the hook through a list that is read while that save goes on, nor may a relocate, which
// takes the records away from the location that is still on screen.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { putFile, resetDisk } from "./fixtures/settings-disk";

const h = vi.hoisted(() => ({
  discard: vi.fn(async () => ({ status: "discarded" })),
  sweep: vi.fn(async () => undefined),
}));

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) => {
  const real = await original<typeof import("@/lib/tauri/invoke")>();
  return (await import("./fixtures/settings-disk")).withStoreStep({
    ...real,
    invoke: (async (command: string, args: { repoPath: string }) => {
      if (command === "git_repo_identity") return `${args.repoPath}/.git`;
      if (command === "review_notes_relocate") return undefined;
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
});
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  gitCleanupOrphanedResolveWorktrees: h.sweep,
  gitCloseAbandonedLocalPrUpdates: async () => 0,
  gitDiscardLocalPrUpdate: h.discard,
}));

const REPO = "C:/repos/shop";
const UPDATE = {
  base: "main",
  head: "feat-then",
  worktreePath: "C:/data/wt/gd-resolve-000000000001",
  worktreeId: "000000000001",
  opId: "op-1",
  journalRepo: REPO,
  startedAt: "2026-11-02T00:00:00.000Z",
};
const PR = {
  id: "a",
  title: "PR A",
  body: "",
  base: "main",
  head: "feat",
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: "2026-11-01T00:00:00.000Z",
  pendingUpdate: UPDATE,
};
const OTHER = { ...PR, id: "b", pendingUpdate: undefined };
const fileWith = (...prs: object[]) =>
  JSON.stringify({ [`${REPO}/.git`]: prs });
/** What the discard of a pull request is called with, under `head`. */
const discardUnder = (head: string) => [
  REPO,
  head,
  UPDATE.worktreePath,
  UPDATE.worktreeId,
  UPDATE.opId,
  UPDATE.journalRepo,
];

const pause = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

/** The hook over a file with the open pull request and its update, past its one sweep. */
async function mounted() {
  const file = putFile("local-prs.json", fileWith(PR, OTHER));
  const store = await import("@/lib/pulls/local");
  const { queryClient } = await import("@/lib/query-client");
  const { localPrKey } = await import("@/lib/pulls/queries");
  const { useCleanupResolveWorktrees } = await import(
    "@/features/pulls/useCleanupResolveWorktrees"
  );
  renderHook(() => useCleanupResolveWorktrees(REPO), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => expect(h.sweep).toHaveBeenCalledTimes(1));
  expect(h.sweep).toHaveBeenCalledWith(REPO, [UPDATE.worktreePath]);
  await pause();
  const readAgain = () =>
    queryClient.invalidateQueries({ queryKey: localPrKey(REPO) });
  const relist = () => act(readAgain);
  return { file, store, readAgain, relist };
}

// Each test evaluates the modules anew; reading them for the first time can outlast a test.
beforeAll(async () => {
  await import("@/features/pulls/useCleanupResolveWorktrees");
}, 60_000);
beforeEach(() => {
  resetDisk();
  vi.resetModules();
  h.discard.mockClear();
  h.sweep.mockClear();
});
afterEach(cleanup);

const deleteIt = (store: typeof import("@/lib/pulls/local")) =>
  store.deleteLocalPr(REPO, "a");
const closeIt = (store: typeof import("@/lib/pulls/local")) =>
  store.updateLocalPr(REPO, "a", (pr) => ({ ...pr, status: "closed" }));

it.each([
  ["delete", deleteIt],
  ["close", closeIt],
])(
  "keeps the worktree when the save of a %s is refused, with a list read in the middle",
  async (_write, write) => {
    const { file, store, readAgain, relist } = await mounted();
    let refuse!: () => void;
    file.saveWait = new Promise<void>((r) => {
      refuse = r;
    });
    file.nextSaves = ["fails"];
    const refused = write(store).catch((e: unknown) => e);
    await vi.waitFor(() => expect(file.writes).toContain("save"));
    const relisted = readAgain();
    await pause();
    await act(async () => {
      refuse();
      expect(await refused).toMatchObject({ kind: "command" });
      await relisted;
    });
    await relist();
    await pause();
    expect(h.discard).not.toHaveBeenCalled();
    expect(file.text).toBe(fileWith(PR, OTHER));
  },
);

it.each([
  ["at the first try", []],
  ["at the second", ["fails" as const]],
])(
  "keeps the worktree when a relocate has moved the records %s and the old location is still open",
  async (_when, nextSaves) => {
    const { file } = await mounted();
    const { migrateRepoData } = await import("@/lib/repo-data-migration");
    file.nextSaves = nextSaves;
    const moved = "C:/repos/moved";
    await act(() => migrateRepoData(REPO, moved));
    expect(JSON.parse(file.text ?? "")).toEqual({
      [`${moved}/.git`]: JSON.parse(JSON.stringify([PR, OTHER])),
    });
    await pause();
    expect(h.discard).not.toHaveBeenCalled();
  },
);

it.each([
  // No record is left to name a head.
  ["deleted", deleteIt, UPDATE.head],
  ["closed", closeIt, PR.head],
])("discards the update of a pull request that was %s", async (...row) => {
  const [, write, head] = row;
  const { file, store, relist } = await mounted();
  await write(store);
  await relist();
  await waitFor(() => expect(h.discard).toHaveBeenCalledTimes(1));
  expect(h.discard).toHaveBeenCalledWith(...discardUnder(head));
  await relist();
  await pause();
  expect(h.discard).toHaveBeenCalledTimes(1);
  // The closed one's record is cleared behind it.
  expect(file.text).not.toContain(UPDATE.worktreeId);
});
