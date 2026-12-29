import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  gitAbortLocalPrMerge,
  gitDiscardLocalPrUpdate,
  gitFinishLocalPrMerge,
  gitFinishLocalPrUpdate,
  gitMergeLocalPr,
  gitOpState,
  gitUpdateLocalPrHead,
  type LocalPrMergeOutcome,
  type LocalPrUpdateOutcome,
} from "@/lib/git/api";
import {
  cleanedUserWorktreesOptions,
  conflictPreviewKey,
  LOCAL_PR_WRITES_KEY,
  type LocalPrUpdateDiscardVars,
  type LocalPrUpdateFinishVars,
  resolveSweeps,
  UPDATE_MERGE_PAUSED_MESSAGE,
  useDiscardLocalPrUpdate,
  useFinishLocalPrMerge,
  useFinishLocalPrUpdate,
  useMergeLocalPr,
  useStartLocalPrUpdate,
} from "@/lib/git/queries";
import type { RepoOpState } from "@/lib/git/types";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import {
  type LocalPr,
  openPendingUpdate,
  type PendingUpdate,
  readLocalPrFromDisk,
  updateLocalPr,
} from "@/lib/pulls/local";
import { localPrKey } from "@/lib/pulls/queries";
import {
  removeWorktreeForCleanup,
  useWorktreeRemovalStore,
} from "@/lib/stores/worktree-removal";
import { unmockedCommands } from "./setup";

// The api modules are the seam; everything else in them stays real.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitAbortLocalPrMerge: vi.fn(),
  gitDiscardLocalPrUpdate: vi.fn(),
  gitFinishLocalPrMerge: vi.fn(),
  gitFinishLocalPrUpdate: vi.fn(),
  gitMergeLocalPr: vi.fn(),
  gitOpState: vi.fn(),
  gitUpdateLocalPrHead: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  readLocalPrFromDisk: vi.fn(),
  updateLocalPr: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));

const REPO = "C:/repos/demo";
const RECORD_KEY = localPrKey(REPO);
const WT_ID = "0123456789ab";
const WT_PATH = `C:/data/worktrees/id/gd-resolve-${WT_ID}`;
/** Another checkout of the repository, where a paused merge's journal entry is filed. */
const JOURNAL_REPO = "C:/repos/demo-main";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const APPROVED_COMMIT = "d".repeat(40);

/** Stored approvals, and what a write that moved the head reports about each. */
const APPROVALS = [
  {
    approval: "an approval that names its commit",
    stored: { approved: true, approvedCommit: APPROVED_COMMIT },
    cleared: true,
  },
  {
    approval: "an approval that names no commit",
    stored: { approved: true },
    cleared: true,
  },
  { approval: "no approval", stored: { approved: false }, cleared: false },
  {
    approval: "no approval but a commit left behind",
    stored: { approved: false, approvedCommit: APPROVED_COMMIT },
    cleared: false,
  },
];

/** The record as the store writes it: JSON drops an undefined field. */
const stored = (record: LocalPr | undefined) =>
  JSON.parse(JSON.stringify(record)) as LocalPr;

const pr = (over: Partial<LocalPr> = {}): LocalPr => ({
  id: "pr-1",
  title: "Feature",
  body: "",
  base: "main",
  head: "feat",
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: "2026-11-01T00:00:00.000Z",
  ...over,
});

const update = (over: Partial<PendingUpdate> = {}): PendingUpdate => ({
  base: "main",
  head: "feat",
  worktreePath: WT_PATH,
  worktreeId: WT_ID,
  opId: "op-1",
  journalRepo: REPO,
  startedAt: "2026-11-02T00:00:00.000Z",
  ...over,
});

/** Another window's merge, paused on conflicts. */
const PAUSED_MERGE: LocalPr["pendingMerge"] = {
  base: "main",
  head: "feat",
  strategy: "merge",
  message: "m",
  worktreePath: "C:/data/worktrees/id/gd-resolve-ba9876543210",
  worktreeId: "ba9876543210",
  opId: "op-m",
  startedAt: "2026-11-02T00:00:00.000Z",
};

const conflicts = (
  over: Partial<LocalPrUpdateOutcome> = {},
): LocalPrUpdateOutcome => ({
  status: "conflicts",
  conflicts: ["a.txt"],
  headTip: "a".repeat(40),
  worktreePath: WT_PATH,
  worktreeId: WT_ID,
  opId: "op-7",
  journalRepo: "C:/repos/demo-checkout",
  ...over,
});

const updated: LocalPrUpdateOutcome = {
  status: "updated",
  conflicts: [],
  headTip: "b".repeat(40),
  worktreePath: null,
  worktreeId: null,
  opId: "op-7",
  journalRepo: REPO,
};

const finishVars: LocalPrUpdateFinishVars = {
  id: "pr-1",
  base: "main",
  head: "feat",
  worktreePath: WT_PATH,
  worktreeId: WT_ID,
  opId: "op-1",
  journalRepo: REPO,
};

const discardVars = (
  over: Partial<LocalPrUpdateDiscardVars> = {},
): LocalPrUpdateDiscardVars => ({
  id: "pr-1",
  head: "feat",
  worktreePath: WT_PATH,
  worktreeId: WT_ID,
  opId: "op-1",
  journalRepo: REPO,
  ...over,
});

let qc: QueryClient;
let records: Map<string, LocalPr>;
/** Each `updateLocalPr` call: the record it read and the one its mutate returned. */
let writes: { repo: string; id: string; before: LocalPr; after: LocalPr }[];
/** When set, the list read waits on it: the re-read a write awaits stays open. */
let listGate: Promise<void> | null;
let listReads: number;

async function readList(): Promise<LocalPr[]> {
  listReads += 1;
  if (listGate) await listGate;
  return [...records.values()];
}

/** Renders `useHook` beside an OBSERVED list query under the record key, so an
 *  invalidation of that key refetches it. */
