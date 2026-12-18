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
import {
  forgeCreateLabel,
  forgePrView,
  forgeRepoLabels,
  ghRepoFork,
  gitRemoteAdd,
  gitRemoteRemove,
  gitRemoteSetUrl,
} from "@/lib/git/api";
import {
  markLabelCreated,
  markMergeLanded,
  noteRemoteChanged,
  prDetailsOptions,
  remoteEpochOf,
  repoLabelsOptions,
  useAddRemote,
  useCreateLabel,
  useForkRepo,
  useRemoveRemote,
  useSetRemoteUrl,
} from "@/lib/git/queries";
import type { PrDetails, RemoteLens, RepoLabel } from "@/lib/git/types";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeCreateLabel: vi.fn(),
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

  const exactRereads = (spy: MockInstance<QueryClient["invalidateQueries"]>) =>
    spy.mock.calls.filter(
      ([filters]) =>
        filters?.exact === true &&
        JSON.stringify(filters.queryKey) === JSON.stringify(LabelsKey(REPO)),
    ).length;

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
          .mutateAsync({ name: "needs", color: "6e7781", description: null })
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
        names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))),
        "nothing is written into the labels entry",
      ).toEqual(cached ? ["bug"] : undefined);
      expect(exactRereads(invalidate)).toBe(1);
      expect(
        names(await fetchLabels(client, REPO, "origin")),
        "nothing was recorded for the overlay",
      ).toEqual(["bug"]);
    },
  );

  it.each(WRITES)(
    "a create settling while a %s is still running leaves no label once the write settles",
    async (write) => {
      const held = deferred<never>();
      for (const fn of [gitRemoteSetUrl, gitRemoteAdd, gitRemoteRemove])
        vi.mocked(fn).mockReturnValue(held.promise);
      vi.mocked(ghRepoFork).mockReturnValue(held.promise);
      const run = deferred<RepoLabel>();
      vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
      const client = newClient();
      client.setQueryData(LabelsKey(REPO), [lbl("bug")]);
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
        });
      });
      let settled: Promise<unknown> = Promise.resolve();
      await act(async () => {
        settled = START[write](hook.result.current.writes).catch(() => null);
      });
      await flush(10);
      await act(async () => run.resolve(lbl("needs")));
      await flush(10);
      await act(async () => {
        held.resolve(undefined as never);
        await settled;
      });
      await flush();
      expect(
        names(client.getQueryData<RepoLabel[]>(LabelsKey(REPO))),
        "nothing is written into the labels entry",
      ).toEqual(["bug"]);
      expect(
        names(await fetchLabels(client, REPO, "origin")),
        "nothing was recorded for the overlay",
      ).toEqual(["bug"]);
    },
  );

  it("a change landing during the cancel's await writes nothing and re-reads the list once", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    const client = newClient();
    client.setQueryData(LabelsKey(REPO), [lbl("bug")]);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const cancel = client.cancelQueries.bind(client);
    vi.spyOn(client, "cancelQueries").mockImplementation((...args) => {
      noteRemoteChanged(client, REPO);
      return cancel(...args);
    });
    const hook = mountCreate(client);
    await act(async () => {
      await hook.result.current.create.mutateAsync({
        name: "needs",
        color: "6e7781",
        description: null,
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
