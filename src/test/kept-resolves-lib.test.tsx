// The list of kept conflict checkouts and its two writes, over the real record store and the
// app's own query client, which the store re-reads the lists through.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { triggerAutomations } from "@/lib/automations/runner";
import {
  gitBranchMergeStates,
  gitCloseAbandonedLocalPrUpdates,
  gitDiscardLocalPrUpdate,
  gitKeptResolves,
  gitRemoveKeptResolve,
  gitUpdateLocalPrHead,
  type KeptRemovalStatus,
  type KeptResolve,
  type KeptResume,
  type LocalPrDiscardOutcome,
  type LocalPrUpdateOutcome,
} from "@/lib/git/api";
import {
  resolveSweeps,
  useDiscardLocalPrUpdate,
  useStartLocalPrUpdate,
} from "@/lib/git/queries";
import {
  keptResolvesKey,
  readKeptResolves,
  useContinueKeptResolve,
  useKeptResolves,
  useRemoveKeptResolve,
} from "@/lib/pulls/kept-resolves";
import {
  type LocalPr,
  listEveryLocalPr,
  type PendingMerge,
  type PendingUpdate,
  reloadLocalPrs,
} from "@/lib/pulls/local";
import { localPrKey } from "@/lib/pulls/queries";
import { queryClient as qc } from "@/lib/query-client";
import { useResolvePass } from "@/lib/stores/resolve-pass";
import { type Disk, putFile } from "./fixtures/settings-disk";
import { unmockedCommands } from "./setup";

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
  gitBranchMergeStates: vi.fn(),
  gitCloseAbandonedLocalPrUpdates: vi.fn(),
  gitDiscardLocalPrUpdate: vi.fn(),
  gitKeptResolves: vi.fn(),
  gitRemoveKeptResolve: vi.fn(),
  gitUpdateLocalPrHead: vi.fn(),
}));
// A start looks for missing worktrees first.
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/pulls/local")>();
  return {
    ...real,
    listEveryLocalPr: vi.fn(real.listEveryLocalPr),
    reloadLocalPrs: vi.fn(real.reloadLocalPrs),
  };
});
vi.mock("@/lib/automations/runner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automations/runner")>()),
  triggerAutomations: vi.fn(),
}));

const REPO = "C:/repos/demo";
const OTHER_REPO = "C:/repos/elsewhere";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const resumeOf = (n: number, over: Partial<KeptResume> = {}): KeptResume => ({
  kind: "update",
  strategy: null,
  base: "main",
  head: `feat-${n}`,
  opId: `op-${n}`,
  journalRepo: REPO,
  startedAt: "2026-11-02T00:00:00.000Z",
  message: null,
  suggestedTitle: null,
  ...over,
});

const kept = (n: number, over: Partial<KeptResolve> = {}): KeptResolve => ({
  worktreePath: `C:/data/wt/gd-resolve-00000000000${n}`,
  worktreeId: `00000000000${n}`,
  token: `token-${n}`,
  label: null,
  messageLine: null,
  startedAt: null,
  folderSince: null,
  inProgress: true,
  isFolderGone: false,
  conflicts: ["a.txt"],
  edited: [],
  merged: [],
  ignored: [],
  commits: [],
  commitCount: 0,
  unread: null,
  resume: resumeOf(n),
  resumeHold: null,
  ...over,
});

const updateOf = (
  n: number,
  over: Partial<PendingUpdate> = {},
): PendingUpdate => ({
  base: "main",
  head: `feat-${n}`,
  worktreePath: kept(n).worktreePath,
  worktreeId: kept(n).worktreeId,
  opId: `op-${n}`,
  journalRepo: REPO,
  startedAt: "2026-11-02T00:00:00.000Z",
  ...over,
});

const mergeOf = (n: number): PendingMerge => ({
  ...updateOf(n),
  strategy: "merge",
  message: "m",
});

