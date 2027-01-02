import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, StrictMode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  staleUpdateDiscards,
  useCleanupResolveWorktrees,
} from "@/features/pulls/useCleanupResolveWorktrees";
import {
  gitCleanupOrphanedResolveWorktrees,
  gitCloseAbandonedLocalPrUpdates,
  gitDiscardLocalPrUpdate,
  gitKeptResolves,
  gitMergeLocalPr,
  gitUpdateLocalPrHead,
  type KeptResolve,
  type LocalPrMergeOutcome,
  type LocalPrUpdateOutcome,
} from "@/lib/git/api";
import {
  type LocalPrUpdateDiscardVars,
  oplogCheckOptions,
  useMergeLocalPr,
  useStartLocalPrUpdate,
} from "@/lib/git/queries";
import { keptResolvesKey, useKeptResolves } from "@/lib/pulls/kept-resolves";
import {
  deleteLocalPr,
  type LocalPr,
  listEveryLocalPr,
  listLocalPrs,
  openPendingUpdate,
  type PendingUpdate,
  readLocalPrFromDisk,
  reloadLocalPrs,
  updateLocalPr,
} from "@/lib/pulls/local";
import { localPrKey } from "@/lib/pulls/queries";
import { useResolvePass } from "@/lib/stores/resolve-pass";
import { HEAD_TIP } from "./fixtures/local-pr-approval";
import { putFile } from "./fixtures/settings-disk";
import { unmockedCommands } from "./setup";

// The delete is the real one, over a file of its own: it leaves the mark the hook asks for.
vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return (await import("./fixtures/settings-disk")).withStoreStep({
    ...real,
    invoke: (async (command: string, args: { repoPath: string }) =>
      command === "git_repo_identity"
        ? args.repoPath
        : real.invoke(command, args)) as typeof real.invoke,
  });
});
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitCleanupOrphanedResolveWorktrees: vi.fn(),
  gitCloseAbandonedLocalPrUpdates: vi.fn(),
  gitDiscardLocalPrUpdate: vi.fn(),
  gitKeptResolves: vi.fn(),
  gitMergeLocalPr: vi.fn(),
  gitUpdateLocalPrHead: vi.fn(),
}));
// A start looks for missing worktrees first.
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listEveryLocalPr: vi.fn(),
  listLocalPrs: vi.fn(),
  readLocalPrFromDisk: vi.fn(),
  reloadLocalPrs: vi.fn(),
  updateLocalPr: vi.fn(),
}));

const REPO = "C:/repos/demo";
const OTHER_REPO = "C:/repos/elsewhere";
const SIBLING_CHECKOUT = "C:/repos/demo-linked";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const update = (
  n: number,
  over: Partial<PendingUpdate> = {},
): PendingUpdate => ({
  base: "main",
  head: `feat-${n}`,
  worktreePath: `C:/data/wt/gd-resolve-00000000000${n}`,
  worktreeId: `00000000000${n}`,
  opId: `op-${n}`,
  journalRepo: REPO,
  startedAt: "2026-11-02T00:00:00.000Z",
  ...over,
});

const pr = (id: string, over: Partial<LocalPr> = {}): LocalPr => ({
  id,
  title: id,
  body: "",
  base: "main",
  head: `head-${id}`,
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: "2026-11-01T00:00:00.000Z",
  ...over,
});

const MERGE_PATH = "C:/data/wt/gd-resolve-aaaaaaaaaaaa";
const merging = (id: string, opId: string | null = null) =>
  pr(id, {
    pendingMerge: {
      base: "main",
      head: `head-${id}`,
      strategy: "merge",
      message: "m",
      worktreePath: MERGE_PATH,
      worktreeId: "aaaaaaaaaaaa",
      opId,
      startedAt: "x",
    },
  });
const mergingAt = (worktreePath: string): LocalPr["pendingMerge"] => {
  const paused = merging("paused", "op-merge").pendingMerge;
  return paused && { ...paused, worktreePath };
};

let qc: QueryClient;
/** Each repo's records; a list read snapshots them when it STARTS. */
let stores: Map<string, Map<string, LocalPr>>;
/** When set, a list read of REPO waits on it after taking its snapshot. */
let listGate: Promise<void> | null;
/** The same for a read of every repository's records. */
let everyGate: Promise<void> | null;
/** The store's in-memory copy where it differs from disk (`stores`): list reads
 *  serve it until a reload drops it. */
let memory: Map<string, LocalPr[]>;

const storeOf = (repo: string) => {
  let store = stores.get(repo);
  if (!store) {
    store = new Map();
    stores.set(repo, store);
  }
  return store;
};
/** A linked checkout and the main one share one record set (identity keying). */
const sharedStore = (repo: string) =>
  storeOf(repo === SIBLING_CHECKOUT ? REPO : repo);
const recordsOf = (repo: string) =>
  memory.get(repo) ?? [...storeOf(repo).values()];
const setList = (repo: string, prs: LocalPr[]) =>
  stores.set(repo, new Map(prs.map((p) => [p.id, p])));

function mount(initialRepo: string) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(
    ({ repo }: { repo: string }) => useCleanupResolveWorktrees(repo),
    { initialProps: { repo: initialRepo }, wrapper },
  );
}

/** Deletes these pull requests of REPO in this window; the list keeps them until a test says. */
async function deleteHere(...ids: string[]) {
  putFile("local-prs.json", JSON.stringify({ [REPO]: recordsOf(REPO) }));
  for (const id of ids) await deleteLocalPr(REPO, id);
}

/** Re-reads the list as a refocus or another write would. */
const relist = (repo = REPO) =>
  act(async () => {
    await qc.invalidateQueries({ queryKey: localPrKey(repo) });
  });

