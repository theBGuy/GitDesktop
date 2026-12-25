import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi, UseBoundStore } from "zustand";
import type { RepoStatus } from "@/lib/git/types";
import type { ReopenHint } from "@/lib/last-checkout/hint";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";
import type { TabsDelivery } from "@/lib/repo-tabs/store";
import type { RepoPlace } from "@/lib/stores/repo-place";
import type { ActiveRun } from "@/lib/stores/taskRun";

// The host over the real tab store, marks module, coverage registry and watcher.
// The store file is one in-memory map; the identity resolver is a map whose
// answers can be held; the reopen hint is a store the case sets per row; the two
// notifiers are stubs (the watcher's own tests cover them). The backend answers
// the status and forge-status reads a watcher makes and records each folder.
const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  failWrite: false,
  // When set, a store write waits on it, so a case can render between a change
  // showing and its save settling.
  gate: null as Promise<void> | null,
  // Fails this many store writes, then lets the rest through.
  failNext: 0,
  identity: new Map<string, string>(),
  held: new Set<string>(),
  // When set, identity reads go through this case's real module (its memo, over
  // the `git_repo_identity` command, which answers from `identity`). Loaded per
  // setup: a `vi.mock` factory's module outlives the reset, memo included.
  realMemo: null as typeof import("@/lib/git/repo-identity") | null,
  polledAt: 0,
  settings: { data: { recentRepos: [] as { path: string; name: string }[] } },
  noRows: [] as never[],
  hints: null as unknown as UseBoundStore<
    StoreApi<{ byRow: Record<string, ReopenHint | null> }>
  >,
  calls: [] as { cmd: string; repoPath: unknown }[],
}));

vi.mock("@/lib/plugin-store", () => {
  const store = {
    get: async (key: string) => structuredClone(h.disk.get(key)),
    set: async (key: string, value: unknown) => {
      if (h.gate !== null) await h.gate;
      if (h.failWrite) throw new Error("disk full");
      if (h.failNext > 0) {
        h.failNext--;
        throw new Error("disk full");
      }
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
  repoIdentityStrict: async (repo: string) => {
    if (h.realMemo !== null) return h.realMemo.repoIdentityStrict(repo);
    if (h.held.has(repo)) return new Promise<string>(() => undefined);
    const id = h.identity.get(repo);
    if (id === undefined) throw new Error(`not a repository: ${repo}`);
    return id;
  },
  peekRepoIdentity: () => undefined,
  settledIdentityWithin: () => undefined,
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
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => h.settings,
  useAiEnabled: () => true,
}));
vi.mock("@/lib/stores/notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/notifications")>()),
  useNotifications: () => h.noRows,
}));
vi.mock("@/features/actions/useRunNotifications", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/actions/useRunNotifications")
  >()),
  useRunNotifications: () => undefined,
}));
vi.mock("@/features/repository/usePrNotifications", () => ({
  usePrNotifications: () => ({
    polledAt: h.polledAt,
    hasPrSync: true,
    hasPrOpen: true,
  }),
}));
vi.mock("@/lib/last-checkout/hint", async () => {
  const { create } = await import("zustand");
  h.hints = create<{ byRow: Record<string, ReopenHint | null> }>(() => ({
    byRow: {},
  }));
  return {
    useReopenHint: (rowPath: string) =>
      h.hints((s) => s.byRow[rowPath] ?? null),
  };
});

const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
const tab = (n: number | string): RepoTabEntry => ({
  identity: `C:/R/t${n}/.git`,
  path: `C:/R/t${n}`,
  name: `t${n}`,
});
const tabs = (n: number) => Array.from({ length: n }, (_, i) => tab(i + 1));
const A = tab("a");
const B = tab("b");
const C = tab("c");
const WT = "C:/R/ta-wt";
const WT2 = "C:/R/ta-wt2";
const FOREIGN = "C:/Other/ta-wt";
const FOREIGN_ID = "C:/Other/x/.git";
const PENDING = "C:/R/resolving";

const statusOf = (): RepoStatus =>
  ({
    branch: {
      name: "main",
      upstream: "origin/main",
      upstreamGone: false,
      upstreamRemote: "origin",
      upstreamBranch: "main",
    },
    entries: [{ path: "a.txt", staged: null, unstaged: "modified" }],
  }) as unknown as RepoStatus;

/** A saved place for B, compared by reference only. */
const PLACE_B = { path: "C:/R/tb" } as unknown as RepoPlace;

const statusCalls = (folder: string) =>
  h.calls.filter((c) => c.cmd === "git_status" && c.repoPath === folder).length;

/** Advances fake time in steps of at most one stagger interval. An act scope
 *  renders a timer's state update only at its end, so each step then flushes
 *  that render through the reads it starts before the next timer is due. */
async function advance(ms: number) {
  let left = ms;
  do {
    const step = Math.min(left, 1_000);
    await act(() => vi.advanceTimersByTimeAsync(step));
    for (let i = 0; i < 4; i++) await act(() => vi.advanceTimersByTimeAsync(0));
    left -= step;
  } while (left > 0);
}