const pr = (id: string, over: Partial<LocalPr> = {}): LocalPr => ({
  id,
  title: id,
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

let file: Disk;
const setRecords = (prs: LocalPr[], repo = REPO) => {
  file = putFile("local-prs.json", JSON.stringify({ [repo]: prs }));
};
const recordsOf = (repo = REPO) =>
  (JSON.parse(file.text ?? "{}") as Record<string, LocalPr[]>)[repo] ?? [];

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={qc}>{children}</QueryClientProvider>
);

const mountList = (initial = REPO) =>
  renderHook(
    ({ repo }: { repo: string }) => ({
      list: useKeptResolves(repo),
      remove: useRemoveKeptResolve(repo),
      resume: useContinueKeptResolve(repo),
    }),
    { initialProps: { repo: initial }, wrapper },
  );
type List = ReturnType<typeof mountList>["result"];

const shown = (list: List) =>
  list.current.list.isShown
    ? list.current.list.data?.map((r) => r.worktreeId)
    : null;
const pause = (ms = 20) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

/** A start that is pending until `answer`. */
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
      head: "feat",
    });
  });
  const answer = () =>
    act(async () => {
      command.resolve({
        status: "updated",
        conflicts: [],
        headTip: "c".repeat(40),
        worktreePath: null,
        worktreeId: null,
        opId: "op-start",
        journalRepo: REPO,
      });
      await started;
    });
  return { answer };
}

const GIT_MOCKS = [
  gitKeptResolves,
  gitRemoveKeptResolve,
  gitCloseAbandonedLocalPrUpdates,
  gitBranchMergeStates,
  gitDiscardLocalPrUpdate,
  gitUpdateLocalPrHead,
];

beforeEach(() => {
  for (const mock of GIT_MOCKS) vi.mocked(mock as () => unknown).mockReset();
  file = putFile("local-prs.json", "{}");
  file.isLocked = false;
  file.writes = [];
  useResolvePass.setState({ endedFor: REPO });
  vi.mocked(gitKeptResolves).mockResolvedValue([kept(1)]);
  vi.mocked(gitRemoveKeptResolve).mockResolvedValue({ status: "removed" });
  vi.mocked(gitCloseAbandonedLocalPrUpdates).mockResolvedValue(0);
  vi.mocked(gitBranchMergeStates).mockResolvedValue([
    { merged: false, headExists: true },
  ]);
});

afterEach(async () => {
  vi.useRealTimers();
  file.isLocked = false;
  // The store can still be re-reading lists for the test that is over.
  await pause(0);
  qc.clear();
  expect(unmockedCommands.splice(0)).toEqual([]);
});