const keepLists = () =>
  vi.mocked(gitCleanupOrphanedResolveWorktrees).mock.calls.map((c) => c[1]);

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  stores = new Map();
  listGate = null;
  everyGate = null;
  memory = new Map();
  vi.mocked(listLocalPrs).mockReset();
  vi.mocked(listLocalPrs).mockImplementation(async (repo) => {
    const snapshot = recordsOf(repo);
    if (listGate && repo === REPO) await listGate;
    return snapshot;
  });
  vi.mocked(listEveryLocalPr).mockReset();
  vi.mocked(listEveryLocalPr).mockImplementation(async () => {
    const snapshot = [...stores.keys()].flatMap(recordsOf);
    await everyGate;
    return snapshot;
  });
  vi.mocked(reloadLocalPrs).mockReset();
  vi.mocked(reloadLocalPrs).mockImplementation(async () => {
    memory.clear();
  });
  vi.mocked(updateLocalPr).mockReset();
  vi.mocked(updateLocalPr).mockImplementation(async (repo, id, mutate) => {
    const store = sharedStore(repo);
    const cur = store.get(id);
    if (!cur) throw new Error(`no local PR with id ${id}`);
    const next = mutate(cur);
    store.set(id, next);
    return next;
  });
  vi.mocked(gitCleanupOrphanedResolveWorktrees).mockReset();
  vi.mocked(gitCleanupOrphanedResolveWorktrees).mockResolvedValue(undefined);
  vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReset();
  vi.mocked(gitCloseAbandonedLocalPrUpdates).mockResolvedValue(0);
  vi.mocked(gitDiscardLocalPrUpdate).mockReset();
  vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({ status: "discarded" });
  vi.mocked(gitKeptResolves).mockReset();
  vi.mocked(gitUpdateLocalPrHead).mockReset();
  vi.mocked(gitMergeLocalPr).mockReset();
  vi.mocked(readLocalPrFromDisk).mockImplementation(async (repo, id) =>
    sharedStore(repo).get(id),
  );
});

afterEach(() => {
  qc.clear();
  expect(unmockedCommands.splice(0)).toEqual([]);
});

