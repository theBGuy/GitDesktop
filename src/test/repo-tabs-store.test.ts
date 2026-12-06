import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserWorktree } from "@/lib/git/worktree";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";
import { unmockedCommands } from "./setup";

// `disk` is the store file and `cache` the plugin's in-memory copy: the first
// open reads disk, a reload re-reads it (running `onReload` first, which is how
// a test plays another instance saving), and only `save` writes it. The lock is
// a real in-process mutex and the rollback restores the cache. Each case
// re-imports the module, so its chain, view and load state start empty.
const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  cache: new Map<string, unknown>(),
  opened: false,
  onReload: null as (() => void) | null,
  failLoads: 0,
  failSave: false,
  failReload: false,
  openGate: null as Promise<void> | null,
  loads: 0,
  reloads: 0,
  sets: 0,
  saves: 0,
  lockTail: Promise.resolve() as Promise<void>,
  peek: new Map<string, string>(),
  identity: vi.fn<(repo: string) => Promise<string>>(),
  list: vi.fn<(repo: string, opts?: { prune?: boolean }) => Promise<unknown>>(),
}));

function copyInto(from: Map<string, unknown>, to: Map<string, unknown>) {
  to.clear();
  for (const [k, v] of from) to.set(k, structuredClone(v));
}

vi.mock("@/lib/plugin-store", () => {
  const store = {
    get: async (key: string) => structuredClone(h.cache.get(key)),
    set: async (key: string, value: unknown) => {
      h.sets++;
      h.cache.set(key, structuredClone(value));
    },
    save: async () => {
      h.saves++;
      if (h.failSave) throw new Error("disk full");
      copyInto(h.cache, h.disk);
    },
    entries: async () => [...h.cache.entries()],
  };
  return {
    memoizedStoreLoader: () => async () => {
      h.loads++;
      const gate = h.openGate;
      if (gate) await gate;
      if (h.failLoads > 0) {
        h.failLoads--;
        throw new Error("unreadable");
      }
      if (!h.opened) {
        h.opened = true;
        copyInto(h.disk, h.cache);
      }
      return store;
    },
    reloadToleratingEmptyStore: async () => {
      h.reloads++;
      const external = h.onReload;
      h.onReload = null;
      external?.();
      if (h.failReload) throw new Error("unreadable");
      copyInto(h.disk, h.cache);
    },
  };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => {
    const prev = h.lockTail;
    const gate: { release?: () => void } = {};
    h.lockTail = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      gate.release?.();
    }
  },
}));
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: async (_store: unknown, fn: () => Promise<unknown>) => {
    const before = new Map(h.cache);
    try {
      return await fn();
    } catch (error) {
      copyInto(before, h.cache);
      throw error;
    }
  },
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: (repo: string) => h.identity(repo),
  peekRepoIdentity: (repo: string) => h.peek.get(repo),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: (repo: string, opts?: { prune?: boolean }) =>
    h.list(repo, opts),
}));

function wt(path: string, isMain = false): UserWorktree {
  return {
    path,
    branch: isMain ? "main" : "feat",
    head: "a".repeat(40),
    isMain,
    isDetached: false,
    isLocked: false,
    lockReason: "",
    lastActivityMs: null,
  };
}

const tab = (n: number): RepoTabEntry => ({
  identity: `C:/repos/r${n}/.git`,
  path: `C:/repos/r${n}`,
  name: `r${n}`,
});
const A = tab(1);
const B = tab(2);
const C = tab(3);

// validateRepo's Windows spelling of the main checkout, and git's.
const DEMO_ID = "C:/repos/demo/.git";
const DEMO_CALLER = "C:\\repos\\demo";
const DEMO_GIT = "C:/repos/demo";
const DEMO_WT = "C:\\repos\\demo-wt";

const seed = (tabs: unknown) => h.disk.set("tabs", structuredClone(tabs));
const diskTabs = () => h.disk.get("tabs");

const fresh = async () => {
  vi.resetModules();
  return import("@/lib/repo-tabs/store");
};
type Store = Awaited<ReturnType<typeof fresh>>;

/** Records every delivery. */
function record(store: Store) {
  const deliveries: (readonly RepoTabEntry[])[] = [];
  store.onRepoTabsChange((tabs) => deliveries.push(tabs));
  return deliveries;
}

