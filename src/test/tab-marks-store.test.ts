import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";

// The marks module over the real tab store. The store file is one in-memory map,
// the identity resolver and the worktree list are seams; each case re-imports
// both modules, so the store starts unloaded and the marks module registers its
// list listener on that store.
const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  identity: new Map<string, string>(),
}));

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
    memoizedStoreLoader: () => async () => store,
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
  repoIdentityStrict: async (repo: string) => h.identity.get(repo) ?? repo,
  peekRepoIdentity: () => undefined,
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: async (repo: string) => [
    {
      path: repo,
      branch: "main",
      head: "",
      isMain: true,
      isDetached: false,
      isLocked: false,
      lockReason: "",
    },
  ],
}));

const A: RepoTabEntry = {
  identity: "C:\\Repos\\Alpha\\.git",
  path: "C:\\Repos\\Alpha",
  name: "Alpha",
};
const B: RepoTabEntry = {
  identity: "C:/repos/bravo/.git",
  path: "C:/repos/bravo",
  name: "bravo",
};
const MARK = { count: 3, unread: 1, tasksFinished: 0 };
const yes = () => true;

async function setup() {
  vi.resetModules();
  const store = await import("@/lib/repo-tabs/store");
  const marks = await import("@/features/repo-tabs/tab-marks");
  await store.loadRepoTabs();
  return { store, marks };
}

beforeEach(() => {
  h.disk.clear();
  h.disk.set("tabs", [A, B]);
  h.identity.clear();
  h.identity.set(A.path, A.identity);
  h.identity.set(B.path, B.identity);
});

describe("tab marks", () => {
  it("stores a listed tab's mark under its folded identity", async () => {
    const { marks } = await setup();
    const view = renderHook(() => marks.useTabMarks());
    act(() => marks.setTabMark(A.identity, yes, MARK));
    expect(view.result.current.get("c:/repos/alpha/.git")).toEqual(MARK);
  });

  it("an unchanged write keeps the snapshot's identity, so nothing re-renders", async () => {
    const { marks } = await setup();
    const view = renderHook(() => marks.useTabMarks());
    act(() => marks.setTabMark(A.identity, yes, MARK));
    const first = view.result.current;
    act(() => marks.setTabMark("c:/repos/alpha/.git", yes, { ...MARK }));
    expect(view.result.current).toBe(first);
    act(() => marks.setTabMark(A.identity, yes, { ...MARK, count: 4 }));
    expect(view.result.current).not.toBe(first);
    expect(view.result.current.get("c:/repos/alpha/.git")?.count).toBe(4);
  });

  it("refuses a write for an identity no tab has, or under a false guard", async () => {
    const { marks } = await setup();
    marks.setTabMark("C:/elsewhere/.git", yes, MARK);
    marks.setTabMark(A.identity, () => false, MARK);
    const view = renderHook(() => marks.useTabMarks());
    expect(view.result.current.size).toBe(0);
  });

  it("clearTabMark removes only that tab's mark", async () => {
    const { marks } = await setup();
    marks.setTabMark(A.identity, yes, MARK);
    marks.setTabMark(B.identity, yes, MARK);
    marks.clearTabMark("c:/REPOS/alpha/.git");
    const view = renderHook(() => marks.useTabMarks());
    expect([...view.result.current.keys()]).toEqual(["c:/repos/bravo/.git"]);
  });

  it("a closed tab's mark and boundary are gone", async () => {
    const { store, marks } = await setup();
    marks.setTabMark(A.identity, yes, MARK);
    marks.ensureTabBoundary(A.identity, { at: 5, ackedRuns: new Set() });
    const view = renderHook(() => marks.useTabMarks());
    expect(view.result.current.size).toBe(1);
    await act(async () => {
      await store.closeRepoTab(A.identity);
    });
    expect(view.result.current.size).toBe(0);
    expect(marks.getTabBoundary(A.identity)).toBeUndefined();
  });

  it("a write after the close is refused", async () => {
    const { store, marks } = await setup();
    const guard = store.tabInstanceListed(A.identity);
    await act(async () => {
      await store.closeRepoTab(A.identity);
    });
    // The same repository again, in a new cell: only the guard can refuse.
    await act(async () => {
      await store.addRepoTab({ path: A.path, name: A.name });
    });
    expect(store.getRepoTabs().map((t) => t.identity)).toContain(A.identity);
    marks.setTabMark(A.identity, guard, MARK);
    const view = renderHook(() => marks.useTabMarks());
    expect(view.result.current.has("c:/repos/alpha/.git")).toBe(false);
    // The new tab's own guard writes.
    act(() =>
      marks.setTabMark(A.identity, store.tabInstanceListed(A.identity), MARK),
    );
    expect(view.result.current.has("c:/repos/alpha/.git")).toBe(true);
  });
});