describe("the list of kept checkouts", () => {
  it("is read only once the clean-up of this very repository has ended", async () => {
    useResolvePass.setState({ endedFor: null });
    const { result } = mountList();
    await pause();
    act(() => useResolvePass.setState({ endedFor: OTHER_REPO }));
    await pause();
    expect(gitKeptResolves).not.toHaveBeenCalled();
    expect(shown(result)).toBeNull();
    act(() => useResolvePass.setState({ endedFor: REPO }));
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    // An answer in the cache is no reason to show it either.
    act(() => useResolvePass.setState({ endedFor: null }));
    expect(result.current.list.data).toHaveLength(1);
    expect(shown(result)).toBeNull();
  });

  it("shows nothing for no rows, and asks nothing with no repository open", async () => {
    vi.mocked(gitKeptResolves).mockResolvedValue([]);
    const { result, rerender } = mountList();
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    expect(shown(result)).toBeNull();
    vi.mocked(gitKeptResolves).mockClear();
    act(() => useResolvePass.setState({ endedFor: "" }));
    rerender({ repo: "" });
    await pause();
    expect(gitKeptResolves).not.toHaveBeenCalled();
  });

  it("asks with the clean-up's keep-lists: every merge, and the updates of all but closed and merged records", async () => {
    setRecords([
      pr("open", { pendingUpdate: updateOf(2) }),
      pr("closed", { status: "closed", pendingUpdate: updateOf(3) }),
      pr("merged", { status: "merged", pendingUpdate: updateOf(5) }),
      pr("merging", { status: "closed", pendingMerge: mergeOf(4) }),
      // As a file can hold them.
      pr("odd", { status: "draft" as never, pendingUpdate: updateOf(6) }),
      pr("none", { status: undefined as never, pendingUpdate: updateOf(7) }),
    ]);
    const { result } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    expect(gitKeptResolves).toHaveBeenCalledWith(
      REPO,
      [2, 4, 6, 7].map((n) => kept(n).worktreePath),
      ["op-2", "op-4", "op-6", "op-7"],
    );
  });

  it("leaves out a checkout that a record names by the time git has answered, in either spelling", async () => {
    vi.mocked(gitKeptResolves).mockResolvedValue([kept(1), kept(2)]);
    const spelled = kept(1).worktreePath.replaceAll("/", "\\");
    vi.mocked(listEveryLocalPr)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        pr("new", { pendingUpdate: updateOf(1, { worktreePath: spelled }) }),
      ]);
    expect((await readKeptResolves(qc, REPO)).map((r) => r.worktreeId)).toEqual(
      ["000000000002"],
    );
  });

  it("says nothing when the records can't be read, and never asks git then", async () => {
    vi.mocked(reloadLocalPrs).mockRejectedValueOnce(new Error("unreadable"));
    const { result } = mountList();
    await waitFor(() => expect(result.current.list.isError).toBe(true));
    expect(gitKeptResolves).not.toHaveBeenCalled();
    expect(shown(result)).toBeNull();
  });

  it("shows nothing while a start runs, and reads again afterwards", async () => {
    setRecords([pr("open")]);
    const { result } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    const start = startUpdate();
    await waitFor(() => expect(shown(result)).toBeNull());
    await pause();
    vi.mocked(gitKeptResolves).mockClear();
    await expect(readKeptResolves(qc, REPO)).rejects.toThrow("is starting");
    await act(() => qc.invalidateQueries({ queryKey: localPrKey(REPO) }));
    await pause();
    expect(gitKeptResolves).not.toHaveBeenCalled();
    await start.answer();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    expect(gitKeptResolves).toHaveBeenCalled();
  });

  it("rejects a read that a start began during", async () => {
    setRecords([pr("open")]);
    const answer = deferred<KeptResolve[]>();
    vi.mocked(gitKeptResolves).mockReturnValue(answer.promise);
    const read = readKeptResolves(qc, REPO);
    await waitFor(() => expect(gitKeptResolves).toHaveBeenCalled());
    const start = startUpdate();
    answer.resolve([kept(1)]);
    await expect(read).rejects.toThrow("is starting");
    await start.answer();
  });

  it("leaves out an update that is being discarded, and shows it once the discard has failed", async () => {
    const discard = deferred<LocalPrDiscardOutcome>();
    vi.mocked(gitDiscardLocalPrUpdate).mockReturnValue(discard.promise);
    vi.mocked(gitKeptResolves).mockResolvedValue([kept(1), kept(2)]);
    // Another checkout of the same repository can be the one that discards.
    const discarder = renderHook(
      () => useDiscardLocalPrUpdate(OTHER_REPO, localPrKey(REPO)),
      { wrapper },
    );
    let failed!: Promise<unknown>;
    act(() => {
      failed = discarder.result.current
        .mutateAsync({ id: null, ...updateOf(1) })
        .catch((e: unknown) => e);
    });
    const { result } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000002"]));
    await act(async () => {
      discard.reject(new Error("in use"));
      await failed;
    });
    await waitFor(() =>
      expect(shown(result)).toEqual(["000000000001", "000000000002"]),
    );
  });

  it("is read again with every re-read of the local pull requests, and not by a render", async () => {
    const { result, rerender } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    await pause();
    vi.mocked(gitKeptResolves).mockClear();
    rerender({ repo: REPO });
    await pause();
    expect(gitKeptResolves).not.toHaveBeenCalled();
    vi.mocked(gitKeptResolves).mockResolvedValue([kept(1), kept(2)]);
    await act(() => qc.invalidateQueries({ queryKey: localPrKey(REPO) }));
    await waitFor(() =>
      expect(shown(result)).toEqual(["000000000001", "000000000002"]),
    );
    await pause();
    expect(gitKeptResolves).toHaveBeenCalledTimes(1);
  });

  it("starts a first read over when the records change under it", async () => {
    const first = deferred<KeptResolve[]>();
    vi.mocked(gitKeptResolves).mockReturnValueOnce(first.promise);
    const { result } = mountList();
    await waitFor(() => expect(gitKeptResolves).toHaveBeenCalled());
    await pause();
    vi.mocked(gitKeptResolves).mockResolvedValue([kept(2)]);
    await act(() => qc.invalidateQueries({ queryKey: localPrKey(REPO) }));
    // The older answer comes once the change has been noticed.
    await pause();
    first.resolve([]);
    await waitFor(() => expect(shown(result)).toEqual(["000000000002"]));
  });

  it.each(["with an earlier answer", "from the first read on"])(
    "tries a file that can't be read every five seconds and no faster: %s",
    async (when) => {
      // The store is open before the file is held.
      await reloadLocalPrs();
      vi.useFakeTimers();
      const isFirst = when === "from the first read on";
      if (isFirst) file.isLocked = true;
      const { result } = mountList();
      await act(() => vi.advanceTimersByTimeAsync(200));
      if (!isFirst) {
        expect(shown(result)).toEqual(["000000000001"]);
        file.isLocked = true;
        act(() => {
          void qc.invalidateQueries({ queryKey: localPrKey(REPO) });
        });
        await act(() => vi.advanceTimersByTimeAsync(200));
      }
      expect(result.current.list.status).toBe("error");
      // What was read before still counts.
      expect(shown(result)).toEqual(isFirst ? null : ["000000000001"]);
      vi.mocked(reloadLocalPrs).mockClear();
      for (let i = 0; i < 30; i++)
        await act(() => vi.advanceTimersByTimeAsync(100));
      expect(reloadLocalPrs).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(2500));
      expect(reloadLocalPrs).toHaveBeenCalledTimes(1);
      file.isLocked = false;
      await act(() => vi.advanceTimersByTimeAsync(5200));
      expect(shown(result)).toEqual(["000000000001"]);
    },
  );
});