const gated = () => {
  const gate: { release: () => void } = { release: () => undefined };
  h.openGate = new Promise<void>((resolve) => {
    gate.release = () => {
      h.openGate = null;
      resolve();
    };
  });
  return gate;
};

beforeEach(() => {
  h.disk.clear();
  h.cache.clear();
  h.opened = false;
  h.onReload = null;
  h.failLoads = 0;
  h.failSave = false;
  h.failReload = false;
  h.openGate = null;
  h.loads = 0;
  h.reloads = 0;
  h.sets = 0;
  h.saves = 0;
  h.lockTail = Promise.resolve();
  h.peek.clear();
  h.identity.mockReset();
  // A main checkout's identity is its .git folder; a `-wt` folder is a linked
  // worktree of the folder without the suffix.
  h.identity.mockImplementation(
    async (p) => `${p.replace(/\\/g, "/").replace(/-wt$/, "")}/.git`,
  );
  h.list.mockReset();
  h.list.mockImplementation(async (p) => {
    const main = p.replace(/\\/g, "/").replace(/-wt$/, "");
    return main === p.replace(/\\/g, "/")
      ? [wt(main, true)]
      : [wt(main, true), wt(p.replace(/\\/g, "/"))];
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock("@/lib/stores/ui");
});

describe("import", () => {
  it("never reaches the UI store", async () => {
    vi.doMock("@/lib/stores/ui", () => {
      throw new Error("the UI store was imported");
    });
    vi.resetModules();
    // Control: the throwing mock is live.
    await expect(import("@/lib/stores/ui")).rejects.toThrow();
    await expect(import("@/lib/repo-tabs/store")).resolves.toBeDefined();
  });

  it("does nothing at import", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const commands = unmockedCommands.length;
    const store = await fresh();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.loads).toBe(0);
    expect(unmockedCommands.length).toBe(commands);
    expect(store.getRepoTabs()).toEqual([]);
    expect(store.repoTabsLoadSettled()).toBe(false);
  });

  it("starts the load from subscribe.ts", async () => {
    vi.resetModules();
    await import("@/lib/repo-tabs/subscribe");
    await vi.waitFor(() => expect(h.loads).toBe(1));
  });
});

describe("loadRepoTabs", () => {
  it("reads the file and nothing else, whatever the list holds", async () => {
    const tabs = Array.from({ length: 16 }, (_, i) => tab(i));
    seed(tabs);
    const commands = unmockedCommands.length;
    const store = await fresh();
    await store.loadRepoTabs();
    expect(store.getRepoTabs()).toEqual(tabs);
    expect(h.identity).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect(unmockedCommands.length).toBe(commands);
    expect(h.sets + h.saves).toBe(0);
  });

  it("hands back one reference until the list changes", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const before = store.getRepoTabs();
    expect(store.getRepoTabs()).toBe(before);
    store.closeRepoTab(A.identity);
    expect(store.getRepoTabs()).not.toBe(before);
  });

  it.each([
    ["no file", undefined, 0],
    ["a string", "C:/repos/demo", 1],
    ["a number", 7, 1],
    ["an object", { identity: "x" }, 1],
    ["null", null, 1],
  ])("reads %s as no tabs, writing nothing", async (_n, value, warns) => {
    if (value !== undefined) seed(value);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await expect(store.loadRepoTabs()).resolves.toBeUndefined();
    expect(store.getRepoTabs()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(warns);
    expect(h.sets + h.saves).toBe(0);
  });

  it("resolves through a store that fails to open, then a write still works", async () => {
    seed([A]);
    h.failLoads = 1;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await expect(store.loadRepoTabs()).resolves.toBeUndefined();
    expect(store.getRepoTabs()).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    expect(h.sets + h.saves).toBe(0);
    await store.addRepoTab({ path: B.path, name: B.name });
    expect(store.getRepoTabs()).toEqual([A, B]);
    expect(diskTabs()).toEqual([A, B]);
  });

  it("forgets a failed load, so the next call reads afresh", async () => {
    seed([A]);
    h.failLoads = 1;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    expect(store.getRepoTabs()).toEqual([]);
    await store.loadRepoTabs();
    expect(store.getRepoTabs()).toEqual([A]);
    const loads = h.loads;
    await store.loadRepoTabs();
    expect(h.loads).toBe(loads);
  });

  it("never writes in a session that changes nothing", async () => {
    seed([A]);
    const store = await fresh();
    const deliveries = record(store);
    await store.loadRepoTabs();
    store.closeRepoTab("C:/nope/.git");
    store.closeOtherRepoTabs("C:/nope/.git");
    store.closeOtherRepoTabs(A.identity);
    store.moveRepoTab("C:/nope/.git", 0);
    store.moveRepoTab(A.identity, 0);
    await store.addRepoTab({ path: A.path, name: A.name });
    await store.loadRepoTabs();
    expect(deliveries).toHaveLength(1);
    expect(h.sets + h.saves).toBe(0);
  });

  it("never creates the file for a session that only loads", async () => {
    const store = await fresh();
    await store.loadRepoTabs();
    expect(h.disk.has("tabs")).toBe(false);
  });
});