describe("the worktree sweep", () => {
  it("keeps paused merges and the updates of all but closed and merged records, then closes the rest of the journal", async () => {
    setList(REPO, [
      merging("merge"),
      pr("open", { pendingUpdate: update(1) }),
      pr("closed", { status: "closed", pendingUpdate: update(2) }),
      pr("odd", { status: "draft" as never, pendingUpdate: update(3) }),
    ]);
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockResolvedValue(1);
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
    );
    expect(keepLists()).toEqual([
      [MERGE_PATH, update(1).worktreePath, update(3).worktreePath],
    ]);
    expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledWith(REPO, [
      "op-1",
      "op-3",
    ]);
    expect(
      vi.mocked(gitCleanupOrphanedResolveWorktrees).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(gitCloseAbandonedLocalPrUpdates).mock.invocationCallOrder[0],
    );
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: oplogCheckOptions(REPO).queryKey,
      }),
    );
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["repo", REPO, "oplog"],
    });
    // Once per repo open: a later list read sweeps nothing more.
    await relist();
    expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1);
  });

  it("keeps every record's paused merge op id from the journal closer", async () => {
    setList(REPO, [
      merging("merge", "op-merge-open"),
      pr("open", { pendingUpdate: update(1) }),
      { ...merging("merged-away", "op-merge-closed"), status: "closed" },
    ]);
    mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
    );
    expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledWith(REPO, [
      "op-merge-open",
      "op-1",
      "op-merge-closed",
    ]);
  });

  it("keeps the paused merges, and the updates of all but closed and merged records, that are stored under another repository's key", async () => {
    setList(REPO, []);
    setList(OTHER_REPO, [
      merging("merge", "op-merge"),
      pr("open", { pendingUpdate: update(1) }),
      pr("closed", { status: "closed", pendingUpdate: update(2) }),
      pr("odd", { status: "draft" as never, pendingUpdate: update(3) }),
    ]);
    mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
    );
    expect(keepLists()).toEqual([
      [MERGE_PATH, update(1).worktreePath, update(3).worktreePath],
    ]);
    expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledWith(REPO, [
      "op-merge",
      "op-1",
      "op-3",
    ]);
    // The other repository's closed one is that repository's to discard.
    expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
  });

  it("keeps the path and the op id that a broken record names, each by itself, and passes on nothing but text", async () => {
    /** An open pull request whose pending fields hold these values, as a file can. */
    const stored = (id: string, pending: object) =>
      ({ ...pr(id), ...pending }) as LocalPr;
    setList(REPO, [pr("open", { pendingUpdate: update(1) })]);
    setList(OTHER_REPO, [
      stored("numbers", { pendingMerge: { worktreePath: 7, opId: {} } }),
      stored("empty", { pendingUpdate: { worktreePath: "", opId: "" } }),
      stored("text", { pendingMerge: "x", pendingUpdate: null }),
      stored("no start", {
        pendingUpdate: { ...update(2), startedAt: undefined },
      }),
      stored("path", { pendingMerge: { worktreePath: "C:/path" } }),
      stored("op id", { pendingMerge: { opId: "op-alone", worktreePath: 7 } }),
      stored("update's path", {
        pendingUpdate: { worktreePath: "C:/update", opId: 8 },
      }),
      stored("update's op id", { pendingUpdate: { opId: "op-update" } }),
      stored("closed", {
        status: "closed",
        pendingMerge: { worktreePath: "C:/closed" },
        pendingUpdate: { worktreePath: "C:/left", opId: "op-left" },
      }),
    ]);
    mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
    );
    expect(keepLists()).toEqual([
      [
        update(1).worktreePath,
        update(2).worktreePath,
        "C:/path",
        "C:/update",
        "C:/closed",
      ],
    ]);
    expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledWith(REPO, [
      "op-1",
      "op-2",
      "op-alone",
      "op-update",
    ]);
  });

  it("sweeps only from a read it requested, never a list cached before it mounted", async () => {
    // The cached list predates the record of an update now on disk.
    qc.setQueryData(localPrKey(REPO), [pr("open")]);
    setList(REPO, [pr("open", { pendingUpdate: update(1) })]);
    const gate = deferred<void>();
    listGate = gate.promise;
    mount(REPO);
    await waitFor(() => expect(listLocalPrs).toHaveBeenCalledTimes(1));
    expect(gitCleanupOrphanedResolveWorktrees).not.toHaveBeenCalled();
    gate.resolve();
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1),
    );
    expect(keepLists()).toEqual([[update(1).worktreePath]]);
  });

  it("waits out a start under another checkout key, then sweeps from a newer read", async () => {
    setList(REPO, [pr("open")]);
    const start = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(start.promise);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const starter = renderHook(
      () =>
        useStartLocalPrUpdate(SIBLING_CHECKOUT, localPrKey(SIBLING_CHECKOUT)),
      { wrapper },
    );
    let started!: Promise<unknown>;
    act(() => {
      started = starter.result.current.mutateAsync({
        id: "open",
        base: "main",
        head: "head-open",
      });
    });
    mount(REPO);
    await waitFor(() =>
      expect(qc.getQueryState(localPrKey(REPO))?.status).toBe("success"),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(gitCleanupOrphanedResolveWorktrees).not.toHaveBeenCalled();
    const created = update(5, { journalRepo: SIBLING_CHECKOUT });
    await act(async () => {
      start.resolve({
        status: "conflicts",
        conflicts: ["a.txt"],
        headTip: "c".repeat(40),
        worktreePath: created.worktreePath,
        worktreeId: created.worktreeId,
        opId: created.opId,
        journalRepo: SIBLING_CHECKOUT,
      });
      await started;
    });
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1),
    );
    expect(keepLists()[0]).toContain(created.worktreePath);
  });

  it("never sweeps from a read issued before a start's record write", async () => {
    // Cached, so the hook's own refetch is the read in flight when the start begins.
    qc.setQueryData(localPrKey(REPO), [pr("open")]);
    setList(REPO, [pr("open")]);
    const gate = deferred<void>();
    listGate = gate.promise;
    const start = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(start.promise);
    mount(REPO);
    // The hook's own read is in flight with the pre-write snapshot.
    await waitFor(() => expect(listLocalPrs).toHaveBeenCalled());
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const starter = renderHook(
      () =>
        useStartLocalPrUpdate(SIBLING_CHECKOUT, localPrKey(SIBLING_CHECKOUT)),
      { wrapper },
    );
    let started!: Promise<unknown>;
    act(() => {
      started = starter.result.current.mutateAsync({
        id: "open",
        base: "main",
        head: "head-open",
      });
    });
    const created = update(6, { journalRepo: SIBLING_CHECKOUT });
    start.resolve({
      status: "conflicts",
      conflicts: ["a.txt"],
      headTip: "c".repeat(40),
      worktreePath: created.worktreePath,
      worktreeId: created.worktreeId,
      opId: created.opId,
      journalRepo: SIBLING_CHECKOUT,
    });
    // The start waits out the sweep whose read is in flight.
    listGate = null;
    await act(async () => {
      gate.resolve();
      await started;
    });
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalled(),
    );
    for (const keep of keepLists())
      expect(keep).toContain(created.worktreePath);
  });

  it("asks again when its read is cancelled back to the data it had", async () => {
    // The cached list predates the record of an update now on disk.
    qc.setQueryData(localPrKey(REPO), [pr("open")]);
    setList(REPO, [pr("open", { pendingUpdate: update(1) })]);
    const gate = deferred<void>();
    listGate = gate.promise;
    mount(REPO);
    await waitFor(() => expect(listLocalPrs).toHaveBeenCalledTimes(1));
    // A Refresh's cancel reverts the hook's read, which then resolves with the
    // cached pre-request list.
    await act(async () => {
      await qc.cancelQueries({ queryKey: localPrKey(REPO) });
    });
    await waitFor(() => expect(listLocalPrs).toHaveBeenCalledTimes(2));
    expect(gitCleanupOrphanedResolveWorktrees).not.toHaveBeenCalled();
    gate.resolve();
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1),
    );
    expect(keepLists()).toEqual([[update(1).worktreePath]]);
  });

  it("ignores observer events of a start that has already settled", async () => {
    setList(REPO, [pr("open")]);
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue({
      status: "updated",
      conflicts: [],
      headTip: "c".repeat(40),
      worktreePath: null,
      worktreeId: null,
      opId: "op-9",
      journalRepo: REPO,
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const starter = renderHook(
      () =>
        useStartLocalPrUpdate(SIBLING_CHECKOUT, localPrKey(SIBLING_CHECKOUT)),
      { wrapper },
    );
    await act(async () => {
      await starter.result.current.mutateAsync({
        id: "open",
        base: "main",
        head: "head-open",
      });
    });
    qc.setQueryData(localPrKey(REPO), [pr("open")]);
    vi.mocked(listLocalPrs).mockClear();
    const gate = deferred<void>();
    listGate = gate.promise;
    mount(REPO);
    await waitFor(() => expect(listLocalPrs).toHaveBeenCalledTimes(1));
    // The settled start's observer leaves: its read in flight stays the one.
    starter.unmount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(listLocalPrs).toHaveBeenCalledTimes(1);
    gate.resolve();
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1),
    );
  });

  it("skips the sweep for this open when its own list read fails", async () => {
    qc.setQueryData(localPrKey(REPO), [
      pr("open", { pendingUpdate: update(1) }),
    ]);
    vi.mocked(listLocalPrs).mockRejectedValueOnce(
      new Error("store unreadable"),
    );
    setList(REPO, [pr("open", { pendingUpdate: update(1) })]);
    mount(REPO);
    await waitFor(() => expect(listLocalPrs).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    // A later good read of the same open does not bring the sweep back.
    await relist();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(listLocalPrs).toHaveBeenCalledTimes(2);
    expect(gitCleanupOrphanedResolveWorktrees).not.toHaveBeenCalled();
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
  });

  it("skips the sweep for this open when the read of every repository's records fails", async () => {
    setList(REPO, [pr("open", { pendingUpdate: update(1) })]);
    vi.mocked(listEveryLocalPr).mockRejectedValueOnce(
      new Error("store unreadable"),
    );
    mount(REPO);
    await waitFor(() => expect(listEveryLocalPr).toHaveBeenCalledTimes(1));
    await relist();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(listEveryLocalPr).toHaveBeenCalledTimes(1);
    expect(gitCleanupOrphanedResolveWorktrees).not.toHaveBeenCalled();
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
  });

  it("reads the keep-list from disk, not the store's in-memory copy", async () => {
    // Another instance recorded the update; this one's store still holds the older copy.
    setList(REPO, [pr("open", { pendingUpdate: update(1) })]);
    memory.set(REPO, [pr("open")]);
    mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
    );
    expect(reloadLocalPrs).toHaveBeenCalled();
    expect(keepLists()).toEqual([[update(1).worktreePath]]);
    expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledWith(REPO, [
      "op-1",
    ]);
  });

  it("skips the sweep for this open when the store reload fails", async () => {
    setList(REPO, [pr("open", { pendingUpdate: update(1) })]);
    vi.mocked(reloadLocalPrs).mockRejectedValueOnce(
      new Error("store unreadable"),
    );
    mount(REPO);
    await waitFor(() => expect(reloadLocalPrs).toHaveBeenCalledTimes(1));
    await relist();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(reloadLocalPrs).toHaveBeenCalledTimes(1);
    expect(gitCleanupOrphanedResolveWorktrees).not.toHaveBeenCalled();
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
  });

  /** Mounts a start of PR "open" in REPO; `answer` settles its command. */
  function startOpen() {
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const starter = renderHook(
      () => useStartLocalPrUpdate(REPO, localPrKey(REPO)),
      { wrapper },
    );
    let started!: Promise<unknown>;
    act(() => {
      started = starter.result.current.mutateAsync({
        id: "open",
        base: "main",
        head: "head-open",
      });
    });
    const created = update(7);
    const answer = () =>
      act(async () => {
        command.resolve({
          status: "conflicts",
          conflicts: ["a.txt"],
          headTip: "c".repeat(40),
          worktreePath: created.worktreePath,
          worktreeId: created.worktreeId,
          opId: created.opId,
          journalRepo: REPO,
        });
        await started;
      });
    return { created, answer };
  }

  it("runs a start dispatched mid-sweep after the pass, which never closes with the old keep-list", async () => {
    setList(REPO, [pr("open")]);
    const cleanup = deferred<void>();
    vi.mocked(gitCleanupOrphanedResolveWorktrees).mockReturnValueOnce(
      cleanup.promise,
    );
    mount(REPO);
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1),
    );
    const { created, answer } = startOpen();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
    await act(async () => cleanup.resolve());
    await waitFor(() => expect(gitUpdateLocalPrHead).toHaveBeenCalledTimes(1));
    // The pass abandoned before its closer: its keep-list predates the start.
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
    await answer();
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
    );
    expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledWith(REPO, [
      created.opId,
    ]);
    expect(keepLists().at(-1)).toEqual([created.worktreePath]);
  });

  it("runs an into-base merge dispatched mid-sweep after the pass, and sweeps again only once it settles", async () => {
    setList(REPO, [pr("open", { approved: true, approvedCommit: HEAD_TIP })]);
    const cleanup = deferred<void>();
    vi.mocked(gitCleanupOrphanedResolveWorktrees).mockReturnValueOnce(
      cleanup.promise,
    );
    mount(REPO);
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1),
    );
    const command = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(command.promise);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const merger = renderHook(() => useMergeLocalPr(REPO, localPrKey(REPO)), {
      wrapper,
    });
    let started!: Promise<unknown>;
    /** The record as the mutation settles, before any later write could land. */
    let recordAtSettle: LocalPr | undefined;
    act(() => {
      started = merger.result.current
        .mutateAsync({
          id: "open",
          base: "main",
          head: "head-open",
          message: "m",
          strategy: "merge",
          approvedCommit: HEAD_TIP,
          alreadyMergedOnly: false,
        })
        .then((result) => {
          recordAtSettle = storeOf(REPO).get("open");
          return result;
        });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
    await act(async () => cleanup.resolve());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    // The pass abandoned before its closer: its keep-list predates the merge.
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1);
    await act(async () => {
      command.resolve({
        status: "conflicts",
        conflicts: ["a.txt"],
        baseTip: "b".repeat(40),
        worktreePath: MERGE_PATH,
        worktreeId: "aaaaaaaaaaaa",
        opId: "op-m",
        journalRepo: REPO,
      });
      await started;
    });
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
    );
    expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(gitCleanupOrphanedResolveWorktrees).mock.invocationCallOrder[1],
    ).toBeGreaterThan(vi.mocked(gitMergeLocalPr).mock.invocationCallOrder[0]);
    // The merge recorded its worktree before it settled, so the pass that ran
    // once it settled keeps it.
    expect(recordAtSettle?.pendingMerge?.worktreePath).toBe(MERGE_PATH);
    expect(keepLists().at(-1)).toContain(MERGE_PATH);
  });

  it.each([
    ["its list", listLocalPrs],
    ["every repository's records", listEveryLocalPr],
  ])(
    "never cleans up with a keep-list read before a start that began during the read of %s",
    async (_of, read) => {
      qc.setQueryData(localPrKey(REPO), [pr("open")]);
      setList(REPO, [pr("open")]);
      const gate = deferred<void>();
      if (read === listLocalPrs) listGate = gate.promise;
      else everyGate = gate.promise;
      mount(REPO);
      await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      const { created, answer } = startOpen();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
      listGate = null;
      everyGate = null;
      await act(async () => gate.resolve());
      await waitFor(() =>
        expect(gitUpdateLocalPrHead).toHaveBeenCalledTimes(1),
      );
      await answer();
      await waitFor(() =>
        expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
      );
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1);
      for (const keep of keepLists())
        expect(keep).toContain(created.worktreePath);
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledWith(REPO, [
        created.opId,
      ]);
    },
  );

  it("does nothing while no repository is open", async () => {
    mount("");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(gitCleanupOrphanedResolveWorktrees).not.toHaveBeenCalled();
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
    expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
    expect(updateLocalPr).not.toHaveBeenCalled();
  });
});

