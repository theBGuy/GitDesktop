import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgeStatus, gitRemotes } from "@/lib/git/api";
import {
  forgeStatusOptions,
  remotesOptions,
  useForgeStatus,
} from "@/lib/git/queries";
import type { ForgeStatus, RemoteLens } from "@/lib/git/types";
import {
  applyRepoLens,
  cachedLensGone,
  cachedLensInputsComplete,
  cachedLensVerdict,
  cachedRepoLens,
  clearRepoLensCache,
  lensKey,
  refreshUpstreamLens,
  upstreamLensGap,
  useLensState,
  useRepoLensRaw,
  useUpstreamRemoteGone,
} from "@/lib/repo-lens/queries";
import { loadRepoLens } from "@/lib/repo-lens/store";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { useUiStore } from "@/lib/stores/ui";

// The hook's three reads refetch past their staleTime; a fetch that never
// settles keeps each seeded value in place, so the hook reads only the seeds.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  gitRemotes: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(() => new Promise(() => undefined)),
}));

const REPO = "C:/repos/fork";

type Seed = {
  forge?: Partial<ForgeStatus>;
  remotes?: string[];
  raw?: RemoteLens;
};

const FORK: Seed = {
  forge: { provider: "github", authenticated: true },
  remotes: ["origin", "upstream"],
  raw: "upstream",
};

const CASES: [name: string, seed: Seed, lens: RemoteLens][] = [
  ["a signed-in GitHub fork on the upstream lens", FORK, "upstream"],
  [
    "signed out",
    { ...FORK, forge: { provider: "github", authenticated: false } },
    "origin",
  ],
  ["no upstream remote", { ...FORK, remotes: ["origin"] }, "origin"],
  [
    "a GitLab provider",
    { ...FORK, forge: { provider: "gitlab", authenticated: true } },
    "origin",
  ],
  ["the stored lens is origin", { ...FORK, raw: "origin" }, "origin"],
  ["every cache cold", {}, "origin"],
];

function seeded(seed: Seed) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (seed.forge)
    client.setQueryData(["repo", REPO, "forge-status"], seed.forge);
  if (seed.remotes)
    client.setQueryData(remotesOptions(REPO).queryKey, seed.remotes);
  if (seed.raw) client.setQueryData(lensKey(REPO), seed.raw);
  return client;
}

describe("cachedLensInputsComplete", () => {
  it("is complete once all three inputs have answered", () => {
    expect(cachedLensInputsComplete(seeded(FORK), REPO)).toBe(true);
  });

  it.each([
    ["the forge status", { ...FORK, forge: undefined }],
    ["the remotes", { ...FORK, remotes: undefined }],
    ["the stored lens", { ...FORK, raw: undefined }],
    ["every input", {}],
  ] as [string, Seed][])("is incomplete without %s", (_name, seed) => {
    expect(cachedLensInputsComplete(seeded(seed), REPO)).toBe(false);
  });
});

describe("cachedRepoLens", () => {
  it.each(CASES)("reads %s", (_name, seed, lens) => {
    expect(cachedRepoLens(seeded(seed), REPO)).toBe(lens);
  });

  it.each(CASES)("agrees with useLensState: %s", (_name, seed, lens) => {
    const client = seeded(seed);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useLensState(REPO), { wrapper });
    expect(result.current.lens).toBe(lens);
    expect(cachedRepoLens(client, REPO)).toBe(result.current.lens);
  });
});