describe("addRepoTab", () => {
  it("appends a main checkout in the caller's spelling", async () => {
    seed([A]);
    const store = await fresh();
    const added = await store.addRepoTab({ path: DEMO_CALLER, name: "demo" });
    const entry = { identity: DEMO_ID, path: DEMO_CALLER, name: "demo" };
    expect(added).toEqual(entry);
    expect(store.getRepoTabs()).toEqual([A, entry]);
    expect(diskTabs()).toEqual([A, entry]);
    expect([...h.disk.keys()]).toEqual(["tabs"]);
    expect(h.list).toHaveBeenCalledWith(DEMO_CALLER, { prune: false });
  });

  it("stores the main folder when added from a linked worktree", async () => {
    const store = await fresh();
    const added = await store.addRepoTab({ path: DEMO_WT, name: "demo-wt" });
    expect(added).toEqual({ identity: DEMO_ID, path: DEMO_GIT, name: "demo" });
    expect(diskTabs()).toEqual([added]);
  });

  it("returns an existing tab unchanged, writing and reading nothing", async () => {
    const existing = { identity: DEMO_ID, path: DEMO_CALLER, name: "demo" };
    seed([existing]);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    expect(await store.addRepoTab({ path: DEMO_WT, name: "x" })).toEqual(
      existing,
    );
    expect(
      await store.addRepoTab({ path: "c:/Repos/Demo", name: "x" }),
    ).toEqual(existing);
    expect(store.getRepoTabs()).toEqual([existing]);
    expect(h.list).not.toHaveBeenCalled();
    expect(h.sets + h.saves).toBe(0);
    expect(deliveries).toEqual([]);
  });

  it("keeps one tab for a main checkout then a worktree of it", async () => {
    const store = await fresh();
    const first = await store.addRepoTab({ path: DEMO_CALLER, name: "demo" });
    const second = await store.addRepoTab({ path: DEMO_WT, name: "demo-wt" });
    expect(second).toEqual(first);
    expect(store.getRepoTabs()).toEqual([first]);
    expect(h.saves).toBe(1);
  });

  it("heals a tab at the same main folder under a stale identity", async () => {
    const stale = {
      identity: "D:/old/demo/.git",
      path: DEMO_CALLER,
      name: "demo",
    };
    seed([A, stale]);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    const healed = await store.addRepoTab({ path: DEMO_GIT, name: "other" });
    expect(healed).toEqual({ ...stale, identity: DEMO_ID });
    expect(store.getRepoTabs()).toEqual([A, healed]);
    expect(diskTabs()).toEqual([A, healed]);
    expect(deliveries).toEqual([[A, healed]]);
  });

  it("keeps two repositories with the same folder name apart", async () => {
    const store = await fresh();
    await store.addRepoTab({ path: "C:/work/app", name: "app" });
    await store.addRepoTab({ path: "D:/oss/app", name: "app" });
    expect(store.getRepoTabs().map((t) => t.identity)).toEqual([
      "C:/work/app/.git",
      "D:/oss/app/.git",
    ]);
  });

  it("round-trips sixteen tabs and a long non-ASCII name in order", async () => {
    const name = "Überprüfungsrepository für Ärztekammer-Schnittstellen ŽŠČ";
    const store = await fresh();
    for (let i = 15; i >= 1; i--)
      await store.addRepoTab({ path: `C:/repos/r${i}`, name: `r${i}` });
    await store.addRepoTab({ path: "C:/repos/ü", name });
    const saved = store.getRepoTabs();
    expect(saved).toHaveLength(16);
    expect(saved[15]).toEqual({
      identity: "C:/repos/ü/.git",
      path: "C:/repos/ü",
      name,
    });
    expect(diskTabs()).toEqual(saved);
    h.opened = false;
    const reloaded = await fresh();
    await reloaded.loadRepoTabs();
    expect(reloaded.getRepoTabs()).toEqual(saved);
  });

  describe("rejects, changing nothing", () => {
    const ipcDown = new Error("ipc down");
    const gitFailed = new Error("git failed");
    const failures: [
      string,
      () => void,
      { path: string; name: string },
      RegExp | Error,
    ][] = [
      [
        "an empty path",
        () => undefined,
        { path: "", name: "demo" },
        /folder and name/,
      ],
      [
        "an empty name",
        () => undefined,
        { path: DEMO_GIT, name: "" },
        /folder and name/,
      ],
      [
        "an identity that rejects",
        () => h.identity.mockRejectedValue(ipcDown),
        { path: DEMO_GIT, name: "demo" },
        ipcDown,
      ],
      [
        "an identity that is the path",
        () => h.identity.mockImplementation(async (p) => p),
        { path: DEMO_GIT, name: "demo" },
        /^C:\/repos\/demo is not a git repository\.$/,
      ],
      [
        "a list that rejects",
        () => h.list.mockRejectedValue(gitFailed),
        { path: DEMO_GIT, name: "demo" },
        gitFailed,
      ],
      [
        "a list with no main entry",
        () => h.list.mockResolvedValue([wt(DEMO_GIT)]),
        { path: DEMO_WT, name: "demo-wt" },
        /^Couldn't find the main folder of demo-wt\.$/,
      ],
      [
        "an empty list",
        () => h.list.mockResolvedValue([]),
        { path: DEMO_GIT, name: "demo" },
        /^Couldn't find the main folder of demo\.$/,
      ],
      [
        "a failed save",
        () => {
          h.failSave = true;
        },
        { path: DEMO_GIT, name: "demo" },
        /disk full/,
      ],
    ];

    it.each(failures)("on %s", async (_n, arrange, repo, error) => {
      seed([A]);
      const store = await fresh();
      await store.loadRepoTabs();
      arrange();
      const add = store.addRepoTab(repo);
      if (error instanceof Error) await expect(add).rejects.toBe(error);
      else await expect(add).rejects.toThrow(error);
      expect(store.getRepoTabs()).toEqual([A]);
      expect(diskTabs()).toEqual([A]);
    });

    it("on a missing argument", async () => {
      const store = await fresh();
      await expect(store.addRepoTab(null as never)).rejects.toThrow(
        /folder and name/,
      );
      expect(h.identity).not.toHaveBeenCalled();
    });
  });
});

