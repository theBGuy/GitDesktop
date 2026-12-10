import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi, UseBoundStore } from "zustand";
import type { AutomationsConfigV2 } from "@/lib/automations/types";
import type { FileEntry, RepoStatus } from "@/lib/git/types";
import type { WorkflowRun } from "@/lib/github/actions";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";
import type { AppNotification } from "@/lib/stores/notifications";
import type { ActiveRun } from "@/lib/stores/taskRun";

// The watcher over the real tab store, marks module and coverage registry. The
// store file is one in-memory map; the identity resolver is a map; the backend is a
// transport answering the five commands a watcher reaches. Each case re-imports the
// app modules, so the tab store starts unloaded and the transport it installs is the
// one those modules call.
const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  identity: new Map<string, string>(),
  forgeReady: true,
  aiEnabled: true,
  automations: undefined as AutomationsConfigV2 | undefined,
  watchPrHeads: vi.fn(),
  writes: [] as { count: number | null; unread: number }[],
  notif: null as unknown as UseBoundStore<
    StoreApi<{ items: AppNotification[] }>
  >,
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
  repoIdentityStrict: async (repo: string) => {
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
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  forgeFeatureReady: () => h.forgeReady,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { notifications: {}, reviewDraftPrs: false } }),
  useAiEnabled: () => h.aiEnabled,
}));
vi.mock("@/lib/notifications/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/queries")>()),
  useNotificationOverrides: () => ({ data: {}, isError: false }),
  useRepoNotificationOverride: () => undefined,
}));
vi.mock("@/lib/notifications/overrides", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/overrides")>()),
  anyChannelOn: () => true,
  effectiveChecksScope: () => "mine",
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/automations/queries", () => ({
  useAutomations: () => ({ data: h.automations }),
}));
vi.mock("@/lib/automations/sync", () => ({
  maybeFireSync: vi.fn(),
  maybeCatchUpMissedOpen: vi.fn(),
}));
vi.mock("@/features/pulls/useWatchPrHeads", () => ({
  useWatchPrHeads: h.watchPrHeads,
}));
vi.mock("@/lib/stores/notifications", async (importOriginal) => {
  const { create } = await import("zustand");
  h.notif = create<{ items: AppNotification[] }>(() => ({ items: [] }));
  return {
    ...(await importOriginal<typeof import("@/lib/stores/notifications")>()),
    useNotifications: () => h.notif((s) => s.items),
  };
});

const MAIN = "C:/Repos/demo";
const IDENT = "C:/Repos/demo/.git";
// The same identity spelled the way another source spells it.
const IDENT_ALT = "c:\\repos\\DEMO\\.git";
const FOLDER = "C:/Repos/demo-wt";
const SIBLING = "C:/Repos/demo-sib";
const OTHER_MAIN = "C:/Other/app";
const OTHER_IDENT = "C:/Other/app/.git";
const A: RepoTabEntry = { identity: IDENT, path: MAIN, name: "demo" };
const B: RepoTabEntry = {
  identity: OTHER_IDENT,
  path: OTHER_MAIN,
  name: "app",
};
const KEY = "c:/repos/demo/.git";

/** Backend answers per command; `calls` records every command with its folder. */
const backend = {
  status: (_repo: string): RepoStatus => statusOf(entries(1)),
  forgeStatus: (): unknown => ({ provider: "github", login: "me" }),
  runs: (): WorkflowRun[] => [],
  calls: [] as { cmd: string; repoPath: unknown }[],
};

function entries(n: number): FileEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    path: `f${i}.txt`,
    staged: null,
    unstaged: "modified",
  }));
}

function statusOf(list: FileEntry[]): RepoStatus {
  return {
    branch: {
      name: "feat",
      upstream: "origin/feat",
      upstreamGone: false,
      upstreamRemote: "origin",
      upstreamBranch: "feat",
    },
    entries: list,
  } as unknown as RepoStatus;
}