describe("tab boundaries", () => {
  it("a tab moved off its Git folder keeps its mark and boundary", async () => {
    const git = "c:/repos/proj/.bare";
    const checkout = "C:/repos/proj/main";
    h.disk.set("tabs", [A, { identity: git, path: git, name: ".bare" }]);
    h.identity.set(checkout, git);
    const { store, marks } = await setup();
    const boundary = { at: 5, ackedRuns: new Set([1]) };
    marks.ensureTabBoundary(git, boundary);
    marks.setTabMark(git, yes, MARK);
    await store.healRepoTab({ path: checkout, name: "main" });
    expect(marks.getTabBoundary(git)).toEqual(boundary);
    const view = renderHook(() => marks.useTabMarks());
    expect(view.result.current.get(git)).toEqual(MARK);
    expect(store.getRepoTabs()[1]?.path).toBe(checkout);
  });

  it("ensureTabBoundary sets once; moveTabBoundary replaces", async () => {
    const { marks } = await setup();
    const view = renderHook(() => marks.useTabBoundary("c:/repos/alpha/.git"));
    expect(view.result.current).toBeUndefined();
    act(() =>
      marks.ensureTabBoundary(A.identity, { at: 10, ackedRuns: new Set([1]) }),
    );
    act(() =>
      marks.ensureTabBoundary(A.identity, { at: 20, ackedRuns: new Set() }),
    );
    expect(view.result.current?.at).toBe(10);
    expect([...(view.result.current?.ackedRuns ?? [])]).toEqual([1]);
    act(() =>
      marks.moveTabBoundary(A.identity, { at: 30, ackedRuns: new Set([2]) }),
    );
    expect(view.result.current?.at).toBe(30);
    expect(marks.getTabBoundary("C:/Repos/Alpha/.git")?.at).toBe(30);
  });

  it("an unchanged move keeps the boundary's identity, so nothing re-renders", async () => {
    const { marks } = await setup();
    marks.moveTabBoundary(A.identity, { at: 30, ackedRuns: new Set([2]) });
    const view = renderHook(() => marks.useTabBoundary(A.identity));
    const first = view.result.current;
    act(() =>
      marks.moveTabBoundary(A.identity, { at: 30, ackedRuns: new Set([2]) }),
    );
    expect(view.result.current).toBe(first);
  });

  it("an identity no tab has gets no boundary", async () => {
    const { marks } = await setup();
    marks.ensureTabBoundary("C:/elsewhere/.git", {
      at: 1,
      ackedRuns: new Set(),
    });
    marks.moveTabBoundary("C:/elsewhere/.git", { at: 1, ackedRuns: new Set() });
    expect(marks.getTabBoundary("C:/elsewhere/.git")).toBeUndefined();
  });
});

describe("useLatchedWatchedTabs", () => {
  const tab = (n: number) => ({
    identity: `C:/repos/r${n}/.git`,
    path: `C:/repos/r${n}`,
  });
  const ten = Array.from({ length: 10 }, (_, i) => tab(i + 1));
  const ids = (list: readonly { identity: string }[]) =>
    list.map((t) => t.identity);

  async function latch(initial: {
    tabs: readonly { identity: string; path: string }[];
    current: string | null;
    settled: boolean;
  }) {
    const { marks } = await setup();
    return renderHook(
      (p: typeof initial) =>
        marks.useLatchedWatchedTabs(p.tabs, p.current, p.settled),
      { initialProps: initial },
    );
  }

  it("settled: every tab but the current one, cut at the cap", async () => {
    const view = await latch({
      tabs: ten,
      current: "c:/REPOS/r3/.git",
      settled: true,
    });
    expect(ids(view.result.current.watched)).toEqual(
      ids([1, 2, 4, 5, 6, 7, 8, 9].map(tab)),
    );
    expect(view.result.current.excluded).toBe("c:/REPOS/r3/.git");
    view.rerender({ tabs: ten, current: null, settled: true });
    expect(ids(view.result.current.watched)).toEqual(ids(ten.slice(0, 8)));
    expect(view.result.current.excluded).toBeNull();
  });

  it("unsettled: keeps the latched set and its excluded identity", async () => {
    const view = await latch({
      tabs: ten,
      current: ten[2]?.identity ?? null,
      settled: true,
    });
    view.rerender({ tabs: ten, current: null, settled: false });
    expect(ids(view.result.current.watched)).toEqual(
      ids([1, 2, 4, 5, 6, 7, 8, 9].map(tab)),
    );
    expect(view.result.current.excluded).toBe(ten[2]?.identity);
  });

  it("unsettled: a closed tab drops out and a relocated tab's new object flows through", async () => {
    const view = await latch({ tabs: ten, current: null, settled: true });
    // r1 closed, r2 relocated (identity spelled another way); r9 joins only
    // once the open settles.
    const moved = { identity: "C:/Repos/R2/.git", path: "D:/new/r2" };
    const next = [moved, ...ten.slice(2)];
    view.rerender({ tabs: next, current: null, settled: false });
    expect(view.result.current.watched).toEqual([moved, ...ten.slice(2, 8)]);
    expect(view.result.current.watched[0]).toBe(moved);
  });

  it("a first unsettled render computes from its inputs", async () => {
    const view = await latch({
      tabs: ten,
      current: ten[0]?.identity ?? null,
      settled: false,
    });
    expect(ids(view.result.current.watched)).toEqual(ids(ten.slice(1, 9)));
    expect(view.result.current.excluded).toBe(ten[0]?.identity);
  });
});

describe("NOT_WATCHED", () => {
  it("names the watch cap", async () => {
    const { NOT_WATCHED } = await import("@/features/repo-tabs/strings");
    const { HIDDEN_TAB_WATCH_CAP } = await import("@/lib/repo-tabs/watch");
    expect(NOT_WATCHED).toContain(String(HIDDEN_TAB_WATCH_CAP));
    expect(NOT_WATCHED).toBe(
      "Not watched in the background (more than 8 tabs)",
    );
  });
});
