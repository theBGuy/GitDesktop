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
  locks: 0,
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
    h.locks++;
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
  h.locks = 0;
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

const Z: RepoTabEntry = {
  identity: "C:/repos/zulu/.git",
  path: "C:/repos/zulu",
  name: "zulu",
};

describe("retargetRepoTab", () => {
  it("publishes once, synchronously, and tells its listener once", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    const events: unknown[] = [];
    store.onRepoTabRetargeted((e) =>
      events.push({ ...e, view: store.getRepoTabs() }),
    );
    const removed = vi.fn();
    store.onRepoTabRetargeted(removed)();
    expect(store.retargetRepoTab(A.identity, Z)).toBe(true);
    expect(deliveries).toEqual([[Z, B]]);
    expect(events).toEqual([{ from: A, to: Z, view: [Z, B] }]);
    await vi.waitFor(() => expect(h.saves).toBe(1));
    expect(diskTabs()).toEqual([Z, B]);
    expect(store.getRepoTabs()).toEqual([Z, B]);
    expect(deliveries).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(removed).not.toHaveBeenCalled();
  });

  it.each([
    ["no tab has the old identity", "C:/nope/.git", Z],
    ["the target already has a tab", A.identity, B],
    ["the target's main path has a tab", A.identity, { ...Z, path: B.path }],
    ["the target is the old tab's repository", A.identity, A],
  ])("changes nothing when %s", async (_n, from, entry) => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    const event = vi.fn();
    store.onRepoTabRetargeted(event);
    expect(store.retargetRepoTab(from, entry)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(deliveries).toEqual([]);
    expect(event).not.toHaveBeenCalled();
    expect(h.locks).toBe(0);
    expect(h.sets + h.saves).toBe(0);
    expect(store.getRepoTabs()).toEqual([A, B]);
  });

  it("drops both tabs when another window closed the old one", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    h.onReload = () => h.disk.set("tabs", [B]);
    expect(store.retargetRepoTab(A.identity, Z)).toBe(true);
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries).toEqual([[Z, B], [B]]);
    expect(diskTabs()).toEqual([B]);
    expect(store.getRepoTabs()).toEqual([B]);
  });

  it("keeps the old tab and the other window's tab for the target", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    h.onReload = () => h.disk.set("tabs", [A, Z, B]);
    expect(store.retargetRepoTab(A.identity, Z)).toBe(true);
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries).toEqual([
      [Z, B],
      [A, Z, B],
    ]);
    expect(diskTabs()).toEqual([A, Z, B]);
    expect(h.saves).toBe(0);
  });

  it("takes the change back out when the write fails", async () => {
    seed([A, B]);
    h.failSave = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    expect(store.retargetRepoTab(B.identity, Z)).toBe(true);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(deliveries).toEqual([
      [A, Z],
      [A, B],
    ]);
    expect(diskTabs()).toEqual([A, B]);
    expect(String(warn.mock.calls[0][0])).toMatch(/^\[repo-tabs\]/);
  });
});

