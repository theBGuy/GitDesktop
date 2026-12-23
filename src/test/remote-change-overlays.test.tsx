import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { LABEL_CREATE_REMOTE_CHANGED } from "@/features/conversations/label-picker-model";
import {
  forgeCreateLabel,
  forgePrsForBranch,
  forgePrView,
  forgeRepoLabels,
  ghRepoFork,
  gitRemoteAdd,
  gitRemoteRemove,
  gitRemoteSetUrl,
} from "@/lib/git/api";
import {
  beginRemoteWrite,
  LABELS_READ_CROSSED_REMOTE_WRITE,
  markLabelCreated,
  markMergeLanded,
  prDetailsOptions,
  remoteEpochOf,
  repoLabelsOptions,
  useAddRemote,
  useCreateLabel,
  useForkRepo,
  usePrsForBranch,
  useRemoveRemote,
  useRepoLabels,
  useSetRemoteUrl,
} from "@/lib/git/queries";
import type { PrDetails, PrInfo, RemoteLens, RepoLabel } from "@/lib/git/types";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeCreateLabel: vi.fn(),
  forgePrsForBranch: vi.fn(),
  forgePrView: vi.fn(),
  forgeRepoLabels: vi.fn(),
  ghRepoFork: vi.fn(),
  gitRemoteAdd: vi.fn(),
  gitRemoteRemove: vi.fn(),
  gitRemoteSetUrl: vi.fn(),
}));

/** One pair of checkout paths per test: the epochs and records are per client,
 *  but a fresh path keeps every test's keys apart anyway. */
let seq = 0;
let REPO = "";
let SIBLING = "";
const LENSES = ["origin", "upstream"] as const;
const clients: QueryClient[] = [];

const lbl = (name: string): RepoLabel => ({
  id: `id-${name}`,
  name,
  color: "0e8a16",
});

const details = (state: string, number = 7) =>
  ({ number, state, stack: null, stackMembers: [] }) as unknown as PrDetails;

const LabelsKey = (repo: string, lens: RemoteLens = "origin") =>
  repoLabelsOptions(repo, lens).queryKey;
const DetailsKey = (repo: string, number = 7) =>
  prDetailsOptions(repo, number, "origin").queryKey;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function newClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  return client;
}

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

const flush = (ms = 100) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  seq += 1;
  REPO = `C:/repos/remote-change-${seq}`;
  SIBLING = `C:/repos/remote-change-sibling-${seq}`;
  vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug")]);
  vi.mocked(forgePrView).mockImplementation(async (_repo, number) =>
    details("OPEN", number),
  );
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.useRealTimers();
});

const names = (labels: RepoLabel[] | undefined) => labels?.map((l) => l.name);
const entryOf = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryCache().find({ queryKey: key, exact: true });
const stateOf = (client: QueryClient, key: readonly unknown[]) =>
  (client.getQueryData(key) as { state?: unknown } | undefined)?.state;

/** A created label under both lenses and landed merges of #7 and #8, for the
 *  written checkout and for another one. */
function seedRecords(client: QueryClient) {
  for (const repo of [REPO, SIBLING]) {
    for (const lens of LENSES)
      markLabelCreated(client, LabelsKey(repo, lens), lbl(`made-${lens}`));
    for (const number of [7, 8]) {
      client.setQueryData(DetailsKey(repo, number), details("OPEN", number));
      markMergeLanded(client, repo, "origin", number);
    }
  }
}

const fetchLabels = (client: QueryClient, repo: string, lens: RemoteLens) =>
  act(() =>
    client.fetchQuery({ ...repoLabelsOptions(repo, lens), staleTime: 0 }),
  );
const fetchDetails = (client: QueryClient, repo: string) =>
  act(() =>
    client.fetchQuery({ ...prDetailsOptions(repo, 7, "origin"), staleTime: 0 }),
  );

type Write = "set url" | "add" | "remove" | "fork";

function useWrites() {
  return {
    "set url": useSetRemoteUrl(REPO),
    add: useAddRemote(REPO),
    remove: useRemoveRemote(REPO),
    fork: useForkRepo(REPO),
  };
}

