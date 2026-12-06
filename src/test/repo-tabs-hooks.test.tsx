import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi, UseBoundStore } from "zustand";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";

// The hooks over the real tab store. The store file is one in-memory map whose
// first open can be held on a gate (a launch load still opening, or one that
// never answers); the identity resolver and the session memo are the seams the
// hooks read through; the UI store is a stand-in holding only `repoPath`. Each
// case re-imports the app modules, so the tab store starts unloaded.
const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  openGate: null as Promise<void> | null,
  loads: 0,
  peek: new Map<string, string>(),
  identity: vi.fn<(repo: string) => Promise<string>>(),
  ui: null as unknown as UseBoundStore<StoreApi<{ repoPath: string | null }>>,
}));

vi.mock("@/lib/stores/ui", async () => {
  const { create } = await import("zustand");
  h.ui = create<{ repoPath: string | null }>(() => ({ repoPath: null }));
  return { useUiStore: h.ui };
});
vi.mock("@/lib/plugin-store", () => {
  const store = {
    get: async (key: string) => structuredClone(h.disk.get(key)),
    set: async (key: string, value: unknown) => {
      h.disk.set(key, structuredClone(value));
    },
    save: async () => undefined,
    entries: async () => [...h.disk.entries()],
  };
  return {
    memoizedStoreLoader: () => async () => {
      h.loads++;
      const gate = h.openGate;
      if (gate) await gate;
      return store;
    },
    reloadToleratingEmptyStore: async () => undefined,
  };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: async (_store: unknown, fn: () => Promise<unknown>) =>
    fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: (repo: string) => h.identity(repo),
  peekRepoIdentity: (repo: string) => h.peek.get(repo),
  settledIdentityWithin: () => undefined,
}));

const DEMO: RepoTabEntry = {
  identity: "C:/repos/demo/.git",
  path: "C:\\repos\\demo",
  name: "demo",
};
const OTHER: RepoTabEntry = {
  identity: "C:/repos/other/.git",
  path: "C:/repos/other",
  name: "other",
};
const WT = "C:/repos/demo-wt";

const never = () => new Promise<string>(() => undefined);

/** A promise the test settles by hand. */
function deferred() {
  const d: { resolve: (v: string) => void; promise: Promise<string> } = {
    resolve: () => undefined,
    promise: Promise.resolve(""),
  };
  d.promise = new Promise<string>((resolve) => {
    d.resolve = resolve;
  });
  return d;
}

function gated() {
  const gate: { release: () => void } = { release: () => undefined };
  h.openGate = new Promise<void>((resolve) => {
    gate.release = () => {
      h.openGate = null;
      resolve();
    };
  });
  return gate;
}

async function setup(opts: { load?: boolean } = {}) {
  vi.resetModules();
  const hooks = await import("@/lib/repo-tabs/hooks");
  const store = await import("@/lib/repo-tabs/store");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  if (opts.load !== false) await store.loadRepoTabs();
  const view = renderHook(
    () => ({
      tab: hooks.useCurrentTab(),
      settled: hooks.useCurrentTabSettled(),
    }),
    { wrapper },
  );
  return { hooks, store, client, wrapper, view };
}

const open = (repoPath: string | null) =>
  act(() => {
    h.ui.setState({ repoPath });
  });