function seed(list: RepoTabEntry[]) {
  h.disk.set("tabs", list);
  for (const t of list) h.identity.set(t.path, t.identity);
}

const hint = (rowPath: string, path: string | null) =>
  act(() => {
    h.hints.setState((s) => ({
      byRow: {
        ...s.byRow,
        [rowPath]: path === null ? null : { path, name: "wt" },
      },
    }));
  });

async function setup(opts: { load?: boolean } = {}) {
  vi.resetModules();
  const transport = await import("@/lib/transport");
  transport.installTransport({
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      h.calls.push({ cmd, repoPath: args?.repoPath });
      switch (cmd) {
        case "git_status":
          return statusOf();
        case "forge_status":
          return { provider: "github", login: "me" };
        case "git_repo_identity": {
          const id = h.identity.get(String(args?.repoPath));
          if (id === undefined) throw new Error("not a repository");
          return id;
        }
        default:
          throw new Error(`unmocked command: ${cmd}`);
      }
    },
  } as Parameters<typeof transport.installTransport>[0]);
  const store = await import("@/lib/repo-tabs/store");
  const marks = await import("@/features/repo-tabs/tab-marks");
  const watch = await import("@/lib/repo-tabs/watch");
  const ui = await import("@/lib/stores/ui");
  const taskRuns = await import("@/lib/stores/taskRun");
  const { HiddenTabWatchers } = await import(
    "@/features/repo-tabs/HiddenTabWatchers"
  );
  if (opts.load !== false) await store.loadRepoTabs();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <HiddenTabWatchers />
    </QueryClientProvider>,
  );
  /** The marks map as the strip reads it, keyed by normPath(identity). */
  const markKeys = () => {
    let snapshot: ReturnType<typeof marks.useTabMarks> = new Map();
    const Probe = () => {
      snapshot = marks.useTabMarks();
      return null;
    };
    render(<Probe />).unmount();
    return [...snapshot.keys()];
  };
  const open = (repoPath: string | null) =>
    act(() => {
      ui.useUiStore.setState({ repoPath });
    });
  /** One tab's mark as the strip reads it. */
  const markOf = (t: RepoTabEntry) => {
    let snapshot: ReturnType<typeof marks.useTabMarks> = new Map();
    const Probe = () => {
      snapshot = marks.useTabMarks();
      return null;
    };
    render(<Probe />).unmount();
    return snapshot.get(t.identity.toLowerCase());
  };
  return { store, marks, watch, ui, taskRuns, view, markKeys, markOf, open };
}

const key = (t: RepoTabEntry) => t.identity.toLowerCase();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  h.disk.clear();
  h.failWrite = false;
  h.gate = null;
  h.failNext = 0;
  h.identity.clear();
  h.held.clear();
  h.realMemo = null;
  h.polledAt = 0;
  h.calls = [];
  h.hints?.setState({ byRow: {} });
});