function mountWrites(client: QueryClient) {
  return renderHook(useWrites, { wrapper: wrapper(client) });
}

type Writes = ReturnType<typeof useWrites>;

const START: Record<Write, (writes: Writes) => Promise<unknown>> = {
  "set url": (w) => w["set url"].mutateAsync({ name: "origin", url: "u" }),
  add: (w) => w.add.mutateAsync({ name: "upstream", url: "u" }),
  remove: (w) => w.remove.mutateAsync({ name: "upstream" }),
  fork: (w) => w.fork.mutateAsync(false),
};

/** Runs one remote write through its real hook and waits for its settle. */
async function runWrite(
  hook: ReturnType<typeof mountWrites>,
  write: Write,
): Promise<unknown> {
  let error: unknown;
  await act(async () => {
    await START[write](hook.result.current).catch((e: unknown) => {
      error = e;
    });
  });
  await flush();
  return error;
}

const WRITES: Write[] = ["set url", "add", "remove", "fork"];
const ROWS = WRITES.flatMap((write) =>
  (["lands", "is refused"] as const).map((outcome) => [write, outcome]),
) as [Write, "lands" | "is refused"][];

describe("an in-app remote write ends the checkout's read overlays", () => {
  it.each(ROWS)(
    "after a %s that %s, the checkout's reads stand as answered and another checkout keeps its records",
    async (write, outcome) => {
      const refusal = { kind: "git", message: "refused" };
      for (const fn of [gitRemoteSetUrl, gitRemoteAdd, gitRemoteRemove])
        if (outcome === "lands")
          vi.mocked(fn).mockResolvedValue(undefined as never);
        else vi.mocked(fn).mockRejectedValue(refusal);
      if (outcome === "lands") vi.mocked(ghRepoFork).mockResolvedValue("");
      else vi.mocked(ghRepoFork).mockRejectedValue(refusal);
      const client = newClient();
      seedRecords(client);
      const hook = mountWrites(client);
      const error = await runWrite(hook, write);
      expect(error, "the write settled as staged").toEqual(
        outcome === "lands" ? undefined : refusal,
      );
      expect(remoteEpochOf(client, REPO), "its start and its settle").toBe(2);
      expect(remoteEpochOf(client, SIBLING)).toBe(0);
      for (const lens of LENSES) {
        expect(
          names(await fetchLabels(client, REPO, lens)),
          `${lens}: no created label is appended`,
        ).toEqual(["bug"]);
        expect(
          names(await fetchLabels(client, SIBLING, lens)),
          `${lens}: the other checkout keeps its record`,
        ).toEqual(["bug", `made-${lens}`]);
      }
      await fetchDetails(client, REPO);
      expect(stateOf(client, DetailsKey(REPO)), "a read of OPEN stays").toBe(
        "OPEN",
      );
      act(() => {
        client.setQueryData(DetailsKey(REPO, 8), details("OPEN", 8));
      });
      expect(
        stateOf(client, DetailsKey(REPO, 8)),
        "a write of OPEN on a formerly marked key is not patched",
      ).toBe("OPEN");
      await fetchDetails(client, SIBLING);
      expect(stateOf(client, DetailsKey(SIBLING))).toBe("MERGED");
      act(() => {
        client.setQueryData(DetailsKey(SIBLING, 8), details("OPEN", 8));
      });
      expect(stateOf(client, DetailsKey(SIBLING, 8))).toBe("MERGED");
    },
  );
});

