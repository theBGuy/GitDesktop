// The cleanup of a deleted or closed pull request's unfinished update, over the real store: the
// worktree holds the user's conflict work, so a delete or close whose save is refused must not
// reach the hook through a list that is read while that save goes on, nor may a relocate, which
// takes the records away from the location that is still on screen. Nor may the sweep of a location
// whose own list lacks the record, since the records are still under another key.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { putFile, resetDisk } from "./fixtures/settings-disk";

const h = vi.hoisted(() => ({
  discard: vi.fn(async () => ({ status: "discarded" })),
  sweep: vi.fn(async () => undefined),
  close: vi.fn(async () => 0),
  /** Git can't tell which repository a checkout belongs to. */
  isIdentityUnknown: false,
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
      if (command === "git_repo_identity")
        return h.isIdentityUnknown ? args.repoPath : `${args.repoPath}/.git`;
      if (command === "review_notes_relocate") return undefined;
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
});
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  gitCleanupOrphanedResolveWorktrees: h.sweep,
  gitCloseAbandonedLocalPrUpdates: h.close,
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

/** The hook at `repo`, past its one sweep, which keeps the update's worktree and journal entry. */
async function sweptAt(repo: string) {
  const { queryClient } = await import("@/lib/query-client");
  const { useCleanupResolveWorktrees } = await import(
    "@/features/pulls/useCleanupResolveWorktrees"
  );
  const { rerender } = renderHook(
    (open: string) => useCleanupResolveWorktrees(open),
    {
      initialProps: repo,
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  );
  await waitFor(() => expect(h.close).toHaveBeenCalledTimes(1));
  expect(h.sweep.mock.calls).toEqual([[repo, [UPDATE.worktreePath]]]);
  expect(h.close).toHaveBeenCalledWith(repo, [UPDATE.opId]);
  await pause();
  return { open: rerender };
}

/** The hook over a file with the open pull request and its update, past its one sweep. */
async function mounted() {
  const file = putFile("local-prs.json", fileWith(PR, OTHER));
  const store = await import("@/lib/pulls/local");
  const { queryClient } = await import("@/lib/query-client");
  const { localPrKey } = await import("@/lib/pulls/queries");
  const { open } = await sweptAt(REPO);
  const readAgain = () =>
    queryClient.invalidateQueries({ queryKey: localPrKey(REPO) });
  const relist = () => act(readAgain);
  return { file, store, open, readAgain, relist };
}

const clock = performance.now.bind(performance);
/** Has git asked again, `hours` on, which repository a checkout belongs to, and tell or not. */
function askAgain(hours: number, isIdentityUnknown: boolean) {
  h.isIdentityUnknown = isIdentityUnknown;
  const passed = hours * 3_600_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock() + passed);
}

/** Has `before` run ahead of the plugin's answer with every key, which a look at every record
 *  asks for. */
function atLook(before: () => Promise<void>) {
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: object) => Promise<unknown>;
      };
    }
  ).__TAURI_INTERNALS__;
  const real = internals.invoke;
  vi.spyOn(internals, "invoke").mockImplementation(async (command, args) => {
    if (command === "plugin:store|entries") await before();
    return real(command, args);
  });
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
  h.close.mockClear();
  h.isIdentityUnknown = false;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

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

it("keeps the worktree when a relocate has moved the records, and the old location's list is read again", async () => {
  const { relist } = await mounted();
  const { migrateRepoData } = await import("@/lib/repo-data-migration");
  const { listLocalPrs } = await import("@/lib/pulls/local");
  await act(() => migrateRepoData(REPO, "C:/repos/moved"));
  await relist();
  await pause();
  expect(await listLocalPrs(REPO)).toEqual([]);
  expect(h.discard).not.toHaveBeenCalled();
});

it("keeps the worktree when a relocate was refused, and git can't tell the old location's repository any more", async () => {
  const { file } = await mounted();
  const { migrateRepoData } = await import("@/lib/repo-data-migration");
  const { listLocalPrs } = await import("@/lib/pulls/local");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  askAgain(1, true);
  file.nextSaves = ["fails", "fails"];
  await act(() => migrateRepoData(REPO, "C:/repos/moved"));
  await pause();
  expect(file.text).toBe(fileWith(PR, OTHER));
  expect(await listLocalPrs(REPO)).toEqual([]);
  expect(h.discard).not.toHaveBeenCalled();
});

it("keeps the worktree while git can't tell the repository, and discards it once the pull request is back and deleted", async () => {
  const { store, relist } = await mounted();
  askAgain(1, true);
  await relist();
  await pause();
  expect(await store.listLocalPrs(REPO)).toEqual([]);
  expect(h.discard).not.toHaveBeenCalled();
  askAgain(2, false);
  await relist();
  // The hook sees that list too.
  await pause();
  expect(await store.listLocalPrs(REPO)).toHaveLength(2);
  await deleteIt(store);
  await relist();
  await waitFor(() => expect(h.discard).toHaveBeenCalledTimes(1));
  expect(h.discard).toHaveBeenCalledWith(...discardUnder(UPDATE.head));
});

it("keeps the worktree when a record under another key names its path, with a broken op id", async () => {
  const { file, store, relist } = await mounted();
  const broken = { ...PR, pendingUpdate: { ...UPDATE, opId: 7 } };
  file.text = JSON.stringify({ "C:/repos/moved/.git": [broken] });
  await store.reloadLocalPrs();
  await relist();
  await pause();
  expect(await store.listLocalPrs(REPO)).toEqual([]);
  expect(h.discard).not.toHaveBeenCalled();
});

it("keeps the worktree of a deleted pull request when the look at every record fails", async () => {
  const { store, relist } = await mounted();
  await deleteIt(store);
  const look = vi.fn(async () => {
    throw new Error("no such store");
  });
  atLook(look);
  await relist();
  await waitFor(() => expect(look).toHaveBeenCalledTimes(1));
  await pause();
  expect(h.discard).not.toHaveBeenCalled();
  // The failure starts no read of its own.
  expect(look).toHaveBeenCalledTimes(1);
});

it("discards nothing in a repository that is opened while every record is looked at", async () => {
  const { store, open, relist } = await mounted();
  await deleteIt(store);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const look = vi.fn(() => held);
  atLook(look);
  await relist();
  await waitFor(() => expect(look).toHaveBeenCalledTimes(1));
  open("C:/repos/next");
  await pause();
  await act(async () => answer());
  await waitFor(() => expect(h.close).toHaveBeenCalledTimes(2));
  await pause();
  expect(h.discard).not.toHaveBeenCalled();
});

it("keeps the worktree at the new location when a relocate was refused in both rounds", async () => {
  const file = putFile("local-prs.json", fileWith(PR, OTHER));
  const { migrateRepoData } = await import("@/lib/repo-data-migration");
  const { listLocalPrs } = await import("@/lib/pulls/local");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  file.nextSaves = ["fails", "fails"];
  const moved = "C:/repos/moved";
  await migrateRepoData(REPO, moved);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(file.text).toBe(fileWith(PR, OTHER));
  expect(await listLocalPrs(moved)).toEqual([]);
  await sweptAt(moved);
  expect(h.discard).not.toHaveBeenCalled();
});

it("keeps the worktree when git can't tell which repository it is, and the list is empty for that", async () => {
  putFile("local-prs.json", fileWith(PR, OTHER));
  const { listLocalPrs } = await import("@/lib/pulls/local");
  h.isIdentityUnknown = true;
  expect(await listLocalPrs(REPO)).toEqual([]);
  await sweptAt(REPO);
  expect(h.discard).not.toHaveBeenCalled();
});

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