describe("the end of the sweep, for the list of kept checkouts", () => {
  const ended = () => useResolvePass.getState().endedFor;
  const ROW = {
    worktreePath: MERGE_PATH,
    worktreeId: "aaaaaaaaaaaa",
  } as KeptResolve;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  /** The hook beside the list that waits for it. */
  const mountBoth = () =>
    renderHook(
      ({ repo }: { repo: string }) => {
        useCleanupResolveWorktrees(repo);
        return useKeptResolves(repo);
      },
      { initialProps: { repo: REPO }, wrapper },
    );

  const unstick: (() => void)[] = [];
  /** Stays under way until the test is over, and then fails: a pass that never settles would
   *  hold its repository's list back in the tests that follow. */
  const stuck = () =>
    new Promise<void>((_, reject) => {
      unstick.push(() => reject(new Error("the test is over")));
    });
  afterEach(async () => {
    for (const end of unstick.splice(0)) end();
    await settle();
  });

  /** Starts an update of "open"; the answer settles its command. */
  function startUpdate() {
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    const starter = renderHook(
      () => useStartLocalPrUpdate(REPO, localPrKey(REPO)),
      { wrapper },
    );
    let started!: Promise<unknown>;
    act(() => {
      started = starter.result.current.mutateAsync({
        id: "open",
        base: "main",
        head: "head-open",
      });
    });
    return () =>
      act(async () => {
        command.resolve({
          status: "updated",
          conflicts: [],
          headTip: "c".repeat(40),
          worktreePath: null,
          worktreeId: null,
          opId: "op-9",
          journalRepo: REPO,
        });
        await started;
      });
  }

  /** A hook for REPO that is gone, with its pass still in the closer; the answer ends that. */
  async function goneMidPass() {
    const closer = deferred<number>();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReturnValueOnce(
      closer.promise,
    );
    const view = mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(1),
    );
    view.unmount();
    return () => act(async () => closer.resolve(0));
  }
  const closerCalls = (n: number) =>
    waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledTimes(n),
    );

  beforeEach(() => {
    useResolvePass.setState({ endedFor: null });
    setList(REPO, [pr("open")]);
    vi.mocked(gitKeptResolves).mockResolvedValue([ROW]);
  });

  it("comes after the closer, and the list is read only then", async () => {
    const closer = deferred<number>();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReturnValue(closer.promise);
    const view = mountBoth();
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalled(),
    );
    await settle();
    expect(ended()).toBeNull();
    expect(gitKeptResolves).not.toHaveBeenCalled();
    closer.resolve(0);
    await waitFor(() => expect(view.result.current.isShown).toBe(true));
    expect(ended()).toBe(REPO);
    view.unmount();
    expect(ended()).toBeNull();
  });

  it.each([
    ["the reload", () => vi.mocked(reloadLocalPrs)],
    ["its list read", () => vi.mocked(listLocalPrs)],
    ["the read of every record", () => vi.mocked(listEveryLocalPr)],
  ] as const)("comes too when %s fails", async (_what, read) => {
    // Cached, so that the read that fails is the hook's own.
    qc.setQueryData(localPrKey(REPO), [pr("open")]);
    read().mockRejectedValueOnce(new Error("store unreadable"));
    mount(REPO);
    await waitFor(() => expect(ended()).toBe(REPO));
    expect(gitCleanupOrphanedResolveWorktrees).not.toHaveBeenCalled();
  });

  it("doesn't come from a pass that gives way to a start, but from the one after it", async () => {
    const cleanup = deferred<void>();
    vi.mocked(gitCleanupOrphanedResolveWorktrees).mockReturnValueOnce(
      cleanup.promise,
    );
    mount(REPO);
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1),
    );
    const answer = startUpdate();
    await act(async () => cleanup.resolve());
    await waitFor(() => expect(gitUpdateLocalPrHead).toHaveBeenCalled());
    await settle();
    expect(ended()).toBeNull();
    await answer();
    await waitFor(() => expect(ended()).toBe(REPO));
  });

  it("doesn't come from a gone hook's pass that outlasts one that gave way to a start", async () => {
    const endFirst = await goneMidPass();
    const cleanup = deferred<void>();
    vi.mocked(gitCleanupOrphanedResolveWorktrees).mockReturnValueOnce(
      cleanup.promise,
    );
    mount(REPO);
    await waitFor(() => expect(keepLists()).toHaveLength(2));
    const answer = startUpdate();
    await act(async () => cleanup.resolve());
    await settle();
    await endFirst();
    await waitFor(() => expect(gitUpdateLocalPrHead).toHaveBeenCalled());
    await settle();
    expect(ended()).toBeNull();
    await answer();
    await waitFor(() => expect(ended()).toBe(REPO));
    expect(keepLists()).toHaveLength(3);
  });

  it("waits for a gone hook's pass that settles last, and comes then", async () => {
    const endFirst = await goneMidPass();
    const view = mountBoth();
    await closerCalls(2);
    await settle();
    expect(ended()).toBeNull();
    expect(gitKeptResolves).not.toHaveBeenCalled();
    await endFirst();
    expect(ended()).toBe(REPO);
    await waitFor(() => expect(view.result.current.isShown).toBe(true));
  });

  it("comes from the hook's own pass when a gone hook's settled first", async () => {
    const endFirst = await goneMidPass();
    const own = deferred<number>();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReturnValueOnce(own.promise);
    mount(REPO);
    await closerCalls(2);
    await endFirst();
    await settle();
    expect(ended()).toBeNull();
    await act(async () => own.resolve(0));
    expect(ended()).toBe(REPO);
  });

  it("never comes once every hook is gone in the middle of a pass", async () => {
    const heard: (string | null)[] = [];
    onTestFinished(useResolvePass.subscribe((s) => heard.push(s.endedFor)));
    const endFirst = await goneMidPass();
    const view = mount(REPO);
    await closerCalls(2);
    await settle();
    view.unmount();
    await endFirst();
    await settle();
    expect(heard.filter((repo) => repo !== null)).toEqual([]);
  });

  it("waits for a gone hook's pass on the way back from another repository", async () => {
    const endFirst = await goneMidPass();
    const view = mount(OTHER_REPO);
    await waitFor(() => expect(ended()).toBe(OTHER_REPO));
    view.rerender({ repo: REPO });
    await closerCalls(3);
    await settle();
    expect(ended()).toBeNull();
    await endFirst();
    expect(ended()).toBe(REPO);
  });

  it("doesn't come from a pass whose repository was left", async () => {
    const closer = deferred<number>();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReturnValueOnce(
      closer.promise,
    );
    const view = mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalled(),
    );
    vi.mocked(reloadLocalPrs).mockReturnValue(stuck());
    view.rerender({ repo: OTHER_REPO });
    await act(async () => closer.resolve(0));
    await settle();
    expect(ended()).toBeNull();
  });

  it("doesn't come from a left repository's pass for one whose list isn't read yet", async () => {
    const closer = deferred<number>();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReturnValueOnce(
      closer.promise,
    );
    const view = mount(REPO);
    await closerCalls(1);
    const list = deferred<LocalPr[]>();
    vi.mocked(listLocalPrs).mockReturnValueOnce(list.promise);
    view.rerender({ repo: OTHER_REPO });
    await act(async () => closer.resolve(0));
    await settle();
    expect(ended()).toBeNull();
    await act(async () => list.resolve([]));
    await waitFor(() => expect(ended()).toBe(OTHER_REPO));
  });

  it("doesn't come from a first visit's pass when the second's gives way to a start", async () => {
    const closer = deferred<number>();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReturnValueOnce(
      closer.promise,
    );
    const view = mount(REPO);
    await closerCalls(1);
    view.rerender({ repo: OTHER_REPO });
    await waitFor(() => expect(ended()).toBe(OTHER_REPO));
    const cleanup = deferred<void>();
    vi.mocked(gitCleanupOrphanedResolveWorktrees).mockReturnValueOnce(
      cleanup.promise,
    );
    view.rerender({ repo: REPO });
    await waitFor(() => expect(keepLists()).toHaveLength(3));
    await act(async () => closer.resolve(0));
    await settle();
    const answer = startUpdate();
    await act(async () => cleanup.resolve());
    await waitFor(() => expect(gitUpdateLocalPrHead).toHaveBeenCalled());
    await settle();
    expect(ended()).toBeNull();
    await answer();
    await waitFor(() => expect(ended()).toBe(REPO));
  });

  it("doesn't come from a first visit's pass that gives way to a start after the way back", async () => {
    const cleanup = deferred<void>();
    vi.mocked(gitCleanupOrphanedResolveWorktrees).mockReturnValueOnce(
      cleanup.promise,
    );
    const view = mount(REPO);
    await waitFor(() => expect(keepLists()).toHaveLength(1));
    vi.mocked(listLocalPrs).mockReturnValueOnce(new Promise(() => undefined));
    view.rerender({ repo: OTHER_REPO });
    await settle();
    view.rerender({ repo: REPO });
    const answer = startUpdate();
    await act(async () => cleanup.resolve());
    await waitFor(() => expect(gitUpdateLocalPrHead).toHaveBeenCalled());
    await settle();
    expect(ended()).toBeNull();
    await answer();
    await waitFor(() => expect(ended()).toBe(REPO));
  });

  it("doesn't come from a pass once no repository is open", async () => {
    const closer = deferred<number>();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReturnValueOnce(
      closer.promise,
    );
    const view = mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalled(),
    );
    view.rerender({ repo: "" });
    await act(async () => closer.resolve(0));
    await settle();
    expect(ended()).toBeNull();
  });

  it("doesn't come from a pass whose hook is gone, over another repository's", async () => {
    const endFirst = await goneMidPass();
    mount(OTHER_REPO);
    await waitFor(() => expect(ended()).toBe(OTHER_REPO));
    await endFirst();
    await settle();
    expect(ended()).toBe(OTHER_REPO);
  });

  it("comes from the one pass of a hook that StrictMode mounts twice", async () => {
    const mounted = vi.spyOn(qc, "removeQueries");
    const Host = () => {
      useCleanupResolveWorktrees(REPO);
      return null;
    };
    // StrictMode has to be the root: below another component it mounts effects once.
    render(<StrictMode>{wrapper({ children: <Host /> })}</StrictMode>);
    expect(mounted).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(ended()).toBe(REPO));
    expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1);
  });

  it("waits for the first visit's pass on the way back, and for the one after it", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    vi.mocked(gitCleanupOrphanedResolveWorktrees)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const view = mount(REPO);
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1),
    );
    vi.mocked(reloadLocalPrs).mockReturnValueOnce(stuck());
    view.rerender({ repo: OTHER_REPO });
    await settle();
    view.rerender({ repo: REPO });
    await settle();
    expect(ended()).toBeNull();
    await act(async () => first.resolve());
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(2),
    );
    await settle();
    expect(ended()).toBeNull();
    await act(async () => second.resolve());
    await waitFor(() => expect(ended()).toBe(REPO));
  });

  it("comes from the first visit's pass when that one had nothing left to ask", async () => {
    const closer = deferred<number>();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockReturnValueOnce(
      closer.promise,
    );
    const view = mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalled(),
    );
    vi.mocked(reloadLocalPrs).mockReturnValueOnce(stuck());
    view.rerender({ repo: OTHER_REPO });
    await settle();
    view.rerender({ repo: REPO });
    await settle();
    expect(ended()).toBeNull();
    await act(async () => closer.resolve(0));
    await waitFor(() => expect(ended()).toBe(REPO));
    expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1);
  });

  it.each(["first", "second"])(
    "comes once both visits' passes are over, whichever is the %s to end",
    async (order) => {
      const first = deferred<void>();
      const second = deferred<void>();
      const view = mount(REPO);
      vi.mocked(gitCleanupOrphanedResolveWorktrees).mockImplementation(
        (repo) => {
          if (repo !== REPO) return Promise.resolve();
          return keepLists().length === 1 ? first.promise : second.promise;
        },
      );
      await waitFor(() => expect(keepLists()).toHaveLength(1));
      // The other repository's pass takes the place of this one's, so a second pass runs here
      // beside the first.
      view.rerender({ repo: OTHER_REPO });
      await waitFor(() => expect(ended()).toBe(OTHER_REPO));
      view.rerender({ repo: REPO });
      await waitFor(() => expect(keepLists()).toHaveLength(3));
      const [one, other] =
        order === "first" ? [first, second] : [second, first];
      await act(async () => one.resolve());
      await settle();
      expect(ended()).toBeNull();
      await act(async () => other.resolve());
      await waitFor(() => expect(ended()).toBe(REPO));
      expect(keepLists()).toHaveLength(3);
    },
  );

  it("comes at once on the way back from a repository that was left before its own pass swept", async () => {
    const view = mountBoth();
    await waitFor(() => expect(view.result.current.isShown).toBe(true));
    vi.mocked(reloadLocalPrs).mockReturnValueOnce(stuck());
    view.rerender({ repo: OTHER_REPO });
    await settle();
    expect(ended()).toBeNull();
    view.rerender({ repo: REPO });
    await waitFor(() => expect(view.result.current.isShown).toBe(true));
    expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(1);
  });

  it("never brings back what an earlier visit read", async () => {
    const view = mountBoth();
    await waitFor(() => expect(view.result.current.isShown).toBe(true));
    view.rerender({ repo: OTHER_REPO });
    await waitFor(() => expect(ended()).toBe(OTHER_REPO));
    await settle();
    expect(qc.getQueryData(keptResolvesKey(REPO))).toEqual([ROW]);
    const second = deferred<KeptResolve[]>();
    vi.mocked(gitKeptResolves).mockReset();
    vi.mocked(gitKeptResolves).mockReturnValue(second.promise);
    view.rerender({ repo: REPO });
    await waitFor(() => expect(gitKeptResolves).toHaveBeenCalled());
    expect(ended()).toBe(REPO);
    expect(view.result.current.isShown).toBe(false);
    expect(view.result.current.data).toBeUndefined();
    await act(async () => second.resolve([]));
  });
});