describe("a label create settling after an in-app remote change", () => {
  function mountCreate(client: QueryClient) {
    return renderHook(
      () => ({
        create: useCreateLabel(REPO, "origin"),
        set: useSetRemoteUrl(REPO),
      }),
      { wrapper: wrapper(client) },
    );
  }

  const onLabelsKey = (filters: { exact?: boolean; queryKey?: unknown } = {}) =>
    filters.exact === true &&
    JSON.stringify(filters.queryKey) === JSON.stringify(LabelsKey(REPO));
  const exactRereads = (spy: MockInstance<QueryClient["invalidateQueries"]>) =>
    spy.mock.calls.filter(([filters]) => onLabelsKey(filters)).length;
  /** The create records its label right before it cancels the labels read, with
   *  no branch between, so a success that cancelled nothing recorded nothing.
   *  Readable while a remote write runs, when a labels read is refused. */
  const recordCancels = (spy: MockInstance<QueryClient["cancelQueries"]>) =>
    spy.mock.calls.filter(([filters]) => onLabelsKey(filters)).length;

  it.each([
    ["a cached list", true],
    ["no cached list", false],
  ])(
    "with %s, writes nothing, records nothing and re-reads the list once",
    async (_shape, cached) => {
      vi.mocked(gitRemoteSetUrl).mockResolvedValue(undefined as never);
      const run = deferred<RepoLabel>();
      vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
      const client = newClient();
      if (cached) client.setQueryData(LabelsKey(REPO), [lbl("bug")]);
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const hook = mountCreate(client);
      let created = false;
      await act(async () => {
        void hook.result.current.create
          .mutateAsync({
            name: "needs",
            color: "6e7781",
            description: null,
            epoch: remoteEpochOf(client, REPO),
          })
          .then(() => {
            created = true;
          });
      });
      await flush(10);
      await act(async () => {
        await hook.result.current.set.mutateAsync({ name: "origin", url: "u" });
      });
      await act(async () => run.resolve(lbl("needs")));
      await flush();
      expect(created).toBe(true);
      expect(
        client.getQueryData<RepoLabel[]>(LabelsKey(REPO)),
        "the write's settle dropped the list and nothing is written into it",
      ).toBeUndefined();
      expect(exactRereads(invalidate)).toBe(1);
      expect(
        names(await fetchLabels(client, REPO, "origin")),
        "nothing was recorded for the overlay",
      ).toEqual(["bug"]);
    },
  );

  it.each(WRITES)(
    "a create settling while a %s is still running writes and records nothing",
    async (write) => {
      const held = deferred<never>();
      for (const fn of [gitRemoteSetUrl, gitRemoteAdd, gitRemoteRemove])
        vi.mocked(fn).mockReturnValue(held.promise);
      vi.mocked(ghRepoFork).mockReturnValue(held.promise);
      const run = deferred<RepoLabel>();
      vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
      const client = newClient();
      client.setQueryData(LabelsKey(REPO), [lbl("bug")]);
      const cancels = vi.spyOn(client, "cancelQueries");
      const hook = renderHook(
        () => ({
          create: useCreateLabel(REPO, "origin"),
          writes: useWrites(),
        }),
        { wrapper: wrapper(client) },
      );
      await act(async () => {
        void hook.result.current.create.mutateAsync({
          name: "needs",
          color: "6e7781",
          description: null,
          epoch: remoteEpochOf(client, REPO),
        });
      });
      let settled: Promise<unknown> = Promise.resolve();
      await act(async () => {
        settled = START[write](hook.result.current.writes).catch(() => null);
      });
      await flush(10);
      await act(async () => run.resolve(lbl("needs")));
      await flush(10);
      expect(
        names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))),
        "nothing is written into the list while the write runs",
      ).toEqual(["bug"]);
      expect(recordCancels(cancels), "nothing was recorded").toBe(0);
      await act(async () => {
        held.resolve(undefined as never);
        await settled;
      });
      await flush();
      expect(
        client.getQueryData<RepoLabel[]>(LabelsKey(REPO)),
        "the write's settle dropped the list",
      ).toBeUndefined();
    },
  );

  it("a create started while a write runs is refused unsent, records nothing and re-reads nothing", async () => {
    const held = deferred<never>();
    vi.mocked(gitRemoteSetUrl).mockReturnValue(held.promise);
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    const client = newClient();
    client.setQueryData(LabelsKey(REPO), [lbl("bug")]);
    const cancels = vi.spyOn(client, "cancelQueries");
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const hook = mountCreate(client);
    let settled: Promise<unknown> = Promise.resolve();
    await act(async () => {
      settled = hook.result.current.set
        .mutateAsync({ name: "origin", url: "u" })
        .catch(() => null);
    });
    await flush(10);
    let refusal: unknown = null;
    await act(async () => {
      await hook.result.current.create
        .mutateAsync({
          name: "needs",
          color: "6e7781",
          description: null,
          epoch: remoteEpochOf(client, REPO),
        })
        .catch((e: unknown) => {
          refusal = e;
        });
    });
    await flush(10);
    expect((refusal as Error | null)?.message).toBe(
      LABEL_CREATE_REMOTE_CHANGED,
    );
    expect(forgeCreateLabel, "the forge is never asked").not.toHaveBeenCalled();
    expect(exactRereads(invalidate), "nothing was sent to re-read").toBe(0);
    expect(forgeRepoLabels, "no labels read ran").not.toHaveBeenCalled();
    expect(
      names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))),
      "nothing is written into the list while the write runs",
    ).toEqual(["bug"]);
    expect(recordCancels(cancels), "nothing was recorded").toBe(0);
    await act(async () => {
      held.resolve(undefined as never);
      await settled;
    });
    await flush();
  });

  it("a change landing during the cancel's await writes nothing and re-reads the list once", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    const client = newClient();
    client.setQueryData(LabelsKey(REPO), [lbl("bug")]);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const cancel = client.cancelQueries.bind(client);
    vi.spyOn(client, "cancelQueries").mockImplementation((...args) => {
      beginRemoteWrite(client, REPO)();
      return cancel(...args);
    });
    const hook = mountCreate(client);
    await act(async () => {
      await hook.result.current.create.mutateAsync({
        name: "needs",
        color: "6e7781",
        description: null,
        epoch: remoteEpochOf(client, REPO),
      });
    });
    await flush();
    expect(
      names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))),
      "nothing is written into the labels entry",
    ).toEqual(["bug"]);
    expect(exactRereads(invalidate)).toBe(1);
    expect(names(await fetchLabels(client, REPO, "origin"))).toEqual(["bug"]);
  });

  it("with no remote change, the create still writes and records the label", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    const client = newClient();
    client.setQueryData(LabelsKey(REPO), [lbl("bug")]);
    const hook = mountCreate(client);
    await act(async () => {
      await hook.result.current.create.mutateAsync({
        name: "needs",
        color: "6e7781",
        description: null,
        epoch: remoteEpochOf(client, REPO),
      });
    });
    await flush();
    expect(names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO)))).toEqual([
      "bug",
      "needs",
    ]);
    expect(names(await fetchLabels(client, REPO, "origin"))).toEqual([
      "bug",
      "needs",
    ]);
  });
});

