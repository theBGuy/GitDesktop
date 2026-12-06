import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserWorktree } from "@/lib/git/worktree";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";

// A relocate's tab re-home, end to end: the real migration and the real tab
// store over one in-memory map per store file, answered at the Tauri IPC layer
// the store plugin calls. The identity resolver and the worktree list are the
// app's IPC seam; the store lock records its file and the task-scope re-home
// stands aside.
const h = vi.hoisted(() => ({
  files: new Map<string, Map<string, unknown>>(),
  // `set` and `save` calls per file, and the order of list reads and locks.
  writes: [] as string[],
  events: [] as string[],
  failReload: false,
  resolve: vi.fn<(repoPath: string) => Promise<string>>(),
  list: vi.fn<(repoPath: string, prune: unknown) => Promise<unknown>>(),
}));

const FILE = "repo-tabs.json";

/** The store plugin's commands over `h.files`, one resource id per file. */
function mockStorePlugin() {
  const byRid = new Map<number, { path: string; data: Map<string, unknown> }>();
  mockIPC((cmd, payload) => {
    const args = (payload ?? {}) as {
      path?: string;
      rid?: number;
      key?: string;
      value?: unknown;
    };
    if (cmd === "plugin:store|load") {
      const path = args.path ?? "";
      let data = h.files.get(path);
      if (data === undefined) {
        data = new Map();
        h.files.set(path, data);
      }
      const rid = byRid.size + 1;
      byRid.set(rid, { path, data });
      return rid;
    }
    const opened = byRid.get(args.rid ?? -1);
    if (opened === undefined) throw new Error(`no store for ${cmd}`);
    const { path, data } = opened;
    const key = args.key ?? "";
    switch (cmd) {
      case "plugin:store|get":
        return [structuredClone(data.get(key)), data.has(key)];
      case "plugin:store|set":
        h.writes.push(`set ${path}`);
        data.set(key, structuredClone(args.value));
        return null;
      case "plugin:store|delete":
        return data.delete(key);
      case "plugin:store|keys":
        return [...data.keys()];
      case "plugin:store|entries":
        return [...data.entries()];
      case "plugin:store|clear":
        data.clear();
        return null;
      case "plugin:store|save":
        h.writes.push(`save ${path}`);
        return null;
      case "plugin:store|reload":
        if (h.failReload && path === FILE) throw new Error("unreadable");
        return null;
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  });
}

vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (file: string, fn: () => Promise<unknown>) => {
    h.events.push(`lock ${file}`);
    return fn();
  },
}));
vi.mock("@/lib/scripts/store", () => ({
  rehomeTaskScopes: async () => undefined,
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: (cmd: string, args: { repoPath: string; prune?: unknown }) => {
    if (cmd === "git_worktree_list_user") {
      h.events.push("list");
      return h.list(args.repoPath, args.prune);
    }
    return h.resolve(args.repoPath);
  },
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

const OLD = "C:/repos/moved-from";
const NEW = "C:/repos/moved-to";
const NEW_ID = `${NEW}/.git`;
const OTHER: RepoTabEntry = {
  identity: "C:/repos/other/.git",
  path: "C:/repos/other",
  name: "other",
};
const LAST: RepoTabEntry = {
  identity: "C:/repos/last/.git",
  path: "C:/repos/last",
  name: "last",
};
const OLD_TAB: RepoTabEntry = {
  identity: `${OLD}/.git`,
  path: OLD,
  name: "moved-from",
};
const MOVED: RepoTabEntry = { identity: NEW_ID, path: NEW, name: "moved-to" };

/** A fresh session: the identity memo and the tab store's queue and view. */
async function session() {
  vi.resetModules();
  const [migration, tabs] = await Promise.all([
    import("@/lib/repo-data-migration"),
    import("@/lib/repo-tabs/store"),
  ]);
  return { ...migration, ...tabs };
}

const seed = (tabs: RepoTabEntry[]) =>
  h.files.set(FILE, new Map<string, unknown>([["tabs", tabs]]));
const stored = () => h.files.get(FILE)?.get("tabs");
const tabWrites = () => h.writes.filter((w) => w.endsWith(` ${FILE}`));

beforeEach(() => {
  h.files.clear();
  h.writes.length = 0;
  h.events.length = 0;
  h.failReload = false;
  h.resolve.mockReset();
  h.resolve.mockImplementation(async (p) => (p === NEW ? NEW_ID : `${p}/.git`));
  h.list.mockReset();
  h.list.mockImplementation(async (p) => [wt(p, true)]);
  mockStorePlugin();
});

afterEach(() => {
  clearMocks();
  vi.restoreAllMocks();
});

describe("a relocate re-homes the repository's tab", () => {
  it("moves a tab keyed by the old .git folder, through the migration", async () => {
    seed([OTHER, OLD_TAB, LAST]);
    const s = await session();
    const deliveries: (readonly RepoTabEntry[])[] = [];
    s.onRepoTabsChange((tabs) => deliveries.push(tabs));
    await s.migrateRepoData(OLD, NEW);
    expect(stored()).toEqual([OTHER, MOVED, LAST]);
    expect(s.getRepoTabs()).toEqual([OTHER, MOVED, LAST]);
    expect(deliveries).toEqual([[OTHER, MOVED, LAST]]);
    expect(h.list).toHaveBeenCalledWith(NEW, false);
    // The worktree list is read before the tab store's lock is taken.
    const tabEvents = h.events.filter((e) => e === "list" || e.endsWith(FILE));
    expect(tabEvents).toEqual(["list", `lock ${FILE}`]);
  });

  it("moves a tab keyed by the raw old path in another spelling", async () => {
    const raw = { ...OLD_TAB, identity: "c:\\Repos\\Moved-From" };
    seed([raw]);
    const s = await session();
    await s.rehomeRepoTabs(OLD, NEW, NEW_ID);
    expect(stored()).toEqual([MOVED]);
  });

  it("moves a tab that matches only by its folder", async () => {
    seed([
      {
        identity: "D:/elsewhere/.git",
        path: "C:\\repos\\moved-from",
        name: "x",
      },
    ]);
    const s = await session();
    await s.rehomeRepoTabs(OLD, NEW, NEW_ID);
    expect(stored()).toEqual([MOVED]);
  });

  it("collapses several matches into the first one's place", async () => {
    seed([
      OTHER,
      { identity: OLD, path: "C:/somewhere", name: "a" },
      LAST,
      OLD_TAB,
      { identity: "D:/stale/.git", path: OLD, name: "b" },
    ]);
    const s = await session();
    await s.rehomeRepoTabs(OLD, NEW, NEW_ID);
    expect(stored()).toEqual([OTHER, MOVED, LAST]);
  });

  it("lets a tab that already has the new identity win", async () => {
    const existing = { ...MOVED, identity: "c:/repos/MOVED-TO/.git" };
    seed([OLD_TAB, OTHER, existing]);
    const s = await session();
    await s.rehomeRepoTabs(OLD, NEW, NEW_ID);
    expect(stored()).toEqual([OTHER, existing]);
  });

  it("lets a tab already at the new folder win, whatever its identity", async () => {
    const there = {
      identity: "D:/stale/.git",
      path: "c:\\repos\\moved-to",
      name: "t",
    };
    seed([OLD_TAB, there]);
    const s = await session();
    await s.rehomeRepoTabs(OLD, NEW, NEW_ID);
    expect(stored()).toEqual([there]);
  });

  it("keeps the identity when the new key is the raw path, and an add heals it", async () => {
    seed([OLD_TAB, OTHER]);
    const s = await session();
    await s.rehomeRepoTabs(OLD, NEW, NEW);
    const kept = { ...MOVED, identity: OLD_TAB.identity };
    expect(stored()).toEqual([kept, OTHER]);
    const healed = await s.addRepoTab({ path: NEW, name: "moved-to" });
    expect(healed).toEqual(MOVED);
    expect(stored()).toEqual([MOVED, OTHER]);
    expect(s.getRepoTabs()).toEqual([MOVED, OTHER]);
  });

  it("takes the main folder when the relocate picked a linked worktree", async () => {
    const linked = "C:\\repos\\moved-to-feature";
    h.list.mockResolvedValue([wt(NEW, true), wt("C:/repos/moved-to-feature")]);
    seed([OLD_TAB]);
    const s = await session();
    await s.rehomeRepoTabs(OLD, linked, NEW_ID);
    expect(stored()).toEqual([MOVED]);
  });

  it.each([
    ["fails", () => h.list.mockRejectedValue(new Error("git failed"))],
    ["names no main", () => h.list.mockResolvedValue([wt(NEW)])],
  ])(
    "takes the picked folder when the worktree list %s",
    async (_n, arrange) => {
      arrange();
      const picked = "C:\\repos\\moved-to";
      seed([OLD_TAB]);
      const s = await session();
      await s.rehomeRepoTabs(OLD, picked, NEW_ID);
      expect(stored()).toEqual([{ ...MOVED, path: picked }]);
    },
  );

  it("writes nothing and delivers nothing when no tab matches", async () => {
    seed([OTHER, LAST]);
    const s = await session();
    await s.loadRepoTabs();
    const listener = vi.fn();
    s.onRepoTabsChange(listener);
    await expect(s.migrateRepoData(OLD, NEW)).resolves.toBeUndefined();
    expect(tabWrites()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    expect(stored()).toEqual([OTHER, LAST]);
  });

  it("creates no file for a user without tabs", async () => {
    const s = await session();
    await s.migrateRepoData(OLD, NEW);
    expect(tabWrites()).toEqual([]);
    expect(stored()).toBeUndefined();
  });

  it("lands after the writes queued before it, in order", async () => {
    seed([OTHER, OLD_TAB, LAST]);
    const s = await session();
    await s.loadRepoTabs();
    s.closeRepoTab(OTHER.identity);
    s.moveRepoTab(LAST.identity, 0);
    await s.rehomeRepoTabs(OLD, NEW, NEW_ID);
    expect(stored()).toEqual([LAST, MOVED]);
    expect(s.getRepoTabs()).toEqual([LAST, MOVED]);
    expect(tabWrites()).toEqual([
      `set ${FILE}`,
      `save ${FILE}`,
      `set ${FILE}`,
      `save ${FILE}`,
      `set ${FILE}`,
      `save ${FILE}`,
    ]);
  });

  it("never rejects, and changes nothing, when its write fails", async () => {
    seed([OLD_TAB]);
    h.failReload = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const s = await session();
    await s.loadRepoTabs();
    await expect(s.rehomeRepoTabs(OLD, NEW, NEW_ID)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(s.getRepoTabs()).toEqual([OLD_TAB]);
    expect(stored()).toEqual([OLD_TAB]);
    expect(tabWrites()).toEqual([]);
  });
});