const callsOf = (cmd: string, repo = FOLDER) =>
  backend.calls.filter((c) => c.cmd === cmd && c.repoPath === repo).length;

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function setup() {
  vi.resetModules();
  // Records every mark the watcher hands the store, so a write made with a stale
  // boundary shows even when a later write corrects it. Registered per case: a
  // `vi.mock` factory's module outlives the reset, with the previous case's store.
  vi.doMock("@/features/repo-tabs/tab-marks", async (importOriginal) => {
    const real =
      await importOriginal<typeof import("@/features/repo-tabs/tab-marks")>();
    return {
      ...real,
      setTabMark: (...args: Parameters<typeof real.setTabMark>) => {
        h.writes.push({ count: args[2].count, unread: args[2].unread });
        real.setTabMark(...args);
      },
    };
  });
  const transport = await import("@/lib/transport");
  transport.installTransport({
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      backend.calls.push({ cmd, repoPath: args?.repoPath });
      switch (cmd) {
        case "git_status":
          return backend.status(String(args?.repoPath));
        case "forge_status":
          return backend.forgeStatus();
        case "git_remote_branches":
          return [{ name: "main" }];
        case "forge_ci_run_list":
          return backend.runs();
        case "forge_pr_poll":
          return [];
        default:
          throw new Error(`unmocked command: ${cmd}`);
      }
    },
  } as Parameters<typeof transport.installTransport>[0]);
  const store = await import("@/lib/repo-tabs/store");
  const marks = await import("@/features/repo-tabs/tab-marks");
  const watch = await import("@/lib/repo-tabs/watch");
  const taskRuns = await import("@/lib/stores/taskRun");
  const { HiddenTabWatcher } = await import(
    "@/features/repo-tabs/HiddenTabWatcher"
  );
  await store.loadRepoTabs();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (folder = FOLDER) => (
    <QueryClientProvider client={client}>
      <HiddenTabWatcher identity={IDENT} folder={folder} mainPath={MAIN} />
    </QueryClientProvider>
  );
  /** The current marks map, as the strip would read it. */
  const markOf = () => {
    let snapshot: ReturnType<typeof marks.useTabMarks> = new Map();
    const Probe = () => {
      snapshot = marks.useTabMarks();
      return null;
    };
    render(<Probe />).unmount();
    return snapshot.get(KEY);
  };
  return {
    store,
    marks,
    watch,
    taskRuns,
    client,
    ui,
    markOf,
    HiddenTabWatcher,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  h.disk.clear();
  h.disk.set("tabs", [A, B]);
  h.identity.clear();
  h.identity.set(MAIN, IDENT);
  h.identity.set(FOLDER, IDENT);
  h.identity.set(SIBLING, IDENT);
  h.identity.set(OTHER_MAIN, OTHER_IDENT);
  h.forgeReady = true;
  h.aiEnabled = true;
  h.automations = undefined;
  h.watchPrHeads.mockClear();
  h.writes = [];
  h.notif?.setState({ items: [] });
  backend.status = () => statusOf(entries(1));
  backend.forgeStatus = () => ({ provider: "github", login: "me" });
  backend.runs = () => [];
  backend.calls = [];
});

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