describe("timing and merging", () => {
  it("lands two mutations issued together, in call order", async () => {
    seed([A, B, C]);
    const store = await fresh();
    await store.loadRepoTabs();
    store.closeRepoTab(A.identity);
    store.moveRepoTab(C.identity, 0);
    expect(store.getRepoTabs()).toEqual([C, B]);
    await vi.waitFor(() => expect(h.saves).toBe(2));
    expect(diskTabs()).toEqual([C, B]);
    expect(store.getRepoTabs()).toEqual([C, B]);
  });

  it("lands both of two adds issued together, in the order their lookups finish", async () => {
    const gate: { release: () => void } = { release: () => undefined };
    h.identity.mockImplementation(async (p) => {
      if (p === A.path)
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      return `${p}/.git`;
    });
    const store = await fresh();
    const addA = store.addRepoTab({ path: A.path, name: A.name });
    const addB = store.addRepoTab({ path: B.path, name: B.name });
    // A's lookup is held: B, called second, lands first.
    await vi.waitFor(() => expect(diskTabs()).toEqual([B]));
    expect(store.getRepoTabs()).toEqual([B]);
    gate.release();
    await expect(Promise.all([addA, addB])).resolves.toEqual([A, B]);
    expect(store.getRepoTabs()).toEqual([B, A]);
    expect(diskTabs()).toEqual([B, A]);
  });

  it("waits for a launch load still opening before an add", async () => {
    seed([A, B]);
    const gate = gated();
    const store = await fresh();
    const deliveries = record(store);
    const load = store.loadRepoTabs();
    const add = store.addRepoTab({ path: C.path, name: C.name });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.list).not.toHaveBeenCalled();
    gate.release();
    await Promise.all([load, add]);
    expect(store.getRepoTabs()).toEqual([A, B, C]);
    expect(diskTabs()).toEqual([A, B, C]);
    // No delivery ever omitted a disk tab.
    expect(deliveries.length).toBeGreaterThan(0);
    for (const tabs of deliveries)
      expect(tabs.map((t) => t.identity)).toEqual(
        expect.arrayContaining([A.identity, B.identity]),
      );
  });

  it("adds after a launch load that failed, bringing the disk tabs in", async () => {
    seed([A, B]);
    h.failLoads = 1;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const gate = gated();
    const store = await fresh();
    const load = store.loadRepoTabs();
    const add = store.addRepoTab({ path: C.path, name: C.name });
    gate.release();
    await load;
    await add;
    expect(store.getRepoTabs()).toEqual([A, B, C]);
    expect(diskTabs()).toEqual([A, B, C]);
  });

  it("keeps a tab another instance saved since this one's load", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    h.onReload = () => h.disk.set("tabs", [A, B]);
    await store.addRepoTab({ path: C.path, name: C.name });
    expect(diskTabs()).toEqual([A, B, C]);
    expect(store.getRepoTabs()).toEqual([A, B, C]);
  });

  it("drops a tab another instance closed since this one's load", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    h.onReload = () => h.disk.set("tabs", [A]);
    await store.addRepoTab({ path: C.path, name: C.name });
    expect(diskTabs()).toEqual([A, C]);
    expect(store.getRepoTabs()).toEqual([A, C]);
  });
});