describe("abandoned updates", () => {
  it("discards a closed PR's update once across rerenders", async () => {
    setList(REPO, [
      pr("closed", { status: "closed", pendingUpdate: update(2) }),
    ]);
    // The record write fails, so the field survives every later read.
    vi.mocked(updateLocalPr).mockRejectedValue(new Error("store unwritable"));
    const view = mount(REPO);
    await waitFor(() =>
      expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1),
    );
    const u = update(2);
    // The record's own head, which a branch rename rewrites; the field keeps the old.
    expect(gitDiscardLocalPrUpdate).toHaveBeenCalledWith(
      REPO,
      "head-closed",
      u.worktreePath,
      u.worktreeId,
      u.opId,
      u.journalRepo,
    );
    expect(updateLocalPr).toHaveBeenCalledWith(
      REPO,
      "closed",
      expect.any(Function),
    );
    view.rerender({ repo: REPO });
    await relist();
    view.rerender({ repo: REPO });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1);
  });

  it("hands a closed PR's update over once while another PR joins the list", async () => {
    vi.mocked(gitDiscardLocalPrUpdate).mockReturnValue(
      deferred<never>().promise,
    );
    const closed = pr("closed", {
      status: "closed",
      pendingUpdate: update(2),
    });
    setList(REPO, [closed]);
    mount(REPO);
    await waitFor(() =>
      expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1),
    );
    setList(REPO, [closed, pr("other", { pendingUpdate: update(3) })]);
    await relist();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1);
  });

  it("discards an open update whose PR was deleted here, with no record to clear", async () => {
    setList(REPO, [pr("gone", { pendingUpdate: update(3) })]);
    mount(REPO);
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalled(),
    );
    await deleteHere("gone");
    setList(REPO, []);
    await relist();
    await waitFor(() =>
      expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1),
    );
    expect(vi.mocked(gitDiscardLocalPrUpdate).mock.calls[0][3]).toBe(
      update(3).worktreeId,
    );
    // No record is left to name a head, so the stored one is sent.
    expect(vi.mocked(gitDiscardLocalPrUpdate).mock.calls[0][1]).toBe(
      update(3).head,
    );
    expect(updateLocalPr).not.toHaveBeenCalled();
  });

  it.each(["deleted", "closed"])(
    "discards again when a new PR that carried a failed discard on is %s in turn",
    async (how) => {
      vi.mocked(gitDiscardLocalPrUpdate).mockRejectedValueOnce(
        new Error("in use"),
      );
      setList(REPO, [pr("first", { pendingUpdate: update(3) })]);
      mount(REPO);
      await waitFor(() =>
        expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalled(),
      );
      await deleteHere("first");
      setList(REPO, []);
      await relist();
      await waitFor(() =>
        expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1),
      );
      const second = pr("second", { pendingUpdate: update(3) });
      setList(REPO, [second]);
      await relist();
      // react-query tells the hook in a task of its own.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      if (how === "deleted") await deleteHere("second");
      setList(REPO, how === "deleted" ? [] : [{ ...second, status: "closed" }]);
      await relist();
      await waitFor(() =>
        expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(2),
      );
    },
  );

  /** The hook past its sweep, over two open PRs with an update each, both deleted here, and
   *  the list as it is without them. */
  async function twoOpen() {
    const both = [3, 4].map((n) =>
      pr(`gone-${n}`, { pendingUpdate: update(n) }),
    );
    setList(REPO, both);
    mount(REPO);
    await waitFor(() =>
      expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalled(),
    );
    vi.mocked(listEveryLocalPr).mockClear();
    await deleteHere(...both.map(({ id }) => id));
    const list = async (prs: LocalPr[]) => {
      setList(REPO, prs);
      await relist();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    };
    return { both, list };
  }
  const discarded = () =>
    vi.mocked(gitDiscardLocalPrUpdate).mock.calls.map((call) => call[3]);

  it("reads every record once for all the updates whose PRs were deleted together", async () => {
    const { list } = await twoOpen();
    await list([]);
    expect(discarded()).toEqual([update(3).worktreeId, update(4).worktreeId]);
    expect(listEveryLocalPr).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "each once they are back and deleted again",
      true,
      [update(3).worktreeId, update(4).worktreeId],
    ],
    ["none once they are back and gone without a delete", false, []],
  ])(
    "discards none of them when that read fails, and %s",
    async (_then, isDeletedAgain, expected) => {
      const { both, list } = await twoOpen();
      vi.mocked(listEveryLocalPr).mockRejectedValueOnce(
        new Error("store unreadable"),
      );
      await list([]);
      expect(discarded()).toEqual([]);
      expect(listEveryLocalPr).toHaveBeenCalledTimes(1);
      await list(both);
      if (isDeletedAgain) await deleteHere(...both.map(({ id }) => id));
      await list([]);
      expect(discarded()).toEqual(expected);
    },
  );

  it.each([
    ["is missing", undefined],
    ["no version writes", "draft"],
  ])(
    "leaves the update of a record alone whose status %s",
    async (_what, word) => {
      const status = word as LocalPr["status"];
      setList(REPO, [
        pr("odd", { status, pendingUpdate: update(8) }),
        pr("odd-broken", {
          status,
          pendingUpdate: { ...update(9), worktreeId: "" },
        }),
      ]);
      mount(REPO);
      await waitFor(() =>
        expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalled(),
      );
      await relist();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
      expect(updateLocalPr).not.toHaveBeenCalled();
    },
  );

  it("discards a merged PR's update", async () => {
    setList(REPO, [
      pr("merged", { status: "merged", pendingUpdate: update(6) }),
    ]);
    mount(REPO);
    await waitFor(() => expect(discarded()).toEqual([update(6).worktreeId]));
  });

  it.each([
    ["an open one", REPO, { status: "open" }, update(6)],
    [
      "an open one of another repository, by its journal entry",
      OTHER_REPO,
      { status: "open" },
      update(6, { worktreePath: "C:/elsewhere" }),
    ],
    [
      "one of no known status, by its folder",
      OTHER_REPO,
      { status: "draft" },
      update(6, { opId: "op-other" }),
    ],
    [
      "an open one, by its folder with the other kind of slash",
      OTHER_REPO,
      { status: "open" },
      update(6, {
        opId: "op-other",
        worktreePath: update(6).worktreePath.replaceAll("/", "\\"),
      }),
    ],
    [
      "an open one's paused merge, by its folder",
      OTHER_REPO,
      { status: "open", pendingMerge: mergingAt(update(6).worktreePath) },
      undefined,
    ],
    [
      "an open one's paused merge, by its journal entry",
      OTHER_REPO,
      {
        status: "open",
        pendingMerge: merging("paused", "op-6").pendingMerge,
      },
      undefined,
    ],
    [
      "an ended one's paused merge, by its folder",
      OTHER_REPO,
      { status: "closed", pendingMerge: mergingAt(update(6).worktreePath) },
      undefined,
    ],
  ])(
    "leaves a closed PR's update alone while another record names it: %s",
    async (_what, repo, over, pendingUpdate) => {
      const closed = pr("closed", {
        status: "closed",
        pendingUpdate: update(6),
      });
      const other = pr("other", { ...over, pendingUpdate } as Partial<LocalPr>);
      setList(REPO, [closed]);
      setList(repo, repo === REPO ? [closed, other] : [other]);
      mount(REPO);
      await waitFor(() =>
        expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalled(),
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(discarded()).toEqual([]);
      // Nothing but the updates of ended records name it by then.
      setList(repo, [
        ...(repo === REPO ? [closed] : []),
        { ...other, status: "merged", pendingMerge: undefined },
      ]);
      // A list of the same content is no new one for the hook.
      storeOf(REPO).set("new", pr("new"));
      await relist();
      await waitFor(() => expect(discarded()).toEqual([update(6).worktreeId]));
    },
  );

  it("discards a closed PR's update only once every record could be read", async () => {
    setList(REPO, [
      pr("closed", { status: "closed", pendingUpdate: update(6) }),
    ]);
    vi.mocked(listEveryLocalPr).mockRejectedValue(
      new Error("store unreadable"),
    );
    mount(REPO);
    await waitFor(() => expect(listEveryLocalPr).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(discarded()).toEqual([]);
    vi.mocked(listEveryLocalPr).mockResolvedValue([]);
    // A list of the same content is no new one for the hook.
    storeOf(REPO).set("new", pr("new"));
    await relist();
    await waitFor(() => expect(discarded()).toEqual([update(6).worktreeId]));
  });

  it("leaves an open PR whose field cleared alone", async () => {
    setList(REPO, [pr("done", { pendingUpdate: update(4) })]);
    mount(REPO);
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalled(),
    );
    setList(REPO, [pr("done")]);
    await relist();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
  });

  it("discards nothing when the repository switches to one without the PR", async () => {
    setList(REPO, [pr("here", { pendingUpdate: update(5) })]);
    setList(OTHER_REPO, [pr("there")]);
    const view = mount(REPO);
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalled(),
    );
    // Deleted, so that the repository alone is what keeps it.
    await deleteHere("here");
    setList(REPO, []);
    view.rerender({ repo: OTHER_REPO });
    await waitFor(() =>
      expect(gitCleanupOrphanedResolveWorktrees).toHaveBeenCalledTimes(2),
    );
    expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
  });

  it("drops a closed PR's malformed field once, then re-reads the list", async () => {
    setList(REPO, [
      pr("bad", {
        status: "closed",
        pendingUpdate: { ...update(7), worktreeId: "" },
      }),
    ]);
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    vi.mocked(updateLocalPr).mockRejectedValue(new Error("store unwritable"));
    mount(REPO);
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: localPrKey(REPO) }),
    );
    await relist();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(updateLocalPr).toHaveBeenCalledTimes(1);
    expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
  });
});