describe("cachedLensVerdict", () => {
  it.each(CASES.filter(([, seed]) => seed.forge && seed.remotes && seed.raw))(
    "with every input cached, agrees with cachedRepoLens: %s",
    (_name, seed, lens) => {
      const client = seeded(seed);
      expect(cachedLensInputsComplete(client, REPO)).toBe(true);
      expect(cachedLensVerdict(client, REPO)).toBe(lens);
      expect(cachedRepoLens(client, REPO)).toBe(lens);
    },
  );

  it("answers null with nothing cached", () => {
    expect(cachedLensVerdict(seeded({}), REPO)).toBeNull();
  });

  it.each([
    ["nothing else", { raw: "origin" }],
    ["only the forge status", { forge: FORK.forge, raw: "origin" }],
    ["only the remotes list", { remotes: FORK.remotes, raw: "origin" }],
  ] as [string, Seed][])(
    "answers a cached Fork choice with %s cached",
    (_name, seed) => {
      expect(cachedLensVerdict(seeded(seed), REPO)).toBe("origin");
    },
  );

  it.each([
    ["nothing else", { raw: "upstream" }],
    [
      "only a gate-passing forge status",
      { forge: FORK.forge, raw: "upstream" },
    ],
    [
      "only a remotes list holding upstream",
      { remotes: ["origin", "upstream"], raw: "upstream" },
    ],
    [
      "only a remotes list without upstream",
      { remotes: ["origin"], raw: "upstream" },
    ],
  ] as [string, Seed][])(
    "answers null for a cached Upstream choice with %s cached",
    (_name, seed) => {
      expect(cachedLensVerdict(seeded(seed), REPO)).toBeNull();
    },
  );

  it("answers null with both gate inputs cached and no stored choice", () => {
    expect(
      cachedLensVerdict(seeded({ ...FORK, raw: undefined }), REPO),
    ).toBeNull();
  });
});