describe("resolveTabEntry", () => {
  it("names a main checkout in the caller's spelling, writing nothing", async () => {
    const store = await fresh();
    await expect(
      store.resolveTabEntry({ path: DEMO_CALLER, name: "Demo app" }),
    ).resolves.toEqual({
      identity: DEMO_ID,
      path: DEMO_CALLER,
      name: "Demo app",
    });
    await expect(store.resolveTabEntry({ path: DEMO_CALLER })).resolves.toEqual(
      { identity: DEMO_ID, path: DEMO_CALLER, name: "demo" },
    );
    expect(h.list).toHaveBeenCalledWith(DEMO_CALLER, { prune: false });
    expect(store.getRepoTabs()).toEqual([]);
    expect(h.locks + h.sets + h.saves).toBe(0);
  });

  it("names the main folder for a linked worktree", async () => {
    const store = await fresh();
    await expect(
      store.resolveTabEntry({ path: DEMO_WT, name: "demo-wt" }),
    ).resolves.toEqual({ identity: DEMO_ID, path: DEMO_GIT, name: "demo" });
  });

  it("reads the worktree list beside the identity", async () => {
    const gate: { release: () => void } = { release: () => undefined };
    h.identity.mockImplementation(async (p) => {
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return `${p}/.git`;
    });
    const store = await fresh();
    const entry = store.resolveTabEntry({ path: DEMO_GIT });
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledOnce());
    gate.release();
    await expect(entry).resolves.toEqual({
      identity: DEMO_ID,
      path: DEMO_GIT,
      name: "demo",
    });
  });

  it("rejects a folder that is not a repository", async () => {
    h.identity.mockImplementation(async (p) => p);
    const store = await fresh();
    await expect(store.resolveTabEntry({ path: DEMO_GIT })).rejects.toThrow(
      /^C:\/repos\/demo is not a git repository\.$/,
    );
  });

  it("rejects a list with no main checkout", async () => {
    h.list.mockResolvedValue([wt(DEMO_GIT)]);
    const store = await fresh();
    await expect(
      store.resolveTabEntry({ path: DEMO_WT, name: "demo-wt" }),
    ).rejects.toThrow(/^Couldn't find the main folder of demo-wt\.$/);
  });

  it("leaves addRepoTab reading no worktree list for an existing tab", async () => {
    seed([A]);
    h.list.mockRejectedValue(new Error("never read"));
    const store = await fresh();
    await expect(
      store.addRepoTab({ path: A.path, name: "x" }),
    ).resolves.toEqual(A);
    expect(h.list).not.toHaveBeenCalled();
  });
});

describe("tabKnownForPath", () => {
  const demo = { identity: DEMO_ID, path: DEMO_CALLER, name: "demo" };

  it("keeps the tab, known-none and unknown answers apart", async () => {
    seed([A, demo]);
    const store = await fresh();
    await store.loadRepoTabs();
    expect(store.tabKnownForPath(null)).toBeNull();
    expect(store.tabKnownForPath("c:/Repos/Demo")).toBe(store.getRepoTabs()[1]);
    // Never resolved: memory cannot tell.
    expect(store.tabKnownForPath(DEMO_WT)).toBeUndefined();
    expect(store.tabForPath(DEMO_WT)).toBeNull();
    // An identity with no tab.
    h.peek.set("C:/other", "C:/other/.git");
    expect(store.tabKnownForPath("C:/other")).toBeNull();
    expect(store.tabForPath("C:/other")).toBeNull();
    // The resolver's raw-path fallback is no answer.
    h.peek.set("C:/plain", "c:/plain");
    expect(store.tabKnownForPath("C:/plain")).toBeUndefined();
    // A checkout matched this session, then its tab closed.
    h.peek.set(DEMO_WT, DEMO_ID);
    expect(store.tabKnownForPath(DEMO_WT)).toEqual(demo);
    h.peek.delete(DEMO_WT);
    expect(store.tabKnownForPath(DEMO_WT)).toEqual(demo);
    expect(store.tabForPath(DEMO_WT)).toEqual(demo);
    store.closeRepoTab(DEMO_ID);
    expect(store.tabKnownForPath(DEMO_WT)).toBeNull();
    expect(store.tabForPath(DEMO_WT)).toBeNull();
  });
});