describe("HiddenTabWatcher: the count", () => {
  it("reads its folder's status once at mount and once per 30 s tick, never at 5 s", async () => {
    const { ui, markOf } = await setup();
    render(ui());
    await advance(1_000);
    expect(callsOf("git_status")).toBe(1);
    expect(markOf()?.count).toBe(1);
    await advance(5_000);
    expect(callsOf("git_status")).toBe(1);
    await advance(24_000);
    expect(callsOf("git_status")).toBe(2);
    await advance(30_000);
    expect(callsOf("git_status")).toBe(3);
    expect(callsOf("git_status", MAIN)).toBe(0);
  });

  it("does not tick while the page is hidden", async () => {
    const { ui } = await setup();
    render(ui());
    await advance(1_000);
    expect(callsOf("git_status")).toBe(1);
    focusManager.setFocused(false);
    await advance(60_000);
    expect(callsOf("git_status")).toBe(1);
  });

  it.each([
    ["no entries", [] as FileEntry[], 0],
    [
      "a file staged and unstaged",
      [{ path: "a", staged: "modified", unstaged: "modified" }] as FileEntry[],
      1,
    ],
    [
      "untracked, conflicted and renamed",
      [
        { path: "u", staged: null, unstaged: "untracked" },
        { path: "c", staged: "conflicted", unstaged: "conflicted" },
        { path: "r", origPath: "q", staged: "renamed", unstaged: null },
      ] as FileEntry[],
      3,
    ],
    [
      "a staged deletion beside its untracked copy, and another file",
      [
        { path: "a", staged: "deleted", unstaged: null },
        { path: "a", staged: null, unstaged: "untracked" },
        { path: "b", staged: null, unstaged: "modified" },
      ] as FileEntry[],
      2,
    ],
    ["99 entries", entries(99), 99],
    ["100 entries", entries(100), 100],
  ])("counts each changed file once: %s", async (_name, list, expected) => {
    backend.status = () => statusOf(list);
    const { ui, markOf } = await setup();
    render(ui());
    await advance(1_000);
    expect(markOf()?.count).toBe(expected);
  });

  it("a failed latest read shows no count, and the next good read restores it", async () => {
    const { ui, markOf } = await setup();
    render(ui());
    await advance(1_000);
    expect(markOf()?.count).toBe(1);
    backend.status = () => {
      throw new Error("git failed");
    };
    await advance(30_000);
    expect(markOf()?.count).toBeNull();
    backend.status = () => statusOf(entries(2));
    await advance(30_000);
    expect(markOf()?.count).toBe(2);
  });
});

describe("HiddenTabWatcher: notifiers", () => {
  it("polls its folder's run list at 45 s while a run is in progress", async () => {
    // An active run would put the run-age ladder at 8 s.
    backend.runs = () => [
      {
        id: 1,
        number: 1,
        displayTitle: "Run 1",
        status: "in_progress",
        conclusion: "",
        workflowName: "CI",
        headBranch: "feat",
        event: "push",
        createdAt: new Date(Date.now()).toISOString(),
        startedAt: "",
        updatedAt: "",
        url: "",
        headSha: "abc",
        workflowDatabaseId: 1,
        actor: null,
      },
    ];
    const { ui } = await setup();
    render(ui());
    await advance(1_000);
    expect(callsOf("forge_ci_run_list")).toBe(1);
    // Shortly before and just after the second read is due, 45 s after the first.
    await advance(43_000);
    expect(callsOf("forge_ci_run_list")).toBe(1);
    await advance(2_000);
    expect(callsOf("forge_ci_run_list")).toBe(2);
  });

  it("hands the notifier no upstream once its remote branch is gone", async () => {
    const live = statusOf([]);
    backend.status = () => ({
      ...live,
      branch: { ...live.branch, upstreamGone: true },
    });
    const { ui } = await setup();
    render(ui());
    await advance(1_000);
    // The gate falls back to the remote list, which holds only another branch.
    expect(callsOf("git_remote_branches")).toBe(1);
    expect(callsOf("forge_ci_run_list")).toBe(0);
  });

  it("mounts the PR notifier on its folder and never the head watcher", async () => {
    const { ui } = await setup();
    render(ui());
    await advance(1_000);
    expect(callsOf("forge_pr_poll")).toBe(1);
    expect(h.watchPrHeads).not.toHaveBeenCalled();
    expect(
      backend.calls
        .filter((c) => c.cmd !== "forge_status")
        .every((c) => c.repoPath === FOLDER),
    ).toBe(true);
  });

  it("notes its PR poll with the rule flags, and a later flag at the same poll", async () => {
    h.automations = {
      schemaVersion: 2,
      lifecycles: { "pr-sync": { actions: { general: { enabled: true } } } },
      repos: {},
    } as AutomationsConfigV2;
    const { ui, watch, client } = await setup();
    const view = render(ui());
    expect(watch.watcherCovers(IDENT_ALT, Date.now())).toBeNull();
    await advance(1_000);
    const polledAt =
      client.getQueryState(["repo", FOLDER, "pr-poll"])?.dataUpdatedAt ?? 0;
    expect(polledAt).toBeGreaterThan(0);
    expect(watch.watcherCovers(IDENT_ALT, Date.now())).toEqual({
      prSync: true,
      prOpen: false,
      folder: FOLDER,
    });
    h.automations = {
      schemaVersion: 2,
      lifecycles: {
        "pr-sync": { actions: { general: { enabled: true } } },
        "pr-open": { actions: { general: { enabled: true } } },
      },
      repos: {},
    } as AutomationsConfigV2;
    view.rerender(ui());
    expect(watch.watcherCovers(IDENT_ALT, Date.now())).toEqual({
      prSync: true,
      prOpen: true,
      folder: FOLDER,
    });
  });

  it("an unmounted watcher's coverage ends", async () => {
    const { ui, watch } = await setup();
    const view = render(ui());
    await advance(1_000);
    expect(callsOf("forge_pr_poll")).toBe(1);
    expect(watch.watcherCovers(IDENT, Date.now())).not.toBeNull();
    view.unmount();
    expect(watch.watcherCovers(IDENT, Date.now())).toBeNull();
  });

  it("a watcher whose PR poll turns disabled stops covering at once", async () => {
    const { ui, watch } = await setup();
    const view = render(ui());
    await advance(1_000);
    expect(watch.watcherCovers(IDENT, Date.now())).not.toBeNull();
    h.forgeReady = false;
    view.rerender(ui());
    expect(watch.watcherCovers(IDENT, Date.now())).toBeNull();
  });

  it("re-reads a failed forge status every 60 s until it answers", async () => {
    let fail = true;
    backend.forgeStatus = () => {
      if (fail) throw new Error("can't reach github.com");
      return { provider: "github", login: "me" };
    };
    const { ui } = await setup();
    render(ui());
    await advance(1_000);
    expect(callsOf("forge_status")).toBe(1);
    await advance(59_000);
    expect(callsOf("forge_status")).toBe(2);
    fail = false;
    await advance(60_000);
    expect(callsOf("forge_status")).toBe(3);
    await advance(180_000);
    expect(callsOf("forge_status")).toBe(3);
  });
});