describe("staleUpdateDiscards against alternatives", () => {
  const discardIds = (d: { discards: LocalPrUpdateDiscardVars[] }) =>
    d.discards.map((v) => [v.id, v.worktreeId]);

  /** Ignores which repository `seen` came from. */
  function ignoresRepo(
    seen: Parameters<typeof staleUpdateDiscards>[0],
    repoPath: string,
    prs: LocalPr[],
  ) {
    return staleUpdateDiscards(
      seen === null ? null : { ...seen, repo: repoPath },
      repoPath,
      prs,
    );
  }

  /** Treats an open PR whose field cleared as abandoned. */
  function clearedIsAbandoned(
    seen: Parameters<typeof staleUpdateDiscards>[0],
    repoPath: string,
    prs: LocalPr[],
  ) {
    const real = staleUpdateDiscards(seen, repoPath, prs);
    const extra =
      seen?.repo === repoPath
        ? prs.flatMap((p) => {
            const was = seen.updates.get(p.id);
            return was && p.status === "open" && !openPendingUpdate(p)
              ? [{ ...real.discards[0], id: p.id, worktreeId: was.worktreeId }]
              : [];
          })
        : [];
    return { ...real, discards: [...real.discards, ...extra] };
  }

  it("a repository switch: the alternative that ignores seen.repo disagrees", () => {
    const first = staleUpdateDiscards(null, REPO, [
      pr("here", { pendingUpdate: update(1) }),
    ]);
    const after = [pr("there")];
    expect(
      discardIds(staleUpdateDiscards(first.seen, OTHER_REPO, after)),
    ).toEqual([]);
    expect(discardIds(ignoresRepo(first.seen, OTHER_REPO, after))).toEqual([
      [null, update(1).worktreeId],
    ]);
  });

  it("finished by its own flow: the alternative that calls it abandoned disagrees", () => {
    const first = staleUpdateDiscards(null, REPO, [
      pr("done", { pendingUpdate: update(1) }),
    ]);
    const after = [pr("done")];
    expect(discardIds(staleUpdateDiscards(first.seen, REPO, after))).toEqual(
      [],
    );
    expect(discardIds(clearedIsAbandoned(first.seen, REPO, after))).toEqual([
      ["done", update(1).worktreeId],
    ]);
  });
});