async function mount<T>(useHook: (repo: string, key: typeof RECORD_KEY) => T) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const view = renderHook(
    () => {
      const list = useQuery({
        queryKey: RECORD_KEY,
        queryFn: readList,
        networkMode: "always",
      });
      return { list, hook: useHook(REPO, RECORD_KEY) };
    },
    { wrapper },
  );
  await waitFor(() => expect(view.result.current.list.isSuccess).toBe(true));
  return view;
}

const APPROVED = pr({ approved: true, approvedCommit: APPROVED_COMMIT });

/** Runs `act` over a record read that takes the approval back and rejects: that error comes
 *  only once the list was read again, whatever became of that read. */
async function rejectsOnceListed(
  run: () => Promise<unknown>,
  listError?: Error,
) {
  const unread = new Error("record unreadable");
  vi.mocked(readLocalPrFromDisk).mockImplementation(async (_repo, id) => {
    records.set(id, pr());
    throw unread;
  });
  const gate = deferred<void>();
  listGate = gate.promise;
  const settled = vi.fn();
  act(() => {
    run().catch(settled);
  });
  await waitFor(() => expect(listReads).toBe(2));
  expect(settled).not.toHaveBeenCalled();
  await act(async () => (listError ? gate.reject(listError) : gate.resolve()));
  await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
  expect(settled.mock.calls[0][0]).toBe(unread);
}

const pendingUpdateWrites = () =>
  qc
    .getMutationCache()
    .findAll({ mutationKey: LOCAL_PR_WRITES_KEY, status: "pending" }).length;

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  unmockedCommands.length = 0;
  records = new Map([["pr-1", pr()]]);
  writes = [];
  listGate = null;
  listReads = 0;
  vi.mocked(updateLocalPr).mockReset();
  vi.mocked(updateLocalPr).mockImplementation(async (repo, id, mutate) => {
    const before = records.get(id);
    if (!before) throw new Error(`no local PR with id ${id}`);
    const after = mutate(before);
    writes.push({ repo, id, before, after });
    records.set(id, after);
    return after;
  });
  vi.mocked(gitUpdateLocalPrHead).mockReset();
  vi.mocked(gitFinishLocalPrUpdate).mockReset();
  vi.mocked(gitDiscardLocalPrUpdate).mockReset();
  vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({ status: "discarded" });
  vi.mocked(gitMergeLocalPr).mockReset();
  vi.mocked(readLocalPrFromDisk).mockImplementation(async (_repo, id) =>
    records.get(id),
  );
  vi.mocked(gitAbortLocalPrMerge).mockReset();
});