describe("removing a kept checkout", () => {
  const removeRow = async (result: List, row = kept(1)) => {
    let answer: unknown;
    await act(async () => {
      answer = await result.current.remove
        .mutateAsync(row)
        .catch((e: unknown) => e);
    });
    return answer;
  };
  const mounted = async () => {
    const view = mountList();
    await waitFor(() => expect(shown(view.result)).toEqual(["000000000001"]));
    await pause();
    vi.mocked(gitKeptResolves).mockClear();
    vi.mocked(reloadLocalPrs).mockClear();
    return view;
  };

  it("passes the token on screen and keep-lists read then, closes the journal after it, and has the list read again", async () => {
    const { result } = await mounted();
    // Another window recorded this one since the list was read.
    setRecords([pr("open", { pendingUpdate: updateOf(2) })]);
    vi.mocked(gitKeptResolves).mockResolvedValue([]);
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockResolvedValue(1);
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    expect(await removeRow(result)).toBe("removed");
    await waitFor(() =>
      expect(qc.getQueryData(keptResolvesKey(REPO))).toEqual([]),
    );
    expect(gitRemoveKeptResolve).toHaveBeenCalledExactlyOnceWith(
      REPO,
      [kept(2).worktreePath],
      kept(1).worktreePath,
      "token-1",
    );
    expect(gitCloseAbandonedLocalPrUpdates).toHaveBeenCalledExactlyOnceWith(
      REPO,
      ["op-2"],
    );
    const order = [
      vi.mocked(reloadLocalPrs),
      vi.mocked(gitRemoveKeptResolve),
      vi.mocked(gitCloseAbandonedLocalPrUpdates),
      vi.mocked(gitKeptResolves),
    ].map((fn) => fn.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["repo", REPO, "oplog"],
    });
    invalidate.mockRestore();
  });

  it.each(["changed", "inUse"] as const)(
    "answers %s, closes nothing and reads the list again",
    async (status) => {
      const { result } = await mounted();
      vi.mocked(gitRemoveKeptResolve).mockResolvedValue({ status });
      vi.mocked(gitKeptResolves).mockResolvedValue([
        kept(1, { token: "token-new" }),
      ]);
      expect(await removeRow(result)).toBe(status);
      expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
      expect(
        qc.getQueryData<KeptResolve[]>(keptResolvesKey(REPO))?.[0].token,
      ).toBe("token-new");
    },
  );

  it("rejects with the command's own error, closes nothing and reads the list again", async () => {
    const { result } = await mounted();
    const error = new Error("still there");
    vi.mocked(gitRemoveKeptResolve).mockRejectedValue(error);
    expect(await removeRow(result)).toBe(error);
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
    expect(gitKeptResolves).toHaveBeenCalledTimes(1);
  });

  it("settles with the read that replaced its own", async () => {
    const { result } = await mounted();
    vi.mocked(gitRemoveKeptResolve).mockResolvedValue({ status: "changed" });
    const second = deferred<KeptResolve[]>();
    vi.mocked(gitKeptResolves)
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockReturnValueOnce(second.promise);
    const settled = vi.fn();
    act(() => {
      void result.current.remove.mutateAsync(kept(1)).then(settled);
    });
    await waitFor(() => expect(gitKeptResolves).toHaveBeenCalledTimes(1));
    await act(() => qc.invalidateQueries({ queryKey: localPrKey(REPO) }));
    await waitFor(() => expect(gitKeptResolves).toHaveBeenCalledTimes(2));
    await pause();
    expect(settled).not.toHaveBeenCalled();
    await act(async () => second.resolve([]));
    await waitFor(() => expect(settled).toHaveBeenCalledWith("changed"));
    expect(qc.getQueryData(keptResolvesKey(REPO))).toEqual([]);
  });

  it("answers changed, and asks no command, for one that a record names by now", async () => {
    const { result } = await mounted();
    const spelled = kept(1).worktreePath.replaceAll("/", "\\");
    setRecords([
      pr("open", { pendingUpdate: updateOf(1, { worktreePath: spelled }) }),
    ]);
    expect(await removeRow(result)).toBe("changed");
    expect(gitRemoveKeptResolve).not.toHaveBeenCalled();
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
    await waitFor(() => expect(shown(result)).toBeNull());
  });

  it("waits for a clean-up that runs", async () => {
    const { result } = await mounted();
    const sweep = deferred<void>();
    resolveSweeps.track(REPO, sweep.promise);
    let removed!: Promise<unknown>;
    act(() => {
      removed = result.current.remove.mutateAsync(kept(1));
    });
    await pause();
    expect(reloadLocalPrs).not.toHaveBeenCalled();
    await act(async () => {
      sweep.resolve();
      await removed;
    });
    expect(gitRemoveKeptResolve).toHaveBeenCalledTimes(1);
  });

  it("doesn't wait for the list once it has removed it", async () => {
    const { result } = await mounted();
    vi.mocked(gitKeptResolves).mockReturnValue(new Promise(() => undefined));
    expect(await removeRow(result)).toBe("removed");
    await waitFor(() => expect(gitKeptResolves).toHaveBeenCalled());
  });

  it("takes no answer of a read that began before it, even with the list switched off", async () => {
    const { result } = await mounted();
    const before = deferred<KeptResolve[]>();
    vi.mocked(gitKeptResolves).mockReturnValueOnce(before.promise);
    act(() => {
      void qc.invalidateQueries({ queryKey: keptResolvesKey(REPO) });
    });
    await waitFor(() => expect(gitKeptResolves).toHaveBeenCalled());
    act(() => useResolvePass.setState({ endedFor: null }));
    const readAt = () => qc.getQueryState(keptResolvesKey(REPO))?.dataUpdatedAt;
    const was = readAt();
    expect(await removeRow(result)).toBe("removed");
    await act(async () => before.resolve([kept(1)]));
    await pause();
    expect(readAt()).toBe(was);
  });

  it("removes nothing when the records can't be read", async () => {
    const { result } = await mounted();
    const error = new Error("unreadable");
    vi.mocked(reloadLocalPrs).mockRejectedValueOnce(error);
    expect(await removeRow(result)).toBe(error);
    expect(gitRemoveKeptResolve).not.toHaveBeenCalled();
  });

  it("succeeds though the journal can't be closed", async () => {
    const { result } = await mounted();
    vi.mocked(gitCloseAbandonedLocalPrUpdates).mockRejectedValue(new Error());
    expect(await removeRow(result)).toBe("removed");
  });

  it("holds back a start that comes meanwhile, and leaves the journal alone for it", async () => {
    setRecords([pr("open")]);
    const { result } = await mounted();
    const removal = deferred<{ status: KeptRemovalStatus }>();
    vi.mocked(gitRemoveKeptResolve).mockReturnValue(removal.promise);
    let removed!: Promise<unknown>;
    act(() => {
      removed = result.current.remove.mutateAsync(kept(1));
    });
    await waitFor(() => expect(gitRemoveKeptResolve).toHaveBeenCalled());
    const start = startUpdate();
    await pause();
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
    await act(async () => {
      removal.resolve({ status: "removed" });
      await removed;
    });
    await waitFor(() => expect(gitUpdateLocalPrHead).toHaveBeenCalled());
    expect(gitCloseAbandonedLocalPrUpdates).not.toHaveBeenCalled();
    await start.answer();
  });

  it("stays with its repository when another one opens meanwhile", async () => {
    const { result, rerender } = await mounted();
    const reload = deferred<void>();
    vi.mocked(reloadLocalPrs).mockReturnValueOnce(reload.promise);
    let removed!: Promise<unknown>;
    act(() => {
      removed = result.current.remove.mutateAsync(kept(1));
    });
    await waitFor(() => expect(reloadLocalPrs).toHaveBeenCalled());
    rerender({ repo: OTHER_REPO });
    await act(async () => {
      reload.resolve();
      await removed;
    });
    expect(vi.mocked(gitRemoveKeptResolve).mock.calls[0][0]).toBe(REPO);
    expect(vi.mocked(gitCloseAbandonedLocalPrUpdates).mock.calls[0][0]).toBe(
      REPO,
    );
  });
});