beforeEach(() => {
  h.disk.clear();
  h.disk.set("tabs", [DEMO, OTHER]);
  h.openGate = null;
  h.loads = 0;
  h.peek.clear();
  h.identity.mockReset();
  h.identity.mockImplementation(never);
  // The stand-in UI store outlives a module reset, so each case starts on Welcome.
  h.ui?.setState({ repoPath: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useRepoTabs and useRepoTabsLoaded", () => {
  it("starts the load on mount and re-renders when it settles", async () => {
    vi.resetModules();
    const hooks = await import("@/lib/repo-tabs/hooks");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.loads).toBe(0);
    const view = renderHook(() => ({
      loaded: hooks.useRepoTabsLoaded(),
      tabs: hooks.useRepoTabs(),
    }));
    expect(view.result.current.loaded).toBe(false);
    await waitFor(() => expect(view.result.current.loaded).toBe(true));
    expect(h.loads).toBe(1);
    expect(view.result.current.tabs).toEqual([DEMO, OTHER]);
  });

  it("re-renders on every list change", async () => {
    vi.resetModules();
    const hooks = await import("@/lib/repo-tabs/hooks");
    const store = await import("@/lib/repo-tabs/store");
    await store.loadRepoTabs();
    const view = renderHook(() => hooks.useRepoTabs());
    expect(view.result.current).toBe(store.getRepoTabs());
    act(() => store.closeRepoTab(DEMO.identity));
    expect(view.result.current).toEqual([OTHER]);
    act(() => store.closeRepoTab(OTHER.identity));
    expect(view.result.current).toEqual([]);
  });
});

describe("useCurrentTab and useCurrentTabSettled", () => {
  it("answers (null, true) with no repository open", async () => {
    const { view } = await setup({ load: false });
    expect(view.result.current).toEqual({ tab: null, settled: true });
  });

  it("answers (null, false) while the list load hasn't settled", async () => {
    // Fake timers keep the load's bound from firing on a slow run.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const gate = gated();
    h.identity.mockResolvedValue(OTHER.identity);
    const { view, store } = await setup({ load: false });
    void store.loadRepoTabs();
    await open("C:/repos/other-wt");
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(h.identity).toHaveBeenCalledWith("C:/repos/other-wt");
    expect(view.result.current).toEqual({ tab: null, settled: false });
    gate.release();
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(view.result.current).toEqual({ tab: OTHER, settled: true });
  });

  it("settles at the bound over a load that never answers, once identity is known", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    gated();
    h.identity.mockResolvedValue("C:/repos/fresh/.git");
    const { view, store } = await setup({ load: false });
    void store.loadRepoTabs();
    await open("C:/repos/fresh");
    await act(() =>
      vi.advanceTimersByTimeAsync(store.REPO_TABS_LOAD_BOUND_MS - 1),
    );
    expect(view.result.current).toEqual({ tab: null, settled: false });
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(view.result.current).toEqual({ tab: null, settled: true });
  });

  it("answers (tab, true) on a main-path match in another spelling", async () => {
    const { view } = await setup();
    await open("c:/Repos/Demo");
    expect(view.result.current).toEqual({ tab: DEMO, settled: true });
  });

  it("answers (tab, true) for a worktree whose identity the query holds", async () => {
    const { client, wrapper, hooks } = await setup();
    client.setQueryData(repoIdentityQueryOptions(WT).queryKey, DEMO.identity);
    await open(WT);
    const view = renderHook(
      () => ({
        tab: hooks.useCurrentTab(),
        settled: hooks.useCurrentTabSettled(),
      }),
      { wrapper },
    );
    expect(view.result.current).toEqual({ tab: DEMO, settled: true });
  });

  it("answers (tab, true) for a worktree known only to the session memo", async () => {
    h.peek.set(WT, "c:/repos/DEMO/.git");
    const { view } = await setup();
    await open(WT);
    expect(view.result.current).toEqual({ tab: DEMO, settled: true });
  });

  it("never holds the previous tab while the next path resolves", async () => {
    const resolving = deferred();
    h.identity.mockImplementation((p) =>
      p === WT ? resolving.promise : never(),
    );
    const { view } = await setup();
    await open(DEMO.path);
    expect(view.result.current).toEqual({ tab: DEMO, settled: true });
    await open(WT);
    expect(view.result.current).toEqual({ tab: null, settled: false });
    await act(async () => resolving.resolve(DEMO.identity));
    await waitFor(() =>
      expect(view.result.current).toEqual({ tab: DEMO, settled: true }),
    );
  });

  it("answers (null, false) while resolving after Welcome", async () => {
    const { view } = await setup();
    expect(view.result.current).toEqual({ tab: null, settled: true });
    await open(WT);
    expect(view.result.current).toEqual({ tab: null, settled: false });
  });

  it("answers (null, true) for a known identity with no tab", async () => {
    h.identity.mockResolvedValue("C:/repos/untabbed/.git");
    const { view } = await setup();
    await open("C:/repos/untabbed");
    expect(view.result.current).toEqual({ tab: null, settled: false });
    await waitFor(() =>
      expect(view.result.current).toEqual({ tab: null, settled: true }),
    );
  });

  it("answers (null, true) when the identity read failed", async () => {
    h.identity.mockRejectedValue(new Error("ipc down"));
    const { view } = await setup();
    await open(WT);
    await waitFor(() =>
      expect(view.result.current).toEqual({ tab: null, settled: true }),
    );
  });
});