function withClient(client: QueryClient) {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("upstreamLensGap", () => {
  it.each([
    ["a signed-in GitHub fork", FORK, null],
    ["a fork whose stored lens is origin", { ...FORK, raw: "origin" }, null],
    ["no upstream remote", { ...FORK, remotes: ["origin"] }, "noRemote"],
    ["no upstream remote, forge unread", { remotes: [] }, "noRemote"],
    [
      "signed out",
      { ...FORK, forge: { provider: "github", authenticated: false } },
      "unconfirmed",
    ],
    [
      "no provider, signed out",
      { ...FORK, forge: { provider: null, authenticated: false } },
      "unconfirmed",
    ],
    [
      "gh missing",
      {
        ...FORK,
        forge: { provider: null, installed: false, authenticated: false },
      },
      "unconfirmed",
    ],
    [
      "a rate-limited lookup",
      {
        ...FORK,
        forge: {
          provider: null,
          authenticated: true,
          probeError: "rateLimited",
        },
      },
      "rateLimited",
    ],
    [
      "a GitLab provider",
      { ...FORK, forge: { provider: "gitlab", authenticated: true } },
      "notGitHub",
    ],
    ["the forge status unread", { ...FORK, forge: undefined }, "unread"],
    ["the remotes unread", { ...FORK, remotes: undefined }, "unread"],
    ["every cache cold", {}, "unread"],
  ] as [string, Seed, ReturnType<typeof upstreamLensGap>][])(
    "reads %s, as the view under upstream does",
    (_name, seed, gap) => {
      const client = seeded(seed);
      expect(upstreamLensGap(client, REPO)).toBe(gap);
      client.setQueryData(lensKey(REPO), "upstream");
      expect(cachedRepoLens(client, REPO)).toBe(
        gap === null ? "upstream" : "origin",
      );
    },
  );
});

describe("refreshUpstreamLens", () => {
  const PASSING = FORK.forge as ForgeStatus;
  const statusEntry = (client: QueryClient) =>
    client
      .getQueryCache()
      .find({ queryKey: forgeStatusOptions(REPO).queryKey, exact: true });
  beforeEach(() => {
    vi.mocked(forgeStatus).mockClear();
    vi.mocked(gitRemotes).mockClear();
  });

  it("re-reads the remotes, and a passing forge status not at all", async () => {
    const client = seeded(FORK);
    vi.mocked(gitRemotes).mockResolvedValueOnce(["origin"]);
    await refreshUpstreamLens(client, REPO);
    expect(forgeStatus).not.toHaveBeenCalled();
    expect(upstreamLensGap(client, REPO)).toBe("noRemote");
  });

  it.each([
    ["missing", { ...FORK, forge: undefined }],
    [
      "signed out",
      { ...FORK, forge: { provider: "github", authenticated: false } },
    ],
  ] as [string, Seed][])(
    "reads the forge status when the cached one is %s",
    async (_name, seed) => {
      const client = seeded(seed);
      vi.mocked(gitRemotes).mockResolvedValueOnce(["origin", "upstream"]);
      vi.mocked(forgeStatus).mockResolvedValueOnce(PASSING);
      await refreshUpstreamLens(client, REPO);
      expect(upstreamLensGap(client, REPO)).toBeNull();
    },
  );

  it("rejects when a read it needs fails", async () => {
    const failed = new Error("no answer");
    vi.mocked(gitRemotes).mockRejectedValueOnce(failed);
    await expect(refreshUpstreamLens(seeded(FORK), REPO)).rejects.toBe(failed);
    vi.mocked(gitRemotes).mockResolvedValueOnce(["origin", "upstream"]);
    vi.mocked(forgeStatus).mockRejectedValueOnce(failed);
    await expect(refreshUpstreamLens(seeded({}), REPO)).rejects.toBe(failed);
  });

  it("needs no forge answer once the remote is gone", async () => {
    const client = seeded({});
    let fail: (e: Error) => void = () => undefined;
    vi.mocked(gitRemotes).mockResolvedValueOnce(["origin"]);
    vi.mocked(forgeStatus).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    await expect(refreshUpstreamLens(client, REPO)).resolves.toBeUndefined();
    expect(upstreamLensGap(client, REPO)).toBe("noRemote");
    // Its later failure leaves nothing behind either.
    expect(statusEntry(client)).toBeDefined();
    fail(new Error("offline"));
    await waitFor(() => expect(statusEntry(client)).toBeUndefined());
  });

  it("drops a failed status with no data, for the next visit to ask again", async () => {
    const client = seeded({});
    vi.mocked(gitRemotes).mockResolvedValueOnce(["origin", "upstream"]);
    vi.mocked(forgeStatus).mockRejectedValueOnce(new Error("offline"));
    await expect(refreshUpstreamLens(client, REPO)).rejects.toThrow("offline");
    expect(statusEntry(client)).toBeUndefined();
  });

  it("keeps a failed status that has data", async () => {
    const signedOut = { provider: "github", authenticated: false } as const;
    const client = seeded({ ...FORK, forge: signedOut });
    vi.mocked(gitRemotes).mockResolvedValueOnce(["origin", "upstream"]);
    vi.mocked(forgeStatus).mockRejectedValueOnce(new Error("offline"));
    await expect(refreshUpstreamLens(client, REPO)).rejects.toThrow("offline");
    expect(statusEntry(client)?.state.data).toEqual(signedOut);
  });

  it("keeps a failed status a mounted view observes", async () => {
    const client = seeded({});
    vi.mocked(forgeStatus).mockRejectedValue(new Error("offline"));
    const { result, unmount } = renderHook(() => useForgeStatus(REPO), {
      wrapper: withClient(client),
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    vi.mocked(gitRemotes).mockResolvedValueOnce(["origin", "upstream"]);
    await act(async () => {
      await expect(refreshUpstreamLens(client, REPO)).rejects.toThrow(
        "offline",
      );
    });
    expect(statusEntry(client)?.state.status).toBe("error");
    unmount();
    vi.mocked(forgeStatus).mockImplementation(
      () => new Promise(() => undefined),
    );
  });
});

describe("a lens write over the stored lens still being read", () => {
  /** The stored lens read as it is by a mounted view, held open; `answer` settles
   *  the read with what the store holds. */
  function heldRead(cached?: RemoteLens) {
    let answer!: (lens: RemoteLens) => void;
    vi.mocked(loadRepoLens).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const client = seeded({ raw: cached });
    const view = renderHook(() => useRepoLensRaw(REPO), {
      wrapper: withClient(client),
    });
    return {
      client,
      view,
      answer: (lens: RemoteLens) =>
        act(async () => {
          answer(lens);
          // The second turn is the observer's own notification.
          await new Promise((r) => setTimeout(r, 0));
          await new Promise((r) => setTimeout(r, 0));
        }),
    };
  }
  const apply = (client: QueryClient, lens: RemoteLens) =>
    act(() =>
      applyRepoLens(client, REPO, lens, {
        clearSelections: false,
        persist: false,
      }),
    );
  beforeEach(() => {
    vi.mocked(loadRepoLens).mockClear();
  });

  it.each<[RemoteLens, RemoteLens]>([
    ["origin", "upstream"],
    ["upstream", "origin"],
  ])("a stored %s never lands on an applied %s", async (stored, applied) => {
    const { client, view, answer } = heldRead();
    expect(loadRepoLens).toHaveBeenCalledTimes(1);
    apply(client, applied);
    expect(client.getQueryData(lensKey(REPO))).toBe(applied);
    await answer(stored);
    expect(client.getQueryData(lensKey(REPO))).toBe(applied);
    expect(view.result.current).toMatchObject({
      data: applied,
      status: "success",
      fetchStatus: "idle",
      error: null,
    });
    expect(loadRepoLens).toHaveBeenCalledTimes(1);
  });

  it("nor on a re-read of the lens already cached", async () => {
    const { client, view, answer } = heldRead("upstream");
    act(() => void view.result.current.refetch());
    expect(loadRepoLens).toHaveBeenCalledTimes(1);
    apply(client, "upstream");
    await answer("origin");
    expect(client.getQueryData(lensKey(REPO))).toBe("upstream");
    expect(view.result.current).toMatchObject({
      data: "upstream",
      error: null,
    });
  });

  it("a stored upstream never comes back over a cleared lens", async () => {
    const { client, view, answer } = heldRead();
    act(() => clearRepoLensCache(client, REPO));
    await answer("upstream");
    expect(client.getQueryData(lensKey(REPO))).toBe("origin");
    expect(view.result.current).toMatchObject({ data: "origin", error: null });
  });
});

describe("the conversation lists' offsets under an applied lens", () => {
  const SAVED = { pulls: 1500, issues: 900, history: 700 };
  const apply = (raw: RemoteLens | undefined, lens: RemoteLens, repo = REPO) =>
    applyRepoLens(seeded({ raw }), repo, lens, {
      clearSelections: false,
      persist: false,
    });
  const saved = () => useUiStore.getState().listScroll;
  beforeEach(() => {
    __resetListScrollForTests();
    useUiStore.setState(useUiStore.getInitialState(), true);
    useUiStore.setState({ view: "repo", repoPath: REPO, listScroll: SAVED });
  });
  afterEach(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetListScrollForTests();
  });

  it.each<[string, RemoteLens | undefined, RemoteLens]>([
    ["upstream over origin", "origin", "upstream"],
    ["origin over upstream", "upstream", "origin"],
    ["upstream over a lens not read yet", undefined, "upstream"],
  ])("are the top for %s", (_, raw, lens) => {
    apply(raw, lens);
    expect(saved()).toEqual({ pulls: 0, issues: 0, history: 700 });
  });

  it("are the top for a lens applied while Settings is open", () => {
    useUiStore.setState({ view: "settings" });
    apply("origin", "upstream");
    expect(saved()).toEqual({ pulls: 0, issues: 0, history: 700 });
  });

  it.each<[string, RemoteLens | undefined, RemoteLens]>([
    ["the lens shown", "upstream", "upstream"],
    ["origin, shown until the lens is read", undefined, "origin"],
  ])("stay for %s", (_, raw, lens) => {
    apply(raw, lens);
    expect(saved()).toBe(SAVED);
  });

  it("are the top once a cached upstream is cleared", () => {
    clearRepoLensCache(seeded({ raw: "upstream" }), REPO);
    expect(saved()).toEqual({ pulls: 0, issues: 0, history: 700 });
  });

  it.each<RemoteLens | undefined>(["origin", undefined])(
    "stay when a cached %s is cleared",
    (raw) => {
      clearRepoLensCache(seeded({ raw }), REPO);
      expect(saved()).toBe(SAVED);
    },
  );

  it("stay for a repository that isn't open", () => {
    applyRepoLens(seeded({ raw: "origin" }), "C:/repos/other", "upstream", {
      clearSelections: false,
      persist: false,
    });
    expect(saved()).toBe(SAVED);
  });
});

describe("a lens the cache already holds, applied again", () => {
  const apply = (client: QueryClient, lens: RemoteLens, clear = false) =>
    act(() =>
      applyRepoLens(client, REPO, lens, {
        clearSelections: clear,
        persist: false,
      }),
    );
  const mountReader = (client: QueryClient) =>
    renderHook(() => useRepoLensRaw(REPO), { wrapper: withClient(client) });
  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
  beforeEach(() => {
    vi.mocked(loadRepoLens)
      .mockReset()
      .mockImplementation(async () => "origin");
  });

  it("holds for the next view over an invalidation nothing observed", async () => {
    const client = seeded({ raw: "upstream" });
    await client.invalidateQueries();
    expect(client.getQueryState(lensKey(REPO))?.isInvalidated).toBe(true);
    apply(client, "upstream");
    const view = mountReader(client);
    await settle();
    expect(loadRepoLens).not.toHaveBeenCalled();
    expect(view.result.current.data).toBe("upstream");
  });

  it("holds for the next view over an invalidation a mounted reader is re-reading", async () => {
    vi.mocked(loadRepoLens).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    const client = seeded({ raw: "upstream" });
    const first = mountReader(client);
    act(() => void client.invalidateQueries());
    expect(loadRepoLens).toHaveBeenCalledTimes(1);
    apply(client, "upstream");
    const second = mountReader(client);
    await settle();
    expect(loadRepoLens).toHaveBeenCalledTimes(1);
    expect(first.result.current.data).toBe("upstream");
    expect(second.result.current.data).toBe("upstream");
  });

  it.each<[string, RemoteLens | undefined, boolean]>([
    ["keeps the selection under an equal lens", "upstream", true],
    ["drops it under a different one", "origin", false],
    ["drops it when the cached one is unknown", undefined, false],
  ])("%s", (_name, cached, kept) => {
    const selectedPr = { kind: "remote", id: "7" } as const;
    act(() => useUiStore.setState({ selectedPr }));
    apply(seeded({ raw: cached }), "upstream", true);
    expect(useUiStore.getState().selectedPr).toEqual(kept ? selectedPr : null);
    act(() => useUiStore.setState(useUiStore.getInitialState(), true));
  });
});

describe("useUpstreamRemoteGone", () => {
  it.each([
    ["no remotes data", undefined, false],
    ["an empty list", [], true],
    ["origin alone", ["origin"], true],
    ["origin and upstream", ["origin", "upstream"], false],
  ] as [string, string[] | undefined, boolean][])(
    "agrees with cachedLensGone over %s",
    (_name, remotes, gone) => {
      const client = seeded({ remotes });
      const { result } = renderHook(() => useUpstreamRemoteGone(REPO), {
        wrapper: withClient(client),
      });
      expect(result.current).toBe(gone);
      expect(cachedLensGone(client, REPO, "upstream")).toBe(gone);
      expect(cachedLensGone(client, REPO, "origin")).toBe(false);
    },
  );

  it("re-renders when the list loses the remote", async () => {
    const client = seeded({ remotes: ["origin", "upstream"] });
    const { result } = renderHook(() => useUpstreamRemoteGone(REPO), {
      wrapper: withClient(client),
    });
    expect(result.current).toBe(false);
    // react-query batches observer notifications onto a later tick.
    act(() => {
      client.setQueryData(remotesOptions(REPO).queryKey, ["origin"]);
    });
    await waitFor(() => expect(result.current).toBe(true));
  });
});