afterEach(() => {
  qc.clear();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("openPendingUpdate", () => {
  it("reads an open PR's well-formed field", () => {
    expect(openPendingUpdate(pr({ pendingUpdate: update() }))).toEqual(
      update(),
    );
  });

  it("is undefined for a closed PR, a missing field and a malformed member", () => {
    expect(
      openPendingUpdate(pr({ status: "closed", pendingUpdate: update() })),
    ).toBeUndefined();
    expect(openPendingUpdate(pr())).toBeUndefined();
    expect(openPendingUpdate(undefined)).toBeUndefined();
    const { opId: _dropped, ...missing } = update();
    expect(
      openPendingUpdate(pr({ pendingUpdate: missing as PendingUpdate })),
    ).toBeUndefined();
    expect(
      openPendingUpdate(
        pr({
          pendingUpdate: { ...update(), opId: 7 } as unknown as PendingUpdate,
        }),
      ),
    ).toBeUndefined();
    expect(
      openPendingUpdate(pr({ pendingUpdate: update({ journalRepo: "" }) })),
    ).toBeUndefined();
  });
});

// Each of these moves a branch through whichever worktree holds it.
describe("the cleanup of missing worktrees before a local PR write", () => {
  const MERGED: LocalPrMergeOutcome = {
    status: "merged",
    conflicts: [],
    baseTip: "c".repeat(40),
    worktreePath: null,
    worktreeId: null,
    opId: null,
    journalRepo: REPO,
  };
  const MERGE = {
    id: "pr-1",
    base: "main",
    head: "feat",
    message: "m",
    strategy: "merge" as const,
    approvedCommit: APPROVED_COMMIT,
    alreadyMergedOnly: false,
  };
  const { id, base, worktreePath, worktreeId, opId, journalRepo } = finishVars;
  const ROWS: {
    name: string;
    start: () => Promise<() => Promise<unknown>>;
    command: () => ReturnType<typeof vi.fn>;
    answer: unknown;
    result: Record<string, unknown>;
    waitsForSweeps?: true;
  }[] = [
    {
      name: "useMergeLocalPr",
      waitsForSweeps: true,
      start: async () => {
        const view = await mount(useMergeLocalPr);
        return () => view.result.current.hook.mutateAsync(MERGE);
      },
      command: () => vi.mocked(gitMergeLocalPr) as never,
      answer: MERGED,
      result: { ...MERGED, refused: null, recordFailure: null },
    },
    {
      name: "useFinishLocalPrMerge",
      start: async () => {
        const view = await mount(useFinishLocalPrMerge);
        return () =>
          view.result.current.hook.mutateAsync({
            id,
            base,
            strategy: "merge",
            message: "m",
            worktreePath,
            worktreeId,
            opId,
            journalRepo,
          });
      },
      command: () => vi.mocked(gitFinishLocalPrMerge) as never,
      answer: MERGED,
      result: { ...MERGED, recordFailure: null },
    },
    {
      name: "useStartLocalPrUpdate",
      waitsForSweeps: true,
      start: async () => {
        const view = await mount(useStartLocalPrUpdate);
        return () =>
          view.result.current.hook.mutateAsync({
            id: "pr-1",
            base: "main",
            head: "feat",
          });
      },
      command: () => vi.mocked(gitUpdateLocalPrHead) as never,
      answer: updated,
      result: { status: "updated", approvalCleared: true },
    },
    {
      name: "useFinishLocalPrUpdate",
      start: async () => {
        const view = await mount(useFinishLocalPrUpdate);
        return () => view.result.current.hook.mutateAsync(finishVars);
      },
      command: () => vi.mocked(gitFinishLocalPrUpdate) as never,
      answer: updated,
      result: { status: "updated", approvalCleared: true },
    },
  ];

  beforeEach(() => {
    records.set("pr-1", APPROVED);
    vi.mocked(listUserWorktrees).mockReset();
    vi.mocked(gitFinishLocalPrMerge).mockReset();
  });

  it.each(ROWS)(
    "$name waits for it, then answers as the command does",
    async ({ start, command, answer, result }) => {
      const held = deferred<UserWorktree[]>();
      vi.mocked(listUserWorktrees).mockReturnValue(held.promise);
      command().mockResolvedValue(answer);
      const run = await start();
      let settled!: Promise<unknown>;
      act(() => {
        settled = run();
      });
      await waitFor(() =>
        expect(vi.mocked(listUserWorktrees).mock.calls).toEqual([
          [REPO, { prune: true }],
        ]),
      );
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expect(command()).not.toHaveBeenCalled();
      let got: unknown;
      await act(async () => {
        held.resolve([]);
        got = await settled;
      });
      expect(command()).toHaveBeenCalledTimes(1);
      expect(got).toMatchObject(result);
    },
  );

  it.each(ROWS)(
    "$name joins a running one, then sends its own",
    async ({ start, command, answer }) => {
      const running = deferred<UserWorktree[]>();
      vi.mocked(listUserWorktrees).mockReturnValueOnce(running.promise);
      vi.mocked(listUserWorktrees).mockResolvedValue([]);
      command().mockResolvedValue(answer);
      const run = await start();
      let settled!: Promise<unknown>;
      act(() => {
        void qc.prefetchQuery(cleanedUserWorktreesOptions(REPO));
        settled = run();
      });
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expect(listUserWorktrees).toHaveBeenCalledTimes(1);
      expect(command()).not.toHaveBeenCalled();
      await act(async () => {
        running.resolve([]);
        await settled;
      });
      expect(listUserWorktrees).toHaveBeenCalledTimes(2);
      expect(command()).toHaveBeenCalledTimes(1);
    },
  );

  it.each(ROWS)(
    "$name runs past a failed one, and keeps the command's own error",
    async ({ start, command }) => {
      vi.mocked(listUserWorktrees).mockRejectedValue(new Error("prune failed"));
      const refused = new Error("feat is in use");
      command().mockRejectedValue(refused);
      const run = await start();
      await act(() => expect(run()).rejects.toBe(refused));
      expect(listUserWorktrees).toHaveBeenCalledTimes(1);
      expect(command()).toHaveBeenCalledTimes(1);
    },
  );

  it.each(ROWS.filter((row) => row.waitsForSweeps))(
    "$name sends it only once a sweep in flight has settled",
    async ({ start, command, answer }) => {
      vi.mocked(listUserWorktrees).mockResolvedValue([]);
      command().mockResolvedValue(answer);
      const sweep = deferred<void>();
      onTestFinished(() => sweep.resolve());
      const run = await start();
      resolveSweeps.track(REPO, sweep.promise);
      let settled!: Promise<unknown>;
      act(() => {
        settled = run();
      });
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expect(listUserWorktrees).not.toHaveBeenCalled();
      await act(async () => {
        sweep.resolve();
        await settled;
      });
      expect(listUserWorktrees).toHaveBeenCalledTimes(1);
      expect(command()).toHaveBeenCalledTimes(1);
    },
  );
});

describe("useStartLocalPrUpdate", () => {
  const START = { id: "pr-1", base: "main", head: "feat" };
  const MOVED =
    "This pull request's branches changed meanwhile, so nothing was updated. Check them, then try again.";

  it.each<[string, LocalPr | null, string]>([
    ["names another base", pr({ base: "stable" }), MOVED],
    ["names another head", pr({ head: "feat-2" }), MOVED],
    [
      "is gone",
      null,
      "This pull request no longer exists, so nothing was updated.",
    ],
    [
      "is closed",
      pr({ status: "closed" }),
      "This pull request is no longer open, so nothing was updated.",
    ],
    [
      "has a paused merge",
      pr({ pendingMerge: PAUSED_MERGE }),
      "This pull request has a paused merge, so nothing was updated. Finish or abort it first.",
    ],
    [
      "has an unfinished resolution",
      pr({ pendingUpdate: update({ worktreeId: "ba9876543210" }) }),
      "This pull request has an unfinished conflict resolution, so nothing was updated. Finish or discard it first.",
    ],
  ])(
    "a record that %s runs no git command, and rejects once the list shows it",
    async (_name, stored, refusal) => {
      vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updated);
      const view = await mount(useStartLocalPrUpdate);
      if (stored) records.set("pr-1", stored);
      else records.clear();
      const gate = deferred<void>();
      listGate = gate.promise;
      const settled = vi.fn();
      act(() => {
        view.result.current.hook.mutateAsync(START).catch(settled);
      });
      await waitFor(() => expect(listReads).toBe(2));
      expect(settled).not.toHaveBeenCalled();
      await act(async () => gate.resolve());
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      expect(settled.mock.calls[0][0].message).toBe(refusal);
      expect(view.result.current.list.data).toEqual(stored ? [stored] : []);
      expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
      expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
    },
  );

  it("reads the record after the sweep and before the command", async () => {
    const order: string[] = [];
    const sweep = deferred<void>();
    vi.mocked(readLocalPrFromDisk).mockImplementation(async (_repo, id) => {
      order.push("record");
      return records.get(id);
    });
    vi.mocked(gitUpdateLocalPrHead).mockImplementation(async () => {
      order.push("command");
      return updated;
    });
    const view = await mount(useStartLocalPrUpdate);
    resolveSweeps.track(REPO, sweep.promise);
    let run!: Promise<unknown>;
    act(() => {
      run = view.result.current.hook.mutateAsync(START);
    });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(order).toEqual([]);
    await act(async () => {
      sweep.resolve();
      await run;
    });
    expect(order).toEqual(["record", "command"]);
  });

  it("a failed record read runs nothing, and rejects with its own error once the list shows what it left", async () => {
    records.set("pr-1", APPROVED);
    const view = await mount(useStartLocalPrUpdate);
    expect(view.result.current.list.data).toEqual([APPROVED]);
    await rejectsOnceListed(() => view.result.current.hook.mutateAsync(START));
    expect(view.result.current.list.data).toEqual([pr()]);
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
  });

  it("a failed re-read of the list leaves the record read's error", async () => {
    const view = await mount(useStartLocalPrUpdate);
    await rejectsOnceListed(
      () => view.result.current.hook.mutateAsync(START),
      new Error("list unreadable"),
    );
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
  });

  it("records a conflicted start with the outcome's ids and nothing else", async () => {
    records.set("pr-1", pr({ approved: true, labels: ["keep"] }));
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(conflicts());
    const view = await mount(useStartLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      });
    });
    expect(result).toEqual({ status: "conflicts", worktreeId: WT_ID });
    expect(gitUpdateLocalPrHead).toHaveBeenCalledWith(REPO, "main", "feat");
    const written = records.get("pr-1");
    expect(written?.pendingUpdate).toEqual({
      base: "main",
      head: "feat",
      worktreePath: WT_PATH,
      worktreeId: WT_ID,
      opId: "op-7",
      journalRepo: "C:/repos/demo-checkout",
      startedAt: expect.any(String),
    });
    expect(written?.labels).toEqual(["keep"]);
    expect(written?.status).toBe("open");
    expect(written?.approved).toBe(true);
    expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
  });

  it.each([
    [
      "is no longer open",
      pr({ status: "closed" }),
      "This pull request is no longer open, so the update was discarded.",
    ],
    [
      "already has an unfinished update",
      pr({ pendingUpdate: update({ worktreeId: "fedcba987654" }) }),
      "This pull request already has an unfinished conflict resolution, so the new one was discarded.",
    ],
  ])(
    "discards its own worktree when the fresh record %s",
    async (_name, fresh, sentence) => {
      // Another window writes it while the command runs.
      vi.mocked(gitUpdateLocalPrHead).mockImplementation(async () => {
        records.set("pr-1", fresh);
        return conflicts();
      });
      const view = await mount(useStartLocalPrUpdate);
      await act(async () => {
        await expect(
          view.result.current.hook.mutateAsync({
            id: "pr-1",
            base: "main",
            head: "feat",
          }),
        ).rejects.toThrow(sentence);
      });
      expect(records.get("pr-1")).toBe(fresh);
      expect(writes.every((w) => w.after === w.before)).toBe(true);
      expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1);
      expect(gitDiscardLocalPrUpdate).toHaveBeenCalledWith(
        REPO,
        "feat",
        WT_PATH,
        WT_ID,
        "op-7",
        "C:/repos/demo-checkout",
      );
    },
  );

  it("discards its own worktree when a paused merge is recorded while the command runs", async () => {
    records.set("pr-1", pr());
    let answer!: (o: Awaited<ReturnType<typeof gitUpdateLocalPrHead>>) => void;
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const view = await mount(useStartLocalPrUpdate);
    let started!: Promise<unknown>;
    act(() => {
      started = view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      });
    });
    await waitFor(() => expect(gitUpdateLocalPrHead).toHaveBeenCalled());
    // Another window pauses an into-base merge before the start writes its record.
    const merging = pr({
      pendingMerge: {
        base: "main",
        head: "feat",
        strategy: "merge",
        message: "m",
        worktreePath: "C:/wt/merge",
        worktreeId: "merge",
        opId: null,
        startedAt: "x",
      },
    });
    records.set("pr-1", merging);
    await act(async () => {
      answer(conflicts());
      await expect(started).rejects.toThrow(UPDATE_MERGE_PAUSED_MESSAGE);
    });
    expect(records.get("pr-1")).toBe(merging);
    expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1);
  });

  it("overwrites a malformed stored field, which is inert", async () => {
    const malformed = { ...update(), opId: "" };
    records.set("pr-1", pr({ pendingUpdate: malformed }));
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(conflicts());
    const view = await mount(useStartLocalPrUpdate);
    await act(async () => {
      await view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      });
    });
    expect(records.get("pr-1")?.pendingUpdate?.opId).toBe("op-7");
    expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
  });

  it("discards its worktree and rethrows when the record write rejects", async () => {
    const failure = new Error("store unwritable");
    vi.mocked(updateLocalPr).mockRejectedValue(failure);
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(conflicts());
    const view = await mount(useStartLocalPrUpdate);
    await act(async () => {
      await expect(
        view.result.current.hook.mutateAsync({
          id: "pr-1",
          base: "main",
          head: "feat",
        }),
      ).rejects.toBe(failure);
    });
    expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1);
  });

  const pausedMerge = () =>
    pr({
      pendingMerge: {
        base: "main",
        head: "feat",
        strategy: "merge",
        message: "m",
        worktreePath: "C:/wt/merge",
        worktreeId: "merge",
        opId: null,
        startedAt: "x",
      },
    });
  /** Each refusal's fresh record, its sentence once the discard removed the new
   *  worktree, and its sentences when the discard failed or found it landed. */
  const REFUSALS = [
    {
      name: "is no longer open",
      fresh: () => pr({ status: "closed" }),
      discarded:
        "This pull request is no longer open, so the update was discarded.",
      kept: "This pull request is no longer open, and the update couldn't be discarded, so it is still there.",
      updated:
        "This pull request is no longer open, and the update had already landed.",
    },
    {
      name: "already has an unfinished update",
      fresh: () =>
        pr({ pendingUpdate: update({ worktreeId: "fedcba987654" }) }),
      discarded:
        "This pull request already has an unfinished conflict resolution, so the new one was discarded.",
      kept: "This pull request already has an unfinished conflict resolution, and the new one couldn't be discarded, so it is still there.",
      updated:
        "This pull request already has an unfinished conflict resolution, and the new one had already landed.",
    },
    {
      name: "has a paused merge",
      fresh: pausedMerge,
      discarded:
        "This pull request has a paused merge to finish or abort first, so the new conflict resolution was discarded.",
      kept: "This pull request has a paused merge to finish or abort first, and the new conflict resolution couldn't be discarded, so it is still there.",
      updated:
        "This pull request has a paused merge to finish or abort first, and the new conflict resolution had already landed.",
    },
  ];

  it.each(
    REFUSALS.flatMap((r) =>
      (["kept", "updated"] as const).map((outcome) => ({ ...r, outcome })),
    ),
  )(
    "says the refused update was $outcome, not discarded, when the fresh record $name",
    async ({ fresh, discarded, outcome, ...said }) => {
      const record = fresh();
      vi.mocked(gitUpdateLocalPrHead).mockImplementation(async () => {
        records.set("pr-1", record);
        return conflicts();
      });
      if (outcome === "kept")
        vi.mocked(gitDiscardLocalPrUpdate).mockRejectedValue(
          new Error("worktree busy"),
        );
      else
        vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({
          status: "updated",
        });
      const view = await mount(useStartLocalPrUpdate);
      let thrown: unknown;
      await act(async () => {
        thrown = await view.result.current.hook
          .mutateAsync({ id: "pr-1", base: "main", head: "feat" })
          .then(
            () => undefined,
            (e: unknown) => e,
          );
      });
      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toBe(said[outcome]);
      // Negative control: the removal's sentence is not what a failed or landed
      // discard says.
      expect(message).not.toBe(discarded);
      expect(records.get("pr-1")).toBe(record);
      expect(gitDiscardLocalPrUpdate).toHaveBeenCalledTimes(1);
    },
  );

  it("clears the approval of an approved record on a clean start", async () => {
    records.set("pr-1", pr({ approved: true }));
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updated);
    const view = await mount(useStartLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      });
    });
    expect(result).toEqual({
      status: "updated",
      approvalCleared: true,
      recordError: null,
    });
    expect(records.get("pr-1")?.approved).toBe(false);
    expect(records.get("pr-1")?.pendingUpdate).toBeUndefined();
  });

  it.each(APPROVALS)(
    "a clean start removes the approved commit over $approval",
    async ({ stored: approval, cleared }) => {
      records.set("pr-1", pr(approval));
      vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updated);
      const view = await mount(useStartLocalPrUpdate);
      let result: unknown;
      await act(async () => {
        result = await view.result.current.hook.mutateAsync({
          id: "pr-1",
          base: "main",
          head: "feat",
        });
      });
      expect(result).toMatchObject({ approvalCleared: cleared });
      const written = stored(records.get("pr-1"));
      expect(written.approved).toBe(false);
      expect(written).not.toHaveProperty("approvedCommit");
    },
  );

  it("leaves an unapproved record as the same object on a clean start", async () => {
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updated);
    const view = await mount(useStartLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      });
    });
    expect(result).toEqual({
      status: "updated",
      approvalCleared: false,
      recordError: null,
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].after).toBe(writes[0].before);
  });

  it("reports a failed approval write beside the moved branch", async () => {
    vi.mocked(updateLocalPr).mockRejectedValue(new Error("store unwritable"));
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updated);
    const view = await mount(useStartLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      });
    });
    expect(result).toEqual({
      status: "updated",
      approvalCleared: false,
      recordError: "store unwritable",
    });
  });

  it("reports a plain AppError from the approval write by its message", async () => {
    vi.mocked(updateLocalPr).mockRejectedValue({
      kind: "io",
      message: "store locked by another window",
    });
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updated);
    const view = await mount(useStartLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      });
    });
    expect(result).toMatchObject({
      recordError: "store locked by another window",
    });
  });
});