describe("planRetarget", () => {
  const R1_OTHER_SPELLING = "c:\\Repos\\R1";
  const R1_WT = "C:/repos/r1-wt";

  const noCalls = (commands: number) => {
    expect(h.identity).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect(unmockedCommands.length).toBe(commands);
  };

  it.each(["open", "history"] as const)(
    "returns null with no lookup when there is nothing to learn (%s)",
    async (mode) => {
      const commands = unmockedCommands.length;
      const empty = await fresh();
      await empty.loadRepoTabs();
      expect(empty.planRetarget(A.path, { path: Z.path }, mode)).toBeNull();
      seed([A, B]);
      h.opened = false;
      const store = await fresh();
      await store.loadRepoTabs();
      expect(store.planRetarget(null, { path: Z.path }, mode)).toBeNull();
      expect(
        store.planRetarget(A.path, { path: R1_OTHER_SPELLING }, mode),
      ).toBeNull();
      expect(store.planRetarget(A.path, { path: B.path }, mode)).toBeNull();
      noCalls(commands);
    },
  );

  it("returns null with no lookup for an open from a folder known to have no tab", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const commands = unmockedCommands.length;
    h.peek.set("C:/u", "C:/u/.git");
    expect(store.planRetarget("C:/u", { path: Z.path }, "open")).toBeNull();
    noCalls(commands);
  });

  it("resolves the target's entry, priming the memo", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    // The real resolver memoizes each answer it gives.
    const resolve = h.identity.getMockImplementation();
    h.identity.mockImplementation(async (p) => {
      const identity = await (resolve ?? (async () => p))(p);
      h.peek.set(p, identity);
      return identity;
    });
    const plan = store.planRetarget(A.path, { path: Z.path }, "open");
    expect(plan).not.toBeNull();
    expect(plan?.entry()).toBeNull();
    expect(store.tabKnownForPath(Z.path)).toBeUndefined();
    await plan?.settled;
    expect(plan?.entry()).toEqual(Z);
    expect(h.identity.mock.calls).toEqual([[Z.path]]);
    // The memo now places the checkout: known to have no tab.
    expect(store.tabKnownForPath(Z.path)).toBeNull();
    expect(store.getRepoTabs()).toEqual([A]);
  });

  it("also resolves a departure whose tab state is unknown", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const plan = store.planRetarget(R1_WT, { path: Z.path, name: "Z" }, "open");
    await plan?.settled;
    expect(plan?.entry()).toEqual({ ...Z, name: "Z" });
    expect(h.identity.mock.calls.map(([p]) => p).sort()).toEqual(
      [R1_WT, Z.path].sort(),
    );
  });

  it("settles with no entry when the lookup fails", async () => {
    seed([A]);
    h.identity.mockRejectedValue(new Error("ipc down"));
    const store = await fresh();
    await store.loadRepoTabs();
    const plan = store.planRetarget(R1_WT, { path: Z.path }, "open");
    await expect(plan?.settled).resolves.toBeUndefined();
    expect(plan?.entry()).toBeNull();
  });

  it("settles at the bound over a lookup that never settles", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.identity.mockImplementation(() => new Promise<string>(() => undefined));
    const plan = store.planRetarget(A.path, { path: Z.path }, "open");
    let done = false;
    void plan?.settled.then(() => {
      done = true;
    });
    expect(store.RETARGET_LOOKUP_BOUND_MS).toBe(1000);
    await vi.advanceTimersByTimeAsync(store.RETARGET_LOOKUP_BOUND_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(plan?.entry()).toBeNull();
  });

  it("plans a history step from an un-kept folder until the target's state is known", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    h.peek.set("C:/u", "C:/u/.git");
    const plan = store.planRetarget("C:/u", { path: Z.path }, "history");
    expect(plan).not.toBeNull();
    await plan?.settled;
    expect(h.identity.mock.calls).toEqual([[Z.path]]);
    h.peek.set(Z.path, Z.identity);
    h.identity.mockClear();
    expect(store.planRetarget("C:/u", { path: Z.path }, "history")).toBeNull();
    expect(h.identity).not.toHaveBeenCalled();
  });

  it("answers no entry when the departure's own read finds it has no tab, a tab added later included", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const plan = store.planRetarget("C:/u", { path: Z.path }, "open");
    expect(plan).not.toBeNull();
    await plan?.settled;
    expect(h.identity.mock.calls.map(([p]) => p).sort()).toEqual(
      ["C:/u", Z.path].sort(),
    );
    expect(plan?.entry()).toBeNull();
    await store.addRepoTab({ path: "C:/u", name: "u" });
    expect(store.getRepoTabs().map((t) => t.identity)).toContain("C:/u/.git");
    expect(plan?.entry()).toBeNull();
  });

  it("keeps the entry when the departure's own read finds its tab", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const plan = store.planRetarget(R1_WT, { path: Z.path }, "open");
    await plan?.settled;
    expect(plan?.entry()).toEqual(Z);
  });

  it("keeps the entry when the departure's own read fails", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const resolve = h.identity.getMockImplementation();
    h.identity.mockImplementation(async (p) => {
      if (p === "C:/u") throw new Error("ipc down");
      return (resolve ?? (async () => p))(p);
    });
    const plan = store.planRetarget("C:/u", { path: Z.path }, "open");
    await plan?.settled;
    expect(plan?.entry()).toEqual(Z);
  });

  it("answers no entry for a history step from a folder known to have no tab, still learning the target", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const resolve = h.identity.getMockImplementation();
    h.identity.mockImplementation(async (p) => {
      const identity = await (resolve ?? (async () => p))(p);
      h.peek.set(p, identity);
      return identity;
    });
    h.peek.set("C:/u", "C:/u/.git");
    const plan = store.planRetarget("C:/u", { path: Z.path }, "history");
    expect(plan).not.toBeNull();
    expect(plan?.entry()).toBeNull();
    await expect(plan?.settled).resolves.toBeUndefined();
    expect(h.identity.mock.calls).toEqual([[Z.path]]);
    expect(store.tabKnownForPath(Z.path)).toBeNull();
    expect(plan?.entry()).toBeNull();
  });

  /** Holds the departure's first identity read until released; later reads answer. */
  const deferDeparture = (departure: string) => {
    const resolve = h.identity.getMockImplementation();
    const gate: { release: () => void } = { release: () => undefined };
    let held = false;
    h.identity.mockImplementation(async (p) => {
      const answer = (resolve ?? (async () => p))(p);
      if (p !== departure || held) return answer;
      held = true;
      await new Promise<void>((r) => {
        gate.release = r;
      });
      return answer;
    });
    return gate;
  };

  it("answers no entry when the departure had no tab at the request, its tab published before its read answers", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const gate = deferDeparture("C:/u");
    const plan = store.planRetarget("C:/u", { path: Z.path }, "open");
    expect(plan).not.toBeNull();
    await store.addRepoTab({ path: "C:/u", name: "u" });
    expect(store.getRepoTabs().map((t) => t.identity)).toContain("C:/u/.git");
    gate.release();
    await plan?.settled;
    expect(h.identity.mock.calls.map(([p]) => p)).toContain(Z.path);
    expect(plan?.entry()).toBeNull();
  });

  it("keeps the entry when the departure's tab, placed by its identity alone, closes before its read answers", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const gate = deferDeparture(R1_WT);
    const plan = store.planRetarget(R1_WT, { path: Z.path }, "open");
    expect(plan).not.toBeNull();
    store.closeRepoTab(A.identity);
    expect(store.getRepoTabs()).toEqual([]);
    gate.release();
    await plan?.settled;
    expect(plan?.entry()).toEqual(Z);
  });
});

describe("__resetRepoTabsForTests", () => {
  it("waits for a queued write, then forgets the list and delivers nothing", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    const gate = gated();
    store.closeRepoTab(A.identity);
    let reset = false;
    const resetting = store.__resetRepoTabsForTests().then(() => {
      reset = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reset).toBe(false);
    gate.release();
    await resetting;
    expect(diskTabs()).toEqual([B]);
    expect(store.getRepoTabs()).toEqual([]);
    expect(store.tabKnownForPath(B.path)).toBeUndefined();
    expect(deliveries).toEqual([[B]]);
    // The load state is forgotten and the earlier listener still hears.
    await store.loadRepoTabs();
    expect(deliveries).toEqual([[B], [B]]);
  });
});