describe("continuing a kept checkout", () => {
  const VARS = {
    worktreePath: kept(1).worktreePath,
    opId: "op-1",
    title: "Title",
    body: "Body",
  };
  const resume = async (result: List, vars = VARS) => {
    let answer: unknown;
    await act(async () => {
      answer = await result.current.resume
        .mutateAsync(vars)
        .catch((e: unknown) => e);
    });
    return answer;
  };

  it("writes one open pull request from what git says now, and settles once the list of them shows it", async () => {
    setRecords([pr("old")]);
    const { result } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    const now = { base: "release", journalRepo: "C:/other" };
    vi.mocked(gitKeptResolves).mockImplementation(async (_repo, paths) =>
      paths.includes(kept(1).worktreePath)
        ? []
        : [kept(1, { resume: resumeOf(1, now) })],
    );
    const answer = await resume(result);
    const [written, ...rest] = recordsOf();
    expect(answer).toEqual({ status: "continued", pr: written });
    expect(written).toMatchObject({
      title: "Title",
      body: "Body",
      base: "release",
      head: "feat-1",
      status: "open",
      pendingUpdate: updateOf(1, now),
    });
    expect(written).not.toHaveProperty("pendingMerge");
    expect(rest.map((p) => p.id)).toEqual(["old"]);
    expect(file.writes.filter((w) => w === "save")).toHaveLength(1);
    expect(gitBranchMergeStates).toHaveBeenCalledExactlyOnceWith(REPO, [
      { base: "release", head: "feat-1" },
    ]);
    expect(qc.getQueryData<LocalPr[]>(localPrKey(REPO))?.[0].id).toBe(
      written.id,
    );
    await waitFor(() =>
      expect(qc.getQueryData(keptResolvesKey(REPO))).toEqual([]),
    );
    expect(triggerAutomations).not.toHaveBeenCalled();
  });

  it.each([
    ["merge", "Body", "Title\n\nBody"],
    ["squash", "  \n", "Title"],
    ["rebase", "", "Title"],
  ] as const)(
    "gives a %s the message that its commit takes",
    async (strategy, body, message) => {
      vi.mocked(gitKeptResolves).mockResolvedValue([
        kept(1, { resume: resumeOf(1, { kind: "merge", strategy }) }),
      ]);
      const { result } = mountList();
      await resume(result, { ...VARS, body });
      const [written] = recordsOf();
      expect(written.pendingMerge).toEqual({
        ...updateOf(1),
        strategy,
        message,
      });
      expect(written).not.toHaveProperty("pendingUpdate");
      expect(written.body).toBe(body);
    },
  );

  it.each<[string, KeptResolve[]]>([
    ["is gone", [kept(2, { resume: resumeOf(1) })]],
    [
      "is another merge or update",
      [kept(1, { resume: resumeOf(1, { opId: "op-other" }) })],
    ],
    [
      "can't be carried on any more",
      [
        kept(1, {
          resume: null,
          resumeHold: { why: "branchMoved", branch: "feat-1" },
        }),
      ],
    ],
    ["has lost its folder", [kept(1, { isFolderGone: true })]],
    [
      "is a merge of no known kind",
      [kept(1, { resume: resumeOf(1, { kind: "merge" }) })],
    ],
  ])("writes nothing when the row %s", async (_what, rows) => {
    vi.mocked(gitKeptResolves).mockResolvedValue(rows);
    const { result } = mountList();
    expect(await resume(result)).toEqual({ status: "changed" });
    expect(file.writes).toEqual([]);
  });

  it.each([
    ["merged", { merged: true, headExists: true }],
    ["closed", { merged: false, headExists: false }],
  ] as const)(
    "writes nothing for a pair that would be marked %s at once",
    async (verdict, state) => {
      vi.mocked(gitBranchMergeStates).mockResolvedValue([state]);
      const { result } = mountList();
      expect(await resume(result)).toEqual({
        status: "settled",
        verdict,
        base: "main",
        head: "feat-1",
      });
      expect(file.writes).toEqual([]);
    },
  );

  it("writes nothing when a closed record names the same journal entry", async () => {
    setRecords([
      pr("closed", {
        status: "closed",
        pendingUpdate: updateOf(1, { worktreePath: "C:/elsewhere" }),
      }),
    ]);
    const { result } = mountList();
    expect(await resume(result)).toEqual({
      status: "taken",
      by: { title: "closed", status: "closed" },
    });
    expect(file.writes).toEqual([]);
  });

  it("waits for a clean-up that runs", async () => {
    const { result } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    await pause();
    vi.mocked(gitKeptResolves).mockClear();
    const sweep = deferred<void>();
    resolveSweeps.track(REPO, sweep.promise);
    let continued!: Promise<unknown>;
    act(() => {
      continued = result.current.resume.mutateAsync(VARS);
    });
    await pause();
    expect(gitKeptResolves).not.toHaveBeenCalled();
    await act(async () => {
      sweep.resolve();
      await continued;
    });
    expect(recordsOf()).toHaveLength(1);
  });

  it("waits for the list when it wrote nothing", async () => {
    const { result } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    await pause();
    const reread = deferred<KeptResolve[]>();
    vi.mocked(gitKeptResolves)
      .mockResolvedValueOnce([kept(2)])
      .mockReturnValue(reread.promise);
    const settled = vi.fn();
    act(() => {
      void result.current.resume.mutateAsync(VARS).then(settled);
    });
    await pause(100);
    expect(settled).not.toHaveBeenCalled();
    await act(async () => reread.resolve([kept(2)]));
    await waitFor(() =>
      expect(settled).toHaveBeenCalledWith({ status: "changed" }),
    );
  });

  it("doesn't wait for this list once it has written the pull request", async () => {
    const { result } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    await pause();
    vi.mocked(gitKeptResolves)
      .mockResolvedValueOnce([kept(1)])
      .mockReturnValue(new Promise(() => undefined));
    expect(await resume(result)).toMatchObject({ status: "continued" });
  });

  it("rejects when the list can't be read, writes nothing, and has both lists read again", async () => {
    const { result } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    await pause();
    const error = new Error("git failed");
    vi.mocked(gitKeptResolves).mockRejectedValueOnce(error);
    const listReads = () => qc.getQueryState(localPrKey(REPO))?.dataUpdateCount;
    const before = listReads() ?? 0;
    vi.mocked(gitKeptResolves).mockClear();
    expect(await resume(result)).toBe(error);
    expect(file.writes).toEqual([]);
    expect(listReads()).toBe(before + 1);
    expect(vi.mocked(gitKeptResolves).mock.calls.length).toBeGreaterThan(1);
  });

  it("stays with its repository when another one opens meanwhile", async () => {
    const { result, rerender } = mountList();
    await waitFor(() => expect(shown(result)).toEqual(["000000000001"]));
    const states = deferred<Awaited<ReturnType<typeof gitBranchMergeStates>>>();
    vi.mocked(gitBranchMergeStates).mockReturnValue(states.promise);
    let continued!: Promise<unknown>;
    act(() => {
      continued = result.current.resume.mutateAsync(VARS);
    });
    await waitFor(() => expect(gitBranchMergeStates).toHaveBeenCalled());
    rerender({ repo: OTHER_REPO });
    await act(async () => {
      states.resolve([{ merged: false, headExists: true }]);
      await continued;
    });
    expect(recordsOf()).toHaveLength(1);
    expect(recordsOf(OTHER_REPO)).toEqual([]);
  });
});