describe("useMergeLocalPr", () => {
  beforeEach(() => {
    records.set(
      "pr-1",
      pr({ approved: true, approvedCommit: APPROVED_COMMIT }),
    );
  });

  it.each<[string, Partial<LocalPr>, string]>([
    [
      "unfinished resolution",
      { pendingUpdate: update() },
      "This pull request has an unfinished conflict resolution, so nothing was merged. Finish or discard it first.",
    ],
    [
      "paused merge",
      { pendingMerge: PAUSED_MERGE },
      "This pull request has a paused merge, so nothing was merged. Finish or abort it first.",
    ],
  ])(
    "another window's %s on disk keeps the merge from git, and the record as it was",
    async (_name, over, refusal) => {
      const held = pr({
        approved: true,
        approvedCommit: APPROVED_COMMIT,
        ...over,
      });
      const view = await mount(useMergeLocalPr);
      records.set("pr-1", held);
      await act(() =>
        expect(
          view.result.current.hook.mutateAsync({
            id: "pr-1",
            base: "main",
            head: "feat",
            message: "m",
            strategy: "merge",
            approvedCommit: APPROVED_COMMIT,
            alreadyMergedOnly: false,
          }),
        ).rejects.toThrow(refusal),
      );
      expect(gitMergeLocalPr).not.toHaveBeenCalled();
      expect(gitAbortLocalPrMerge).not.toHaveBeenCalled();
      expect(writes).toEqual([]);
      expect(records.get("pr-1")).toBe(held);
      await waitFor(() =>
        expect(view.result.current.list.data).toEqual([held]),
      );
    },
  );

  it("a failed record read keeps the merge from git, and rejects with its own error once the list shows what it left", async () => {
    const view = await mount(useMergeLocalPr);
    expect(view.result.current.list.data).toEqual([APPROVED]);
    await rejectsOnceListed(() =>
      view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
        message: "m",
        strategy: "merge",
        approvedCommit: APPROVED_COMMIT,
        alreadyMergedOnly: false,
      }),
    );
    expect(view.result.current.list.data).toEqual([pr()]);
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("marks the record merged when the head was already in the base", async () => {
    const outcome: LocalPrMergeOutcome = {
      status: "already-merged",
      conflicts: [],
      baseTip: "c".repeat(40),
      worktreePath: null,
      worktreeId: null,
      opId: null,
      journalRepo: REPO,
    };
    vi.mocked(gitMergeLocalPr).mockResolvedValue(outcome);
    const view = await mount(useMergeLocalPr);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
        message: "m",
        strategy: "squash",
        approvedCommit: APPROVED_COMMIT,
        alreadyMergedOnly: false,
      });
    });
    expect(result).toMatchObject({
      status: "already-merged",
      refused: null,
      recordFailure: null,
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ repo: REPO, id: "pr-1" });
    expect(records.get("pr-1")?.status).toBe("merged");
    expect(records.get("pr-1")?.pendingMerge).toBeUndefined();
    expect(gitAbortLocalPrMerge).toHaveBeenCalledTimes(0);
  });

  it("records the journal checkout on a paused merge", async () => {
    vi.mocked(gitMergeLocalPr).mockResolvedValue({
      status: "conflicts",
      conflicts: ["a.txt"],
      baseTip: "c".repeat(40),
      worktreePath: WT_PATH,
      worktreeId: WT_ID,
      opId: "op-m",
      journalRepo: JOURNAL_REPO,
    });
    const view = await mount(useMergeLocalPr);
    await act(async () => {
      await view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
        message: "m",
        strategy: "merge",
        approvedCommit: APPROVED_COMMIT,
        alreadyMergedOnly: false,
      });
    });
    expect(records.get("pr-1")?.pendingMerge).toMatchObject({
      worktreePath: WT_PATH,
      opId: "op-m",
      journalRepo: JOURNAL_REPO,
    });
    expect(gitAbortLocalPrMerge).not.toHaveBeenCalled();
  });

  it("aborts its new worktree, then rethrows, when the record write rejects", async () => {
    const failure = new Error("no local PR with id pr-1");
    vi.mocked(updateLocalPr).mockRejectedValue(failure);
    const mergeWt = "C:/data/worktrees/id/gd-resolve-fedcba987654";
    vi.mocked(gitMergeLocalPr).mockResolvedValue({
      status: "conflicts",
      conflicts: ["a.txt"],
      baseTip: "c".repeat(40),
      worktreePath: mergeWt,
      worktreeId: "fedcba987654",
      opId: "op-m",
      journalRepo: JOURNAL_REPO,
    });
    vi.mocked(gitAbortLocalPrMerge).mockResolvedValue({
      removed: true,
      closed: true,
    });
    const view = await mount(useMergeLocalPr);
    let thrown: unknown;
    await act(async () => {
      thrown = await view.result.current.hook
        .mutateAsync({
          id: "pr-1",
          base: "main",
          head: "feat",
          message: "m",
          strategy: "merge",
          approvedCommit: APPROVED_COMMIT,
          alreadyMergedOnly: false,
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
    });
    expect(updateLocalPr).toHaveBeenCalledTimes(1);
    expect(gitAbortLocalPrMerge).toHaveBeenCalledTimes(1);
    expect(gitAbortLocalPrMerge).toHaveBeenCalledWith(
      REPO,
      mergeWt,
      "op-m",
      JOURNAL_REPO,
    );
    expect(thrown).toBe(failure);
  });

  it("still rethrows the write's rejection when that abort fails too", async () => {
    const failure = new Error("store unwritable");
    vi.mocked(updateLocalPr).mockRejectedValue(failure);
    vi.mocked(gitMergeLocalPr).mockResolvedValue({
      status: "conflicts",
      conflicts: ["a.txt"],
      baseTip: "c".repeat(40),
      worktreePath: WT_PATH,
      worktreeId: WT_ID,
      opId: null,
      journalRepo: REPO,
    });
    vi.mocked(gitAbortLocalPrMerge).mockRejectedValue(new Error("busy"));
    const view = await mount(useMergeLocalPr);
    let thrown: unknown;
    await act(async () => {
      thrown = await view.result.current.hook
        .mutateAsync({
          id: "pr-1",
          base: "main",
          head: "feat",
          message: "m",
          strategy: "merge",
          approvedCommit: APPROVED_COMMIT,
          alreadyMergedOnly: false,
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
    });
    expect(gitAbortLocalPrMerge).toHaveBeenCalledWith(
      REPO,
      WT_PATH,
      null,
      REPO,
    );
    expect(thrown).toBe(failure);
  });
});

describe("useFinishLocalPrUpdate", () => {
  it("clears its own field and the approval, leaving the PR open", async () => {
    records.set("pr-1", pr({ approved: true, pendingUpdate: update() }));
    vi.mocked(gitFinishLocalPrUpdate).mockResolvedValue(updated);
    const view = await mount(useFinishLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync(finishVars);
    });
    expect(result).toEqual({ status: "updated", approvalCleared: true });
    expect(gitFinishLocalPrUpdate).toHaveBeenCalledWith(
      REPO,
      "main",
      "feat",
      WT_PATH,
      WT_ID,
      "op-1",
      REPO,
    );
    const written = records.get("pr-1");
    expect(written?.pendingUpdate).toBeUndefined();
    expect(written?.approved).toBe(false);
    expect(written?.status).toBe("open");
    expect(written).not.toHaveProperty("mergedAt");
  });

  it.each(APPROVALS)(
    "a finish removes the approved commit over $approval",
    async ({ stored: approval, cleared }) => {
      records.set("pr-1", pr({ ...approval, pendingUpdate: update() }));
      vi.mocked(gitFinishLocalPrUpdate).mockResolvedValue(updated);
      const view = await mount(useFinishLocalPrUpdate);
      let result: unknown;
      await act(async () => {
        result = await view.result.current.hook.mutateAsync(finishVars);
      });
      expect(result).toEqual({ status: "updated", approvalCleared: cleared });
      const written = stored(records.get("pr-1"));
      expect(written.approved).toBe(false);
      expect(written).not.toHaveProperty("approvedCommit");
      expect(written).not.toHaveProperty("pendingUpdate");
    },
  );

  it("keeps a field that names another worktree", async () => {
    const other = update({ worktreeId: "fedcba987654" });
    records.set("pr-1", pr({ pendingUpdate: other }));
    vi.mocked(gitFinishLocalPrUpdate).mockResolvedValue(updated);
    const view = await mount(useFinishLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync(finishVars);
    });
    expect(result).toEqual({ status: "updated", approvalCleared: false });
    expect(records.get("pr-1")?.pendingUpdate).toEqual(other);
  });

  it("writes nothing when the command rejects", async () => {
    records.set("pr-1", pr({ pendingUpdate: update() }));
    vi.mocked(gitFinishLocalPrUpdate).mockRejectedValue({
      kind: "command",
      message: "Resolve every conflict first",
    });
    const view = await mount(useFinishLocalPrUpdate);
    await act(async () => {
      await expect(
        view.result.current.hook.mutateAsync(finishVars),
      ).rejects.toMatchObject({ message: "Resolve every conflict first" });
    });
    expect(updateLocalPr).not.toHaveBeenCalled();
  });

  it("rejects an answer other than updated in plain words, writing nothing", async () => {
    records.set("pr-1", pr({ pendingUpdate: update() }));
    vi.mocked(gitFinishLocalPrUpdate).mockResolvedValue(conflicts());
    const view = await mount(useFinishLocalPrUpdate);
    await act(async () => {
      await expect(
        view.result.current.hook.mutateAsync(finishVars),
      ).rejects.toThrow("Couldn't finish this update; feat was not updated.");
    });
    expect(updateLocalPr).not.toHaveBeenCalled();
  });

  it("rejects when the record write fails, after the list re-read", async () => {
    records.set("pr-1", pr({ pendingUpdate: update() }));
    vi.mocked(updateLocalPr).mockRejectedValue(new Error("store unwritable"));
    vi.mocked(gitFinishLocalPrUpdate).mockResolvedValue(updated);
    const view = await mount(useFinishLocalPrUpdate);
    const before = listReads;
    await act(async () => {
      await expect(
        view.result.current.hook.mutateAsync(finishVars),
      ).rejects.toThrow("store unwritable");
    });
    expect(listReads).toBeGreaterThan(before);
  });
});