describe("failed writes", () => {
  it("reverts a close whose save fails, delivering each step once", async () => {
    seed([A, B]);
    h.failSave = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    store.closeRepoTab(A.identity);
    expect(store.getRepoTabs()).toEqual([B]);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(store.getRepoTabs()).toEqual([A, B]);
    expect(deliveries).toEqual([[B], [A, B]]);
    expect(diskTabs()).toEqual([A, B]);
    expect(String(warn.mock.calls[0][0])).toMatch(/^\[repo-tabs\]/);
  });

  it("reverts a move whose in-lock reload fails, saving nothing", async () => {
    seed([A, B]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    h.failReload = true;
    store.moveRepoTab(B.identity, 0);
    expect(store.getRepoTabs()).toEqual([B, A]);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(store.getRepoTabs()).toEqual([A, B]);
    expect(h.sets + h.saves).toBe(0);
  });

  it("delivers once for a write that saves what it showed", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    store.closeRepoTab(A.identity);
    await vi.waitFor(() => expect(h.saves).toBe(1));
    await store.addRepoTab({ path: C.path, name: C.name });
    expect(deliveries).toEqual([[B], [B, C]]);
  });

  it("keeps the queue running after a failure", async () => {
    seed([A, B]);
    h.failSave = true;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    await expect(
      store.addRepoTab({ path: C.path, name: C.name }),
    ).rejects.toThrow(/disk full/);
    h.failSave = false;
    await store.addRepoTab({ path: C.path, name: C.name });
    expect(diskTabs()).toEqual([A, B, C]);
  });

  it("runs every listener when one throws", async () => {
    seed([A, B]);
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const store = await fresh();
    store.onRepoTabsChange(() => {
      throw new Error("boom");
    });
    const after = record(store);
    await store.loadRepoTabs();
    expect(after).toEqual([[A, B]]);
    expect(error).toHaveBeenCalledOnce();
  });

  it("stops delivering to an unsubscribed listener", async () => {
    seed([A]);
    const store = await fresh();
    const listener = vi.fn();
    store.onRepoTabsChange(listener)();
    await store.loadRepoTabs();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("tabForPath", () => {
  const demo = { identity: DEMO_ID, path: DEMO_CALLER, name: "demo" };

  it("matches the main path, then the session's identity, from memory", async () => {
    seed([A, demo]);
    const store = await fresh();
    expect(store.tabForPath(DEMO_CALLER)).toBeNull();
    await store.loadRepoTabs();
    h.identity.mockClear();
    expect(store.tabForPath(null)).toBeNull();
    expect(store.tabForPath("c:/Repos/Demo")).toBe(store.getRepoTabs()[1]);
    // A worktree path this session never resolved.
    expect(store.tabForPath(DEMO_WT)).toBeNull();
    h.peek.set(DEMO_WT, "c:/repos/DEMO/.git");
    expect(store.tabForPath(DEMO_WT)).toEqual(demo);
    expect(h.identity).not.toHaveBeenCalled();
  });

  it("matches another spelling of a checkout it already matched through the memo", async () => {
    const r = { identity: "C:/r/.git", path: "C:/r", name: "r" };
    seed([A, r]);
    const store = await fresh();
    await store.loadRepoTabs();
    h.peek.set("C:\\r\\wt", r.identity);
    expect(store.tabForPath("C:\\r\\wt")).toEqual(r);
    // Absent from the memo under this spelling.
    expect(store.tabForPath("c:/r/wt")).toEqual(r);
    expect(store.tabForPath("c:/r/other-wt")).toBeNull();
    store.closeRepoTab(r.identity);
    expect(store.tabForPath("C:\\r\\wt")).toBeNull();
    expect(store.tabForPath("c:/r/wt")).toBeNull();
  });

  it("prefers a path match over an identity match", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    h.peek.set(A.path, B.identity);
    expect(store.tabForPath(A.path)).toEqual(A);
  });

  it("lets a warm memo answer outrank the session's earlier match", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const W = "C:\\w\\wt";
    h.peek.set(W, A.identity);
    expect(store.tabForPath(W)).toEqual(A);
    // The checkout path is reused for a worktree of B.
    h.peek.set(W, B.identity);
    expect(store.tabForPath(W)).toEqual(B);
    // Another spelling, absent from the memo, follows the updated match.
    expect(store.tabForPath("c:/w/wt")).toEqual(B);
    h.peek.set(W, "C:/none/.git");
    expect(store.tabForPath(W)).toBeNull();
    expect(store.tabForPath("c:/w/wt")).toBeNull();
  });

  it("reads the memo's raw-path fallback as no answer", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const W = "C:\\w\\wt";
    h.peek.set(W, A.identity);
    expect(store.tabForPath(W)).toEqual(A);
    // The resolver could not name the repository for a moment: the memo holds the path.
    h.peek.set(W, "c:/w/wt");
    expect(store.tabForPath(W)).toEqual(A);
    h.peek.delete(W);
    expect(store.tabForPath(W)).toEqual(A);
  });
});

describe("the bounded load signal", () => {
  it("settles once when the load lands, and never fires again", async () => {
    seed([A]);
    const store = await fresh();
    const settled = vi.fn();
    store.onRepoTabsLoadSettled(settled);
    expect(store.repoTabsLoadSettled()).toBe(false);
    await store.loadRepoTabs();
    expect(store.repoTabsLoadSettled()).toBe(true);
    await store.addRepoTab({ path: B.path, name: B.name });
    expect(settled).toHaveBeenCalledOnce();
    const late = vi.fn();
    store.onRepoTabsLoadSettled(late);
    store.closeRepoTab(A.identity);
    await vi.waitFor(() => expect(h.saves).toBe(2));
    expect(late).not.toHaveBeenCalled();
  });

  it("settles when the load fails", async () => {
    h.failLoads = 1;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    expect(store.repoTabsLoadSettled()).toBe(true);
  });

  it("settles at the bound over a load that hangs, then publishes it late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    seed([A, B]);
    const gate = gated();
    const store = await fresh();
    const deliveries = record(store);
    const settled = vi.fn();
    store.onRepoTabsLoadSettled(settled);
    const load = store.loadRepoTabs();
    // First paint waits on the launch load for at most one second.
    expect(store.REPO_TABS_LOAD_BOUND_MS).toBe(1000);
    await vi.advanceTimersByTimeAsync(store.REPO_TABS_LOAD_BOUND_MS - 1);
    expect(store.repoTabsLoadSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.repoTabsLoadSettled()).toBe(true);
    expect(settled).toHaveBeenCalledOnce();
    expect(store.getRepoTabs()).toEqual([]);
    gate.release();
    await load;
    expect(deliveries).toEqual([[A, B]]);
    expect(settled).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