describe("HiddenTabWatcher: the dot", () => {
  const T0 = 1_000_000;
  let seq = 0;
  const row = (over: Partial<AppNotification>): AppNotification => ({
    id: `n${++seq}`,
    kind: "pr-opened",
    tone: "info",
    title: "t",
    ts: T0 + 10,
    read: false,
    repoPath: FOLDER,
    repoName: "demo-wt",
    ...over,
  });
  const run = (
    token: number,
    folder: string,
    status: ActiveRun["status"],
    seen = false,
  ) =>
    ({
      task: { id: `t${token}`, name: "build" },
      args: "",
      token,
      status,
      code: 0,
      folder,
      repoName: "demo",
      startedAt: T0 - 100,
      seen,
    }) as unknown as ActiveRun;

  it("counts rows and finished tasks of its repository after the boundary", async () => {
    const { ui, marks, taskRuns, markOf } = await setup();
    const rows = [
      row({ repoId: IDENT_ALT }),
      row({ repoPath: "C:\\Repos\\Demo-WT" }),
      row({ repoPath: MAIN }),
      row({ repoPath: "C:/Repos/demo-sib", repoId: IDENT }),
      row({ kind: "review-ready", repoId: IDENT }),
      row({ ts: T0 - 1, repoId: IDENT }),
      row({ read: true, repoId: IDENT }),
      row({ repoId: OTHER_IDENT }),
      row({ repoPath: "C:/Other/demo-wt" }),
    ];
    h.notif.setState({ items: rows });
    taskRuns.useTaskRunStore.setState({
      runs: {
        a: run(1, MAIN, "exited"),
        b: run(2, SIBLING, "exited"),
        c: run(3, MAIN, "running"),
        d: run(4, FOLDER, "exited", true),
        e: run(5, FOLDER, "exited"),
        f: run(6, OTHER_MAIN, "exited"),
      },
    });
    marks.ensureTabBoundary(IDENT, { at: T0, ackedRuns: new Set([5]) });
    h.aiEnabled = false;
    const view = render(ui());
    await advance(1_000);
    expect(markOf()).toEqual({ count: 1, unread: 4, tasksFinished: 2 });

    h.aiEnabled = true;
    view.rerender(ui());
    await advance(0);
    expect(markOf()?.unread).toBe(5);

    act(() =>
      h.notif.setState({
        items: rows.map((r) => (r === rows[0] ? { ...r, read: true } : r)),
      }),
    );
    await advance(0);
    expect(markOf()?.unread).toBe(4);
  });

  it("counts nothing before the tab has a boundary, then reads the moved one", async () => {
    const { ui, marks, markOf } = await setup();
    h.notif.setState({ items: [row({ repoId: IDENT })] });
    render(ui());
    await advance(1_000);
    expect(markOf()).toEqual({ count: 1, unread: 0, tasksFinished: 0 });
    act(() => marks.ensureTabBoundary(IDENT, { at: T0, ackedRuns: new Set() }));
    await advance(0);
    expect(markOf()?.unread).toBe(1);
    act(() =>
      marks.moveTabBoundary(IDENT, { at: T0 + 20, ackedRuns: new Set() }),
    );
    await advance(0);
    expect(markOf()?.unread).toBe(0);
  });

  it("its first write reads a boundary moved in the same commit", async () => {
    const { marks, client, markOf, HiddenTabWatcher } = await setup();
    h.notif.setState({ items: [row({ repoId: IDENT })] });
    marks.ensureTabBoundary(IDENT, { at: T0, ackedRuns: new Set() });
    // The host's shape: leaving the tab moves its boundary in an effect cleanup,
    // and the watcher mounts in that same commit.
    function Host({ current }: { current: string | null }) {
      useEffect(
        () => () => {
          if (current !== null)
            marks.moveTabBoundary(current, {
              at: T0 + 20,
              ackedRuns: new Set(),
            });
        },
        [current],
      );
      return current === IDENT ? null : (
        <HiddenTabWatcher identity={IDENT} folder={FOLDER} mainPath={MAIN} />
      );
    }
    const tree = (current: string | null) => (
      <QueryClientProvider client={client}>
        <Host current={current} />
      </QueryClientProvider>
    );
    const view = render(tree(IDENT));
    view.rerender(tree(null));
    await advance(1_000);
    expect(markOf()?.unread).toBe(0);
    expect(h.writes.length).toBeGreaterThan(0);
    expect(h.writes.every((w) => w.unread === 0)).toBe(true);
  });
});