describe("useDiscardLocalPrUpdate", () => {
  it("writes no record for a deleted pull request", async () => {
    const view = await mount(useDiscardLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync(
        discardVars({ id: null }),
      );
    });
    expect(result).toEqual({ status: "discarded" });
    expect(updateLocalPr).not.toHaveBeenCalled();
    expect(gitDiscardLocalPrUpdate).toHaveBeenCalledWith(
      REPO,
      "feat",
      WT_PATH,
      WT_ID,
      "op-1",
      REPO,
    );
  });

  it("clears the field and keeps the approval on a plain discard", async () => {
    records.set(
      "pr-1",
      pr({
        approved: true,
        approvedCommit: APPROVED_COMMIT,
        pendingUpdate: update(),
      }),
    );
    const view = await mount(useDiscardLocalPrUpdate);
    await act(async () => {
      await view.result.current.hook.mutateAsync(discardVars());
    });
    expect(records.get("pr-1")?.pendingUpdate).toBeUndefined();
    expect(records.get("pr-1")?.approved).toBe(true);
    expect(records.get("pr-1")?.approvedCommit).toBe(APPROVED_COMMIT);
  });

  it.each(APPROVALS)(
    "a discard that had landed removes the approved commit over $approval",
    async ({ stored: approval, cleared }) => {
      records.set("pr-1", pr({ ...approval, pendingUpdate: update() }));
      vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({
        status: "updated",
      });
      const view = await mount(useDiscardLocalPrUpdate);
      let result: unknown;
      await act(async () => {
        result = await view.result.current.hook.mutateAsync(discardVars());
      });
      expect(result).toEqual({ status: "updated", approvalCleared: cleared });
      const written = stored(records.get("pr-1"));
      expect(written.approved).toBe(false);
      expect(written).not.toHaveProperty("approvedCommit");
      expect(written).not.toHaveProperty("pendingUpdate");
    },
  );

  it("clears the approval when the update had in fact landed", async () => {
    records.set("pr-1", pr({ approved: true, pendingUpdate: update() }));
    vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({ status: "updated" });
    const view = await mount(useDiscardLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync(discardVars());
    });
    expect(result).toEqual({ status: "updated", approvalCleared: true });
    expect(records.get("pr-1")?.approved).toBe(false);
    expect(records.get("pr-1")?.pendingUpdate).toBeUndefined();
  });

  it("reports no cleared approval for a landed update on an unapproved PR", async () => {
    records.set("pr-1", pr({ pendingUpdate: update() }));
    vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({ status: "updated" });
    const view = await mount(useDiscardLocalPrUpdate);
    let result: unknown;
    await act(async () => {
      result = await view.result.current.hook.mutateAsync(discardVars());
    });
    expect(result).toEqual({ status: "updated", approvalCleared: false });
  });
});