describe("a remote write's settle drops the checkout's labels lists", () => {
  const CASES = WRITES.flatMap((write) =>
    (["answers", "fails"] as const).map((read) => [write, read]),
  ) as [Write, "answers" | "fails"][];

  it.each(CASES)(
    "after a %s, no old-remote label shows again, and the replacement read that %s decides the list",
    async (write, read) => {
      for (const fn of [gitRemoteSetUrl, gitRemoteAdd, gitRemoteRemove])
        vi.mocked(fn).mockResolvedValue(undefined as never);
      vi.mocked(ghRepoFork).mockResolvedValue("");
      vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("made"));
      let answer!: {
        resolve: (labels: RepoLabel[]) => void;
        reject: (e: unknown) => void;
      };
      const replacement = new Promise<RepoLabel[]>((resolve, reject) => {
        answer = { resolve, reject };
      });
      vi.mocked(forgeRepoLabels).mockReturnValue(replacement);
      const client = newClient();
      for (const lens of LENSES)
        client.setQueryData(LabelsKey(REPO, lens), [lbl("old")]);
      client.setQueryData(LabelsKey(SIBLING), [lbl("old")]);
      const hook = renderHook(
        () => ({
          labels: useRepoLabels(REPO, true, "origin"),
          create: useCreateLabel(REPO, "origin"),
          writes: useWrites(),
        }),
        { wrapper: wrapper(client) },
      );
      expect(names(hook.result.current.labels.data)).toEqual(["old"]);
      await act(async () => {
        await START[write](hook.result.current.writes);
      });
      const seen: (string[] | undefined)[] = [
        names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))),
      ];
      const unsubscribe = client.getQueryCache().subscribe(() => {
        seen.push(names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))));
      });
      await flush(10);
      expect(
        entryOf(client, LabelsKey(REPO, "upstream")),
        "an unobserved lens's entry is removed",
      ).toBeUndefined();
      expect(
        entryOf(client, LabelsKey(REPO))?.state.data,
        "the observed entry is kept, its old list dropped",
      ).toBeUndefined();
      expect(entryOf(client, LabelsKey(REPO))).toBeDefined();
      expect(
        names(client.getQueryData<RepoLabel[]>(LabelsKey(SIBLING))),
        "another checkout keeps its list",
      ).toEqual(["old"]);
      await act(async () => {
        await hook.result.current.create.mutateAsync({
          name: "made",
          color: "6e7781",
          description: null,
          epoch: remoteEpochOf(client, REPO),
        });
      });
      await flush(10);
      await act(async () => {
        if (read === "answers") answer.resolve([lbl("new")]);
        else answer.reject({ kind: "gh", message: "down" });
      });
      await flush();
      if (read === "fails") {
        const failed = client.getQueryState(LabelsKey(REPO));
        expect(failed?.data, "the failed read leaves no list").toBeUndefined();
        expect(failed?.status).toBe("error");
        vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("new")]);
        await act(async () => {
          await client.refetchQueries({ queryKey: LabelsKey(REPO) });
        });
      }
      expect(
        names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))),
        "the new remote's list plus the created label",
      ).toEqual(["new", "made"]);
      unsubscribe();
      expect(
        seen.filter((list) => list?.includes("old")),
        "the old remote's list never shows after the write",
      ).toEqual([]);
    },
  );

  it.each(WRITES)(
    "a refused %s drops the old lists too, as it may have changed the remote",
    async (write) => {
      const refusal = { kind: "git", message: "refused" };
      for (const fn of [gitRemoteSetUrl, gitRemoteAdd, gitRemoteRemove])
        vi.mocked(fn).mockRejectedValue(refusal);
      vi.mocked(ghRepoFork).mockRejectedValue(refusal);
      vi.mocked(forgeRepoLabels).mockReturnValue(new Promise(() => undefined));
      const client = newClient();
      for (const lens of LENSES)
        client.setQueryData(LabelsKey(REPO, lens), [lbl("old")]);
      const hook = renderHook(
        () => ({
          labels: useRepoLabels(REPO, true, "origin"),
          writes: useWrites(),
        }),
        { wrapper: wrapper(client) },
      );
      expect(names(hook.result.current.labels.data)).toEqual(["old"]);
      let error: unknown;
      await act(async () => {
        await START[write](hook.result.current.writes).catch((e: unknown) => {
          error = e;
        });
      });
      await flush(10);
      expect(error).toEqual(refusal);
      expect(
        client.getQueryData(LabelsKey(REPO)),
        "the observed list is dropped",
      ).toBeUndefined();
      expect(
        entryOf(client, LabelsKey(REPO, "upstream")),
        "the unobserved entry is removed",
      ).toBeUndefined();
    },
  );
});