afterEach(async () => {
  const ui = await import("@/lib/stores/ui");
  ui.useUiStore.setState({ repoPath: null });
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

describe("HiddenTabWatchers: the watched set and its starts", () => {
  it("watches the first 8 tabs in strip order, starting one per second", async () => {
    const list = tabs(10);
    seed(list);
    await setup();
    const started = () =>
      list.filter((t) => statusCalls(t.path) > 0).map((t) => t.name);
    await advance(100);
    expect(started()).toEqual(["t1"]);
    for (let n = 2; n <= 8; n++) {
      await advance(1_000);
      expect(started()).toEqual(list.slice(0, n).map((t) => t.name));
    }
    await advance(30_000);
    expect(started()).toEqual(list.slice(0, 8).map((t) => t.name));
    expect(statusCalls(list[8].path)).toBe(0);
    expect(statusCalls(list[9].path)).toBe(0);
  });

  it("skips the open repository's tab and watches the next ones up to the cap", async () => {
    const list = tabs(10);
    seed(list);
    const { open } = await setup();
    await open(list[2].path);
    await advance(10_000);
    const watched = list.filter((t) => statusCalls(t.path) > 0);
    expect(watched.map((t) => t.name)).toEqual([
      "t1",
      "t2",
      "t4",
      "t5",
      "t6",
      "t7",
      "t8",
      "t9",
    ]);
  });

  it("a tab closed past the cap's edge stops its watcher and starts the next one at once", async () => {
    const list = tabs(9);
    seed(list);
    h.polledAt = T0;
    const { store, marks, watch, markKeys } = await setup();
    await advance(8_000);
    expect(statusCalls(list[8].path)).toBe(0);
    expect(markKeys()).toContain(key(list[0]));
    expect(watch.watcherCovers(list[0].identity, Date.now())).not.toBeNull();

    await act(async () => {
      await store.closeRepoTab(list[0].identity);
    });
    await advance(100);
    expect(statusCalls(list[8].path)).toBe(1);
    expect(markKeys()).not.toContain(key(list[0]));
    expect(marks.getTabBoundary(list[0].identity)).toBeUndefined();
    expect(watch.watcherCovers(list[0].identity, Date.now())).toBeNull();
    const closedCalls = statusCalls(list[0].path);
    await advance(31_000);
    expect(statusCalls(list[0].path)).toBe(closedCalls);
    expect(statusCalls(list[1].path)).toBeGreaterThan(1);
  });
});

describe("HiddenTabWatchers: the watch folder", () => {
  it("watches the remembered worktree when it holds the tab's repository", async () => {
    seed([A]);
    h.identity.set(WT, A.identity);
    h.hints.setState({ byRow: { [A.path]: { path: WT, name: "wt" } } });
    await setup();
    await advance(1_000);
    expect(statusCalls(WT)).toBe(1);
    expect(statusCalls(A.path)).toBe(0);
  });

  it("a remembered folder that changed hands is not watched", async () => {
    seed([A]);
    h.identity.set(FOREIGN, FOREIGN_ID);
    h.hints.setState({ byRow: { [A.path]: { path: FOREIGN, name: "wt" } } });
    await setup();
    await advance(1_000);
    expect(statusCalls(FOREIGN)).toBe(0);
    expect(statusCalls(A.path)).toBe(1);
  });

  it("a tab with no last-checkout record is watched on its main folder", async () => {
    seed([A]);
    await setup();
    await advance(1_000);
    expect(statusCalls(A.path)).toBe(1);
  });

  it("a main folder whose identity read fails mounts no watcher", async () => {
    seed([A]);
    h.identity.delete(A.path);
    await setup();
    await advance(31_000);
    expect(statusCalls(A.path)).toBe(0);
  });

  it("a watched worktree that changes hands is dropped within one identity window", async () => {
    seed([A]);
    h.identity.set(WT, A.identity);
    h.hints.setState({ byRow: { [A.path]: { path: WT, name: "wt" } } });
    const { IDENTITY_TTL_MS } = await import("@/lib/git/repo-identity");
    await setup();
    await advance(1_000);
    expect(statusCalls(WT)).toBe(1);
    h.identity.set(WT, FOREIGN_ID);
    await advance(IDENTITY_TTL_MS);
    const atSwitch = statusCalls(WT);
    expect(statusCalls(A.path)).toBeGreaterThan(0);
    await advance(61_000);
    expect(statusCalls(WT)).toBe(atSwitch);
  });

  it("its remembered checkout changing while hidden remounts it on the new folder", async () => {
    seed([A]);
    h.identity.set(WT, A.identity);
    h.identity.set(WT2, A.identity);
    h.hints.setState({ byRow: { [A.path]: { path: WT, name: "wt" } } });
    await setup();
    await advance(1_000);
    expect(statusCalls(WT)).toBe(1);
    await hint(A.path, WT2);
    await advance(1_000);
    expect(statusCalls(WT2)).toBe(1);
    await advance(31_000);
    expect(statusCalls(WT)).toBe(1);
    expect(statusCalls(WT2)).toBe(2);
  });

  /** The tab watches its main folder through the real identity memo; another
   *  caller (as background sync does) re-stamps the memo at S, just after it
   *  expired and before the watcher's next re-check, and the folder then
   *  changes hands. `hidden` hides the page once the watcher has started, so a
   *  hidden watcher's status reads stop and only its mark shows it is mounted.
   *  Returns once the bound after S has passed, with the
   *  watcher's status-read count at that moment. */
  async function changeHandsAfterRestamp(opts: { hidden: boolean }) {
    seed([A]);
    const { store, watch, markKeys } = await setup({ load: false });
    h.realMemo = await vi.importActual<
      typeof import("@/lib/git/repo-identity")
    >("@/lib/git/repo-identity");
    const { repoIdentity, IDENTITY_TTL_MS } = h.realMemo;
    const identityReads = () =>
      h.calls.filter(
        (c) => c.cmd === "git_repo_identity" && c.repoPath === A.path,
      ).length;
    await act(() => repoIdentity(A.path));
    // The watcher mounts late in the first stamp's window, so its own
    // re-checks hit that stamp and the next caller after expiry is sync.
    await advance(IDENTITY_TTL_MS - 50_000);
    await act(async () => {
      await store.loadRepoTabs();
    });
    await advance(1_000);
    expect(statusCalls(A.path)).toBe(1);
    expect(markKeys()).toContain(key(A));
    // Hidden from before the re-stamp to the end of the case.
    if (opts.hidden) act(() => focusManager.setFocused(false));
    await advance(50_000);
    const before = identityReads();
    await act(() => repoIdentity(A.path));
    expect(identityReads()).toBe(before + 1);
    h.identity.set(A.path, FOREIGN_ID);
    await advance(IDENTITY_TTL_MS + watch.WATCH_IDENTITY_RECHECK_MS + 5_000);
    return { markKeys, atBound: statusCalls(A.path) };
  }

  it("a watched folder that changes hands is dropped within one memo window plus a re-check", async () => {
    const { markKeys, atBound } = await changeHandsAfterRestamp({
      hidden: false,
    });
    expect(markKeys()).not.toContain(key(A));
    await advance(200_000);
    expect(statusCalls(A.path)).toBe(atBound);
  });

  it("a watched folder that changes hands while the page is hidden is dropped within the same bound", async () => {
    const { markKeys, atBound } = await changeHandsAfterRestamp({
      hidden: true,
    });
    expect(markKeys()).not.toContain(key(A));
    await advance(200_000);
    expect(statusCalls(A.path)).toBe(atBound);
  });
});

describe("HiddenTabWatchers: list and focus events", () => {
  it("a tab closed while an open is unsettled stops its watcher", async () => {
    seed([A, B, C]);
    h.held.add(PENDING);
    const { store, open } = await setup();
    await advance(3_000);
    expect([A, B, C].map((t) => statusCalls(t.path))).toEqual([1, 1, 1]);
    await open(PENDING);
    await act(async () => {
      await store.closeRepoTab(B.identity);
    });
    await advance(30_000);
    expect(statusCalls(B.path)).toBe(1);
    expect(statusCalls(A.path)).toBe(2);
    expect(statusCalls(C.path)).toBe(2);
  });

  it("becoming current stops the watcher; leaving moves the boundary and restarts it", async () => {
    seed([A, B]);
    const { marks, taskRuns, open, markKeys } = await setup();
    await advance(2_000);
    expect(marks.getTabBoundary(A.identity)?.at).toBe(T0);
    expect(markKeys()).toContain(key(A));

    await open(A.path);
    await advance(100);
    expect(markKeys()).not.toContain(key(A));
    const whileCurrent = statusCalls(A.path);
    await advance(31_000);
    expect(statusCalls(A.path)).toBe(whileCurrent);
    expect(marks.getTabBoundary(A.identity)?.at).toBe(T0);

    taskRuns.useTaskRunStore.setState({
      runs: {
        x: {
          task: { id: "t", name: "build" },
          args: "",
          token: 7,
          status: "exited",
          code: 0,
          folder: B.path,
          repoName: "tb",
          startedAt: T0,
          seen: false,
        } as unknown as ActiveRun,
      },
    });
    const leftAt = Date.now();
    await open(null);
    const moved = marks.getTabBoundary(A.identity);
    expect(moved?.at).toBe(leftAt);
    expect([...(moved?.ackedRuns ?? [])]).toEqual([7]);
    expect(marks.getTabBoundary(B.identity)?.at).toBe(T0);
    await advance(100);
    expect(statusCalls(A.path)).toBe(whileCurrent + 1);
  });

  it("a re-pointed tab's watcher stops, and the open repository it now names gets none", async () => {
    seed([A, B]);
    const D = tab("d");
    h.identity.set(D.path, D.identity);
    const { store, open, markKeys } = await setup();
    await advance(2_000);
    await open(D.path);
    await advance(100);
    act(() => {
      store.retargetRepoTab(B.identity, D);
    });
    await advance(100);
    expect(markKeys()).not.toContain(key(B));
    const atRepoint = statusCalls(B.path);
    await advance(31_000);
    expect(statusCalls(B.path)).toBe(atRepoint);
    expect(statusCalls(D.path)).toBe(0);
  });

  it("a relocated tab's watcher moves to the new folder", async () => {
    seed([A]);
    const MOVED = "C:/Moved/ta";
    h.identity.set(MOVED, A.identity);
    const { store } = await setup();
    await advance(1_000);
    expect(statusCalls(A.path)).toBe(1);
    await act(async () => {
      await store.rehomeRepoTabs(A.path, MOVED, A.identity);
    });
    await advance(1_000);
    expect(statusCalls(MOVED)).toBe(1);
    await advance(31_000);
    expect(statusCalls(A.path)).toBe(1);
  });

  it("a tab moved off its Git folder is watched on the checkout, its boundary unchanged", async () => {
    const GIT = "C:/R/proj/.bare";
    const CHECKOUT = "C:/R/proj/main";
    seed([A, { identity: GIT, path: GIT, name: ".bare" }]);
    h.identity.set(CHECKOUT, GIT);
    const { store, marks } = await setup();
    await advance(2_000);
    expect(statusCalls(GIT)).toBe(1);
    const boundary = marks.getTabBoundary(GIT);
    expect(boundary?.at).toBe(T0);
    await act(async () => {
      await store.healRepoTab({ path: CHECKOUT, name: "main" });
    });
    await advance(2_000);
    expect(statusCalls(CHECKOUT)).toBe(1);
    expect(marks.getTabBoundary(GIT)).toEqual(boundary);
    await advance(31_000);
    expect(statusCalls(GIT)).toBe(1);
    expect(statusCalls(CHECKOUT)).toBe(2);
  });

  it("a reorder across the cap swaps which tab is watched", async () => {
    const list = tabs(9);
    seed(list);
    const { store } = await setup();
    await advance(8_000);
    expect(statusCalls(list[8].path)).toBe(0);
    await act(async () => {
      await store.moveRepoTab(list[8].identity, 0);
    });
    await advance(100);
    expect(statusCalls(list[8].path)).toBe(1);
    const dropped = statusCalls(list[7].path);
    await advance(31_000);
    expect(statusCalls(list[7].path)).toBe(dropped);
    expect(statusCalls(list[0].path)).toBeGreaterThan(1);
  });

  it("a tab healed in place to a new identity is watched under that identity", async () => {
    seed([A, B]);
    const HEALED = "C:/R/ta/.git-new";
    const { store, marks, markKeys } = await setup();
    await advance(2_000);
    expect(markKeys()).toContain(key(A));
    h.identity.set(A.path, HEALED);
    await act(async () => {
      await store.addRepoTab({ path: A.path, name: "ta" });
    });
    expect(store.getRepoTabs().map((t) => t.identity)).toEqual([
      HEALED,
      B.identity,
    ]);
    await advance(1_000);
    expect(markKeys()).not.toContain(key(A));
    expect(markKeys()).toContain(HEALED.toLowerCase());
    expect(marks.getTabBoundary(HEALED)?.at).toBe(T0 + 2_000);
  });

  it("an added tab gets its boundary and a watcher", async () => {
    seed([A]);
    const E = tab("e");
    h.identity.set(E.path, E.identity);
    const { store, marks, markOf } = await setup();
    await advance(2_000);
    await act(async () => {
      await store.addRepoTab({ path: E.path, name: E.name });
    });
    expect(marks.getTabBoundary(E.identity)?.at).toBe(T0 + 2_000);
    await advance(100);
    expect(statusCalls(E.path)).toBe(1);
    // The watcher's status read answered: its count is the one changed file.
    expect(markOf(E)?.count).toBe(1);
  });

  it("a close whose write fails restores the tab's watcher", async () => {
    seed([A, B]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, markKeys } = await setup();
    await advance(2_000);
    h.failWrite = true;
    await act(async () => {
      await store.closeRepoTab(B.identity);
    });
    expect(store.getRepoTabs()).toEqual([A, B]);
    await advance(1_000);
    expect(markKeys()).toContain(key(B));
    const atRollback = statusCalls(B.path);
    await advance(30_000);
    expect(statusCalls(B.path)).toBeGreaterThan(atRollback);
  });

  it("a close whose write fails keeps the tab's dot boundary and place", async () => {
    seed([A, B]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks } = await setup();
    const places = await import("@/lib/stores/repo-place");
    await advance(2_000);
    act(() =>
      marks.moveTabBoundary(B.identity, {
        at: T0 - 5_000,
        ackedRuns: new Set([4]),
      }),
    );
    places.saveRepoPlace(B.identity, PLACE_B);
    await advance(1_000);
    h.failWrite = true;
    await act(async () => {
      await store.closeRepoTab(B.identity);
    });
    await advance(1_000);
    const kept = marks.getTabBoundary(B.identity);
    expect(kept?.at).toBe(T0 - 5_000);
    expect([...(kept?.ackedRuns ?? [])]).toEqual([4]);
    expect(places.takeRepoPlace(B.identity)).toBe(PLACE_B);
  });

  it("a failed close's rollback restores nothing an earlier change parked", async () => {
    seed([A, B]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks } = await setup();
    const places = await import("@/lib/stores/repo-place");
    await advance(2_000);
    act(() =>
      marks.moveTabBoundary(B.identity, {
        at: T0 - 5_000,
        ackedRuns: new Set([4]),
      }),
    );
    places.saveRepoPlace(B.identity, PLACE_B);
    // B's close saves, which parks B's boundary and place under that change.
    await act(async () => {
      await store.closeRepoTab(B.identity);
    });
    const deliveries: { ids: string[]; delivery?: TabsDelivery }[] = [];
    const stopRecording = store.onRepoTabsChange((tabs, delivery) => {
      deliveries.push({ ids: tabs.map((t) => t.identity), delivery });
    });
    let release: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.failNext = 1;
    let closing: Promise<unknown> = Promise.resolve();
    act(() => {
      closing = store.closeRepoTab(A.identity);
    });
    await advance(100);
    // Re-keys A's tab to B's identity. The view no longer lists A, so this
    // re-lists B only when A's failed close is taken back out beneath it.
    let rehoming: Promise<unknown> = Promise.resolve();
    act(() => {
      rehoming = store.rehomeRepoTabs(A.path, A.path, B.identity);
    });
    await advance(100);
    // Only `advance` moves the clock, so the rollback re-lists B at this time.
    const relistAt = Date.now();
    await act(async () => {
      release();
      await closing;
      await rehoming;
    });
    await advance(100);
    stopRecording();
    // B is first re-listed by the rollback of A's close, under that close's id.
    const closeA = deliveries[0]?.delivery;
    expect(closeA?.rollback).toBe(false);
    expect(closeA?.change).toBeDefined();
    const relist = deliveries.find((d) => d.ids.includes(B.identity));
    expect(relist?.delivery).toEqual({
      rollback: true,
      change: closeA?.change,
    });
    expect(store.getRepoTabs().map((t) => t.identity)).toEqual([B.identity]);
    // B's park is discarded, so the host gives it a fresh boundary at the re-list.
    const fresh = marks.getTabBoundary(B.identity);
    expect(fresh?.at).toBe(relistAt);
    expect(fresh?.ackedRuns.size).toBe(0);
    expect(places.takeRepoPlace(B.identity)).toBeNull();
  });

  it("closing a tab and then the others, both saves failing, keeps both tabs' boundaries and places", async () => {
    seed([A, B, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks } = await setup();
    const places = await import("@/lib/stores/repo-place");
    const PLACE_C = { path: "C:/R/tc" } as unknown as RepoPlace;
    await advance(2_000);
    act(() => {
      marks.moveTabBoundary(B.identity, {
        at: T0 - 5_000,
        ackedRuns: new Set([4]),
      });
      marks.moveTabBoundary(C.identity, {
        at: T0 - 7_000,
        ackedRuns: new Set([6]),
      });
    });
    places.saveRepoPlace(B.identity, PLACE_B);
    places.saveRepoPlace(C.identity, PLACE_C);
    let release: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.failNext = 2;
    // B's close parks B, then closing the others parks C; neither save lands.
    let closingB: Promise<unknown> = Promise.resolve();
    let closingOthers: Promise<unknown> = Promise.resolve();
    act(() => {
      closingB = store.closeRepoTab(B.identity);
      closingOthers = store.closeOtherRepoTabs(A.identity);
    });
    await advance(100);
    expect(store.getRepoTabs()).toEqual([A]);
    await act(async () => {
      release();
      await closingB;
      await closingOthers;
    });
    await advance(100);
    expect(store.getRepoTabs()).toEqual([A, B, C]);
    const keptB = marks.getTabBoundary(B.identity);
    expect(keptB?.at).toBe(T0 - 5_000);
    expect([...(keptB?.ackedRuns ?? [])]).toEqual([4]);
    const keptC = marks.getTabBoundary(C.identity);
    expect(keptC?.at).toBe(T0 - 7_000);
    expect([...(keptC?.ackedRuns ?? [])]).toEqual([6]);
    expect(places.takeRepoPlace(B.identity)).toBe(PLACE_B);
    expect(places.takeRepoPlace(C.identity)).toBe(PLACE_C);
  });

  it("a failed close's park stays gone once another change saved the tab's removal", async () => {
    // With C listed, closing the others still changes the view once B is hidden.
    seed([A, B, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks } = await setup();
    const places = await import("@/lib/stores/repo-place");
    await advance(2_000);
    act(() =>
      marks.moveTabBoundary(B.identity, {
        at: T0 - 5_000,
        ackedRuns: new Set([4]),
      }),
    );
    places.saveRepoPlace(B.identity, PLACE_B);
    let release: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.failNext = 1;
    // B's close fails while closing the others also hides B, and that save lands.
    let closingB: Promise<unknown> = Promise.resolve();
    let closingOthers: Promise<unknown> = Promise.resolve();
    act(() => {
      closingB = store.closeRepoTab(B.identity);
      closingOthers = store.closeOtherRepoTabs(A.identity);
    });
    await advance(100);
    await act(async () => {
      release();
      await closingB;
      await closingOthers;
    });
    expect(store.getRepoTabs()).toEqual([A]);
    // A failed close of A under a re-home that re-keys A's tab to B: the close's
    // rollback re-lists B.
    const deliveries: { ids: string[]; delivery?: TabsDelivery }[] = [];
    const stopRecording = store.onRepoTabsChange((tabs, delivery) => {
      deliveries.push({ ids: tabs.map((t) => t.identity), delivery });
    });
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.failNext = 1;
    let closingA: Promise<unknown> = Promise.resolve();
    act(() => {
      closingA = store.closeRepoTab(A.identity);
    });
    await advance(100);
    let rehoming: Promise<unknown> = Promise.resolve();
    act(() => {
      rehoming = store.rehomeRepoTabs(A.path, A.path, B.identity);
    });
    await advance(100);
    const relistAt = Date.now();
    await act(async () => {
      release();
      await closingA;
      await rehoming;
    });
    await advance(100);
    stopRecording();
    const relist = deliveries.find((d) => d.ids.includes(B.identity));
    expect(relist?.delivery?.rollback).toBe(true);
    expect(store.getRepoTabs().map((t) => t.identity)).toEqual([B.identity]);
    const fresh = marks.getTabBoundary(B.identity);
    expect(fresh?.at).toBe(relistAt);
    expect(fresh?.ackedRuns.size).toBe(0);
    expect(places.takeRepoPlace(B.identity)).toBeNull();
  });

  it("a failed close's park stays gone when another window re-adds the tab after its removal saved", async () => {
    seed([A, B, C]);
    const D = tab("d");
    h.identity.set(D.path, D.identity);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks } = await setup();
    const places = await import("@/lib/stores/repo-place");
    await advance(2_000);
    act(() =>
      marks.moveTabBoundary(B.identity, {
        at: T0 - 5_000,
        ackedRuns: new Set([4]),
      }),
    );
    places.saveRepoPlace(B.identity, PLACE_B);
    let release: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.failNext = 1;
    // B's close fails while closing the others hides B, and that save lands.
    let closingB: Promise<unknown> = Promise.resolve();
    let closingOthers: Promise<unknown> = Promise.resolve();
    act(() => {
      closingB = store.closeRepoTab(B.identity);
      closingOthers = store.closeOtherRepoTabs(A.identity);
    });
    await advance(100);
    await act(async () => {
      release();
      await closingB;
      await closingOthers;
    });
    expect(store.getRepoTabs()).toEqual([A]);
    // Another window adds B back. Adding D here saves the disk list with B in
    // it, while closing the others again keeps B out of the view; then that
    // close fails, and its rollback re-lists B.
    h.disk.set("tabs", [A, B]);
    const deliveries: { ids: string[]; delivery?: TabsDelivery }[] = [];
    const stopRecording = store.onRepoTabsChange((tabs, delivery) => {
      deliveries.push({ ids: tabs.map((t) => t.identity), delivery });
    });
    let releaseAdd: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      releaseAdd = resolve;
    });
    let adding: Promise<unknown> = Promise.resolve();
    act(() => {
      adding = store.addRepoTab({ path: D.path, name: D.name });
    });
    await advance(100);
    act(() => {
      closingOthers = store.closeOtherRepoTabs(A.identity);
    });
    await advance(100);
    let releaseClose: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    await act(async () => {
      releaseAdd();
      await adding;
    });
    expect(h.disk.get("tabs")).toEqual([A, B, D]);
    expect(store.getRepoTabs()).toEqual([A]);
    h.failNext = 1;
    const relistAt = Date.now();
    await act(async () => {
      releaseClose();
      await closingOthers;
    });
    await advance(100);
    stopRecording();
    const relist = deliveries.find((d) => d.ids.includes(B.identity));
    expect(relist?.delivery?.rollback).toBe(true);
    expect(store.getRepoTabs()).toEqual([A, B, D]);
    const fresh = marks.getTabBoundary(B.identity);
    expect(fresh?.at).toBe(relistAt);
    expect(fresh?.ackedRuns.size).toBe(0);
    expect(places.takeRepoPlace(B.identity)).toBeNull();
  });

  it("a failed add's park stays gone when another window adds the tab and a save here merges it", async () => {
    seed([A, C]);
    const D = tab("d");
    h.identity.set(B.path, B.identity);
    h.identity.set(D.path, D.identity);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks } = await setup();
    const places = await import("@/lib/stores/repo-place");
    await advance(2_000);
    // B's add shows, gets a boundary and a place, then its save fails.
    let releaseFirst: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    h.failNext = 1;
    let adding: Promise<unknown> = Promise.resolve();
    act(() => {
      adding = store
        .addRepoTab({ path: B.path, name: B.name })
        .catch(() => undefined);
    });
    await advance(100);
    act(() =>
      marks.moveTabBoundary(B.identity, {
        at: T0 - 5_000,
        ackedRuns: new Set([4]),
      }),
    );
    places.saveRepoPlace(B.identity, PLACE_B);
    await act(async () => {
      releaseFirst();
      await adding;
    });
    expect(store.getRepoTabs()).toEqual([A, C]);
    // Another window adds B. Adding D here saves the disk list with B in it,
    // while closing the others keeps B out of the view; then that close fails,
    // and its rollback lists B.
    h.disk.set("tabs", [A, C, B]);
    const deliveries: { ids: string[]; delivery?: TabsDelivery }[] = [];
    const stopRecording = store.onRepoTabsChange((tabs, delivery) => {
      deliveries.push({ ids: tabs.map((t) => t.identity), delivery });
    });
    let releaseAdd: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      releaseAdd = resolve;
    });
    act(() => {
      adding = store.addRepoTab({ path: D.path, name: D.name });
    });
    await advance(100);
    let closingOthers: Promise<unknown> = Promise.resolve();
    act(() => {
      closingOthers = store.closeOtherRepoTabs(A.identity);
    });
    await advance(100);
    let releaseClose: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    await act(async () => {
      releaseAdd();
      await adding;
    });
    expect(h.disk.get("tabs")).toEqual([A, C, B, D]);
    expect(store.getRepoTabs()).toEqual([A]);
    h.failNext = 1;
    const relistAt = Date.now();
    await act(async () => {
      releaseClose();
      await closingOthers;
    });
    await advance(100);
    stopRecording();
    const relist = deliveries.find((d) => d.ids.includes(B.identity));
    expect(relist?.delivery?.rollback).toBe(true);
    expect(store.getRepoTabs()).toEqual([A, C, B, D]);
    const fresh = marks.getTabBoundary(B.identity);
    expect(fresh?.at).toBe(relistAt);
    expect(fresh?.ackedRuns.size).toBe(0);
    expect(places.takeRepoPlace(B.identity)).toBeNull();
  });

  it("this window's own add and then a failed close keep the tab's boundary and place", async () => {
    seed([A]);
    h.identity.set(B.path, B.identity);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks } = await setup();
    const places = await import("@/lib/stores/repo-place");
    await advance(2_000);
    let releaseAdd: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      releaseAdd = resolve;
    });
    let adding: Promise<unknown> = Promise.resolve();
    act(() => {
      adding = store.addRepoTab({ path: B.path, name: B.name });
    });
    await advance(100);
    act(() =>
      marks.moveTabBoundary(B.identity, {
        at: T0 - 5_000,
        ackedRuns: new Set([4]),
      }),
    );
    places.saveRepoPlace(B.identity, PLACE_B);
    let closing: Promise<unknown> = Promise.resolve();
    act(() => {
      closing = store.closeRepoTab(B.identity);
    });
    await advance(100);
    // The close took B out of the view before either save ran.
    expect(store.getRepoTabs()).toEqual([A]);
    let releaseClose: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    await act(async () => {
      releaseAdd();
      await adding;
    });
    expect(h.disk.get("tabs")).toEqual([A, B]);
    h.failNext = 1;
    let closed: unknown;
    await act(async () => {
      releaseClose();
      closed = await closing;
    });
    // The close reports the injected write failure.
    expect(closed).toMatchObject({ error: new Error("disk full") });
    await advance(100);
    expect(store.getRepoTabs()).toEqual([A, B]);
    const kept = marks.getTabBoundary(B.identity);
    expect(kept?.at).toBe(T0 - 5_000);
    expect([...(kept?.ackedRuns ?? [])]).toEqual([4]);
    expect(places.takeRepoPlace(B.identity)).toBe(PLACE_B);
  });

  it("a saved close and a deliberate re-add start the tab's boundary fresh", async () => {
    seed([A, B]);
    const { store, marks } = await setup();
    await advance(2_000);
    act(() =>
      marks.moveTabBoundary(B.identity, {
        at: T0 - 5_000,
        ackedRuns: new Set([4]),
      }),
    );
    await act(async () => {
      await store.closeRepoTab(B.identity);
    });
    await advance(1_000);
    const addedAt = Date.now();
    await act(async () => {
      await store.addRepoTab({ path: B.path, name: B.name });
    });
    const fresh = marks.getTabBoundary(B.identity);
    expect(fresh?.at).toBe(addedAt);
    expect([...(fresh?.ackedRuns ?? [])]).toEqual([]);
  });

  it("closing the current tab with a failed write restores its boundary at the close", async () => {
    seed([A, B]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks, open } = await setup();
    await advance(2_000);
    await open(A.path);
    await advance(5_000);
    expect(marks.getTabBoundary(A.identity)?.at).toBe(T0);
    let release: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.failWrite = true;
    const closedAt = Date.now();
    let closing: Promise<unknown> = Promise.resolve();
    act(() => {
      closing = store.closeRepoTab(A.identity);
    });
    await advance(100);
    await act(async () => {
      release();
      await closing;
    });
    expect(store.getRepoTabs()).toEqual([A, B]);
    expect(marks.getTabBoundary(A.identity)?.at).toBe(closedAt);
  });

  it("a failed add restores no boundary, and a later add starts fresh", async () => {
    seed([A]);
    const E = tab("e");
    h.identity.set(E.path, E.identity);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, marks } = await setup();
    await advance(2_000);
    const aBefore = marks.getTabBoundary(A.identity);
    let release: () => void = () => undefined;
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.failWrite = true;
    let adding: Promise<unknown> = Promise.resolve();
    act(() => {
      adding = store
        .addRepoTab({ path: E.path, name: E.name })
        .catch(() => undefined);
    });
    await advance(100);
    // The optimistic add rendered, so the host gave E a boundary.
    expect(store.getRepoTabs().map((t) => t.identity)).toContain(E.identity);
    expect(marks.getTabBoundary(E.identity)).toBeDefined();
    await act(async () => {
      release();
      await adding;
    });
    expect(store.getRepoTabs()).toEqual([A]);
    expect(marks.getTabBoundary(E.identity)).toBeUndefined();
    expect(marks.getTabBoundary(A.identity)).toBe(aBefore);
    await advance(1_000);
    h.failWrite = false;
    const addedAt = Date.now();
    await act(async () => {
      await store.addRepoTab({ path: E.path, name: E.name });
    });
    expect(marks.getTabBoundary(E.identity)?.at).toBe(addedAt);
  });

  it("a tab list that loads after the host mounted gets its watchers", async () => {
    seed([A, B]);
    const { store } = await setup({ load: false });
    await advance(100);
    expect(h.calls.filter((c) => c.cmd === "git_status")).toEqual([]);
    await act(async () => {
      await store.loadRepoTabs();
    });
    await advance(1_100);
    expect(statusCalls(A.path)).toBe(1);
    expect(statusCalls(B.path)).toBe(1);
  });
});