describe("HiddenTabWatcher: lifetime", () => {
  it("clears its mark on unmount", async () => {
    const { ui, markOf } = await setup();
    const view = render(ui());
    await advance(1_000);
    expect(markOf()).toBeDefined();
    view.unmount();
    expect(markOf()).toBeUndefined();
  });

  it("makes no PR or run-list call on its folder after unmount", async () => {
    const { ui } = await setup();
    const view = render(ui());
    await advance(1_000);
    expect(callsOf("forge_pr_poll")).toBe(1);
    expect(callsOf("forge_ci_run_list")).toBe(1);
    view.unmount();
    const prPolls = callsOf("forge_pr_poll");
    const runLists = callsOf("forge_ci_run_list");
    // Past two of the longest notifier interval (the PR poll's 60 s).
    await advance(121_000);
    expect(callsOf("forge_pr_poll")).toBe(prPolls);
    expect(callsOf("forge_ci_run_list")).toBe(runLists);
  });

  it("a write after its tab closes is refused, though the repository is listed again", async () => {
    const { ui, store, markOf, client } = await setup();
    render(ui());
    await advance(1_000);
    expect(markOf()?.count).toBe(1);
    await act(async () => {
      await store.closeRepoTab(IDENT);
    });
    expect(markOf()).toBeUndefined();
    // The same repository again, in a new cell: only the mount-time guard refuses.
    await act(async () => {
      await store.addRepoTab({ path: MAIN, name: "demo" });
    });
    expect(store.getRepoTabs().map((t) => t.identity)).toContain(IDENT);
    backend.status = () => statusOf(entries(2));
    await advance(30_000);
    expect(callsOf("git_status")).toBe(2);
    expect(
      client.getQueryData<RepoStatus>(["repo", FOLDER, "status"])?.entries,
    ).toHaveLength(2);
    expect(markOf()).toBeUndefined();

    // A watcher mounted for the new tab captures the new cell, and writes.
    render(ui());
    await advance(0);
    expect(markOf()?.count).toBe(2);
  });
});