describe("the list rule", () => {
  /** Starts `run` with the list re-read held open, and proves the mutation stays
   *  pending in the cache until that re-read lands. */
  async function holdsUntilListLands(run: () => Promise<unknown>) {
    const gate = deferred<void>();
    listGate = gate.promise;
    const readsBefore = listReads;
    let settled = false;
    let promise!: Promise<unknown>;
    act(() => {
      promise = run().finally(() => {
        settled = true;
      });
    });
    await waitFor(() => expect(listReads).toBeGreaterThan(readsBefore));
    // Let every microtask the mutationFn could finish on run out first.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(settled).toBe(false);
    expect(pendingUpdateWrites()).toBe(1);
    gate.resolve();
    await act(async () => {
      await promise;
    });
    expect(settled).toBe(true);
    expect(pendingUpdateWrites()).toBe(0);
  }

  it("holds a conflicted start until the list re-read lands", async () => {
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(conflicts());
    const view = await mount(useStartLocalPrUpdate);
    await holdsUntilListLands(() =>
      view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      }),
    );
  });

  it("holds a clean start until the list re-read lands", async () => {
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updated);
    const view = await mount(useStartLocalPrUpdate);
    await holdsUntilListLands(() =>
      view.result.current.hook.mutateAsync({
        id: "pr-1",
        base: "main",
        head: "feat",
      }),
    );
  });

  it("holds a finish until the list re-read lands", async () => {
    records.set("pr-1", pr({ pendingUpdate: update() }));
    vi.mocked(gitFinishLocalPrUpdate).mockResolvedValue(updated);
    const view = await mount(useFinishLocalPrUpdate);
    await holdsUntilListLands(() =>
      view.result.current.hook.mutateAsync(finishVars),
    );
  });

  it("holds a discard until the list re-read lands", async () => {
    records.set("pr-1", pr({ pendingUpdate: update() }));
    const view = await mount(useDiscardLocalPrUpdate);
    await holdsUntilListLands(() =>
      view.result.current.hook.mutateAsync(discardVars()),
    );
  });

  it("holds a finish until the conflict prediction re-read lands too", async () => {
    records.set("pr-1", pr({ pendingUpdate: update() }));
    vi.mocked(gitFinishLocalPrUpdate).mockResolvedValue(updated);
    const preview = { gate: null as Promise<void> | null, reads: 0 };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const view = renderHook(
      () => {
        useQuery({
          queryKey: RECORD_KEY,
          queryFn: readList,
          networkMode: "always",
        });
        const predicted = useQuery({
          queryKey: [...conflictPreviewKey(REPO), "main", "feat"],
          queryFn: async () => {
            preview.reads += 1;
            if (preview.gate) await preview.gate;
            return preview.reads;
          },
          networkMode: "always",
        });
        return { predicted, hook: useFinishLocalPrUpdate(REPO, RECORD_KEY) };
      },
      { wrapper },
    );
    await waitFor(() =>
      expect(view.result.current.predicted.isSuccess).toBe(true),
    );
    const gate = deferred<void>();
    preview.gate = gate.promise;
    let settled = false;
    let promise!: Promise<unknown>;
    act(() => {
      promise = view.result.current.hook.mutateAsync(finishVars).finally(() => {
        settled = true;
      });
    });
    await waitFor(() => expect(preview.reads).toBe(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(settled).toBe(false);
    gate.resolve();
    await act(async () => {
      await promise;
    });
    expect(settled).toBe(true);
  });
});