describe("a remote write's settle drops every checkout's by-branch pull request lookups", () => {
  const lookupKey = (repo: string, lens: RemoteLens, branch: string) =>
    ["repo", repo, "prs", lens, branch] as const;
  const row = (number: number) => ({ number }) as PrInfo;

  it.each(ROWS)(
    "after a %s that %s, the old remote's rows are gone, a sibling checkout's too, and a failed replacement read brings none back",
    async (write, outcome) => {
      const refusal = { kind: "git", message: "refused" };
      for (const fn of [gitRemoteSetUrl, gitRemoteAdd, gitRemoteRemove])
        if (outcome === "lands")
          vi.mocked(fn).mockResolvedValue(undefined as never);
        else vi.mocked(fn).mockRejectedValue(refusal);
      if (outcome === "lands") vi.mocked(ghRepoFork).mockResolvedValue("");
      else vi.mocked(ghRepoFork).mockRejectedValue(refusal);
      let fail: (e: unknown) => void = () => undefined;
      vi.mocked(forgePrsForBranch).mockReturnValue(
        new Promise((_, reject) => {
          fail = reject;
        }),
      );
      const client = newClient();
      const observed = lookupKey(REPO, "origin", "feat");
      const others = [
        lookupKey(REPO, "origin", "other"),
        lookupKey(REPO, "upstream", "feat"),
        lookupKey(SIBLING, "origin", "feat"),
      ];
      for (const key of [observed, ...others])
        client.setQueryData(key, [row(847)]);
      client.setQueryData(LabelsKey(SIBLING), [lbl("old")]);
      const hook = renderHook(
        () => ({
          lookup: usePrsForBranch(REPO, "feat", true, "origin"),
          writes: useWrites(),
        }),
        { wrapper: wrapper(client) },
      );
      expect(hook.result.current.lookup.data).toHaveLength(1);
      await act(async () => {
        await START[write](hook.result.current.writes).catch(() => undefined);
      });
      await flush(10);
      expect(hook.result.current.lookup.data).toBeUndefined();
      for (const key of others)
        expect(entryOf(client, key), "unobserved: removed").toBeUndefined();
      expect(
        names(client.getQueryData<RepoLabel[]>(LabelsKey(SIBLING))),
        "another checkout keeps its labels",
      ).toEqual(["old"]);
      await act(async () => fail({ kind: "gh", message: "down" }));
      await flush();
      expect(client.getQueryState(observed)?.status).toBe("error");
      expect(hook.result.current.lookup.data).toBeUndefined();
    },
  );
});