describe("Clean up branches holds on a pending update write", () => {
  const BRANCH = "feat";
  const HOLDER = "C:/repos/wt/holder";
  const QUIET: RepoOpState = {
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  };
  const worktree = (path: string, branch: string): UserWorktree => ({
    path,
    branch,
    head: "0".repeat(64),
    isMain: false,
    isDetached: false,
    isLocked: false,
    lockReason: "",
    lastActivityMs: null,
  });

  /** Starts a REAL update write that never settles, so its key and variables are
   *  the production ones. */
  function stage<V>(
    useWrite: (
      repo: string,
      key: typeof RECORD_KEY,
    ) => { mutateAsync: (vars: V) => Promise<unknown> },
    vars: V,
  ) {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useWrite(REPO, RECORD_KEY), {
      wrapper,
    });
    act(() => {
      void result.current.mutateAsync(vars).catch(() => undefined);
    });
  }

  const cleanup = () =>
    removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path: HOLDER,
      name: BRANCH,
      branch: BRANCH,
      then: "delete",
    });

  beforeEach(() => {
    vi.mocked(gitOpState).mockResolvedValue(QUIET);
    // The holder now has another branch checked out, so a call that gets past
    // the write check ends at the branch-changed refusal before any removal.
    vi.mocked(listUserWorktrees).mockResolvedValue([worktree(HOLDER, "other")]);
  });

  afterEach(() => {
    useWorktreeRemovalStore.setState({ byRepo: {} });
  });

  it("refuses while a start names the branch as its head", async () => {
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(
      new Promise(() => undefined),
    );
    stage(useStartLocalPrUpdate, { id: "pr-1", base: "main", head: BRANCH });
    expect(await cleanup()).toEqual({
      ok: false,
      reason: "an update is running on this branch",
    });
    expect(listUserWorktrees).not.toHaveBeenCalled();
  });

  it("refuses while a finish names the branch as its head", async () => {
    vi.mocked(gitFinishLocalPrUpdate).mockReturnValue(
      new Promise(() => undefined),
    );
    stage(useFinishLocalPrUpdate, { ...finishVars, head: BRANCH });
    expect(await cleanup()).toEqual({
      ok: false,
      reason: "an update is running on this branch",
    });
  });

  it("does not hold on a discard, which moves no branch", async () => {
    vi.mocked(gitDiscardLocalPrUpdate).mockReturnValue(
      new Promise(() => undefined),
    );
    stage(useDiscardLocalPrUpdate, discardVars({ head: BRANCH }));
    const outcome = await cleanup();
    expect(outcome).not.toEqual({
      ok: false,
      reason: "an update is running on this branch",
    });
    expect(outcome).toEqual({
      ok: false,
      reason: "the worktree no longer has this branch checked out",
    });
  });
});