describe("a labels read that an in-app remote write crosses", () => {
  function mountReader(client: QueryClient) {
    return renderHook(
      () => ({
        labels: useRepoLabels(REPO, true, "origin"),
        set: useSetRemoteUrl(REPO),
      }),
      { wrapper: wrapper(client) },
    );
  }

  it("an old-remote answer arriving in the same turn as the settle never lands", async () => {
    const write = deferred<never>();
    vi.mocked(gitRemoteSetUrl).mockReturnValue(write.promise);
    const first = deferred<RepoLabel[]>();
    vi.mocked(forgeRepoLabels)
      .mockReturnValueOnce(first.promise)
      .mockReturnValue(new Promise(() => undefined));
    const client = newClient();
    const hook = mountReader(client);
    await flush(10);
    expect(forgeRepoLabels).toHaveBeenCalledTimes(1);
    let settled: Promise<unknown> = Promise.resolve();
    await act(async () => {
      settled = hook.result.current.set
        .mutateAsync({ name: "origin", url: "u" })
        .catch(() => null);
    });
    await flush(10);
    const seen: (string[] | undefined)[] = [];
    const unsubscribe = client.getQueryCache().subscribe(() => {
      seen.push(names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))));
    });
    await act(async () => {
      first.resolve([lbl("old")]);
      write.resolve(undefined as never);
      await settled;
    });
    await flush();
    unsubscribe();
    expect(
      seen.filter((list) => list?.includes("old")),
      "the old remote's answer never lands",
    ).toEqual([]);
    expect(client.getQueryData(LabelsKey(REPO))).toBeUndefined();
    expect(
      forgeRepoLabels,
      "the settle re-reads the list",
    ).toHaveBeenCalledTimes(2);
  });

  it("an answer to a read started while the write runs never lands", async () => {
    const write = deferred<never>();
    vi.mocked(gitRemoteSetUrl).mockReturnValue(write.promise);
    vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("old")]);
    const client = newClient();
    const hook = renderHook(() => useSetRemoteUrl(REPO), {
      wrapper: wrapper(client),
    });
    let settled: Promise<unknown> = Promise.resolve();
    await act(async () => {
      settled = hook.result.current
        .mutateAsync({ name: "origin", url: "u" })
        .catch(() => null);
    });
    await flush(10);
    const read = await act(() =>
      client
        .fetchQuery({ ...repoLabelsOptions(REPO, "origin"), staleTime: 0 })
        .then(
          () => "landed",
          (e: unknown) => (e instanceof Error ? e.message : String(e)),
        ),
    );
    expect(read).toBe(LABELS_READ_CROSSED_REMOTE_WRITE);
    expect(
      client.getQueryData(LabelsKey(REPO)),
      "nothing lands while the write runs",
    ).toBeUndefined();
    await act(async () => {
      write.resolve(undefined as never);
      await settled;
    });
    await flush();
    vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("new")]);
    expect(names(await fetchLabels(client, REPO, "origin"))).toEqual(["new"]);
  });
});
