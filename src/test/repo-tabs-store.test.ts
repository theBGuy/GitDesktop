import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserWorktree } from "@/lib/git/worktree";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";
import type { RepoPlace } from "@/lib/stores/repo-place";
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
  validate: vi.fn<(path: string) => Promise<{ root: string; name: string }>>(),
  freshIdentity: vi.fn<(repo: string) => Promise<string>>(),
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
  repoIdentityUnmemoized: (repo: string) => h.freshIdentity(repo),
  peekRepoIdentity: (repo: string) => h.peek.get(repo),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: (path: string) => h.validate(path),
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

/** git's row for a bare repository: no HEAD, branch or detached line. */
const bareRow = (path: string): UserWorktree => ({
  ...wt(path, true),
  head: "",
  branch: "",
});

const tab = (n: number): RepoTabEntry => ({
  identity: `C:/repos/r${n}/.git`,
  path: `C:/repos/r${n}`,
  name: `r${n}`,
});
const A = tab(1);
const B = tab(2);
const C = tab(3);
const D = tab(4);

// validateRepo's Windows spelling of the main checkout, and git's.
const DEMO_ID = "C:/repos/demo/.git";
const DEMO_CALLER = "C:\\repos\\demo";
const DEMO_GIT = "C:/repos/demo";
const DEMO_WT = "C:\\repos\\demo-wt";

// Repositories whose Git folder is kept elsewhere. Their identity is that folder, and
// git's main row is too wherever no main checkout is known.
const BARE = "C:/repos/proj/.bare";
const BARE_MAIN = "C:/repos/proj/main";
const BARE_FEAT = "C:\\repos\\proj\\feat";
// A bare repository in a folder named .git, which git lists at the folder's parent.
const DOT_ROW = "C:/repos/dot";
const DOT = "C:/repos/dot/.git";
const DOT_MAIN = "C:/repos/dot/main";
const DOT_SESSION = "C:/repos/sessions/s2";
const APART = "D:/gitdirs/apart.git";
const APART_WT = "C:/repos/apart-topic";
const MODULE = "C:/repos/super/.git/modules/libs/kolbot";
const SUBMODULE = "C:/repos/super/libs/kolbot";
// An agent session's worktree of the bare repository, which its list leaves out.
const SESSION_WT = "C:/repos/sessions/s1";

/** Scripts those four over the default repositories. */
function gitFoldersElsewhere() {
  const folder = (p: string) => p.replaceAll("\\", "/").toLowerCase();
  const repos: { id: string; rows: UserWorktree[]; unlisted: string[] }[] = [
    {
      id: BARE,
      rows: [bareRow(BARE), wt(BARE_MAIN), wt("C:/repos/proj/feat")],
      unlisted: [SESSION_WT],
    },
    {
      id: DOT,
      rows: [bareRow(DOT_ROW), wt(DOT_MAIN), wt("C:/repos/dot/feat")],
      unlisted: [DOT_SESSION],
    },
    { id: APART, rows: [wt(APART, true), wt(APART_WT)], unlisted: [] },
    { id: MODULE, rows: [wt(SUBMODULE, true)], unlisted: [] },
  ];
  const repoOf = (p: string) =>
    repos.find((r) =>
      [...r.rows.map((w) => w.path), ...r.unlisted].some(
        (at) => folder(at) === folder(p),
      ),
    );
  const identity = h.identity.getMockImplementation();
  const list = h.list.getMockImplementation();
  h.identity.mockImplementation(
    async (p) => repoOf(p)?.id ?? (await identity?.(p)) ?? p,
  );
  h.list.mockImplementation(async (p) => repoOf(p)?.rows ?? list?.(p));
}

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
  // Every folder is a checkout still, of the repository its identity names.
  h.validate.mockReset();
  h.validate.mockImplementation(async (path) => ({ root: path, name: "x" }));
  h.freshIdentity.mockReset();
  h.freshIdentity.mockImplementation(
    async (p) => (await h.identity.getMockImplementation()?.(p)) ?? p,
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

describe("a repository whose Git folder is kept elsewhere", () => {
  beforeEach(gitFoldersElsewhere);

  const CASES = [
    ["a bare repository's worktree", BARE, BARE_FEAT, "feat"],
    ["a worktree of a bare .git folder", DOT, DOT_MAIN, "main"],
    ["a separate Git folder's worktree", APART, APART_WT, "apart-topic"],
    ["a submodule", MODULE, SUBMODULE, "kolbot"],
  ] as const;

  it.each(CASES)(
    "adds and resolves %s at the checkout asked from",
    async (_n, identity, path, name) => {
      const entry = { identity, path, name };
      seed([A]);
      const store = await fresh();
      expect(await store.addRepoTab({ path, name })).toEqual(entry);
      expect(store.getRepoTabs()).toEqual([A, entry]);
      expect(diskTabs()).toEqual([A, entry]);
      await expect(store.resolveTabEntry({ path, name })).resolves.toEqual(
        entry,
      );
    },
  );

  it.each(CASES)(
    "re-points a tab onto %s at the checkout asked from",
    async (_n, identity, path, name) => {
      seed([A, B]);
      const store = await fresh();
      await store.loadRepoTabs();
      const plan = store.planRetarget(A.path, { path, name }, "open");
      await plan?.settled;
      expect(plan?.land(A.path)).toBe(true);
      expect(store.getRepoTabs()).toEqual([{ identity, path, name }, B]);
    },
  );

  it("keeps the first worktree's tab when a second one is added", async () => {
    const store = await fresh();
    const first = await store.addRepoTab({ path: BARE_FEAT, name: "feat" });
    const second = await store.addRepoTab({ path: BARE_MAIN, name: "main" });
    expect(second).toEqual(first);
    expect(diskTabs()).toEqual([first]);
    expect(h.saves).toBe(1);
  });
});

describe("a tab made from a worktree its list leaves out", () => {
  beforeEach(gitFoldersElsewhere);

  const SESSION = { path: SESSION_WT, name: "s1" };
  const AT_GIT: RepoTabEntry = { identity: BARE, path: BARE, name: ".bare" };
  const LISTED = { path: BARE_MAIN, name: "main" };

  it("names the Git folder when added, until a listed worktree is opened", async () => {
    seed([A]);
    const store = await fresh();
    const added = await store.addRepoTab(SESSION);
    expect(added.path).toBe(BARE);
    expect(diskTabs()).toEqual([A, AT_GIT]);
    await store.healRepoTab(LISTED);
    await vi.waitFor(() => expect(h.saves).toBe(2));
    expect(store.getRepoTabs()).toEqual([A, { identity: BARE, ...LISTED }]);
    expect(diskTabs()).toEqual([A, { identity: BARE, ...LISTED }]);
  });

  it("names git's main row for a bare .git folder, until a listed worktree is opened", async () => {
    seed([A]);
    const store = await fresh();
    const added = await store.addRepoTab({ path: DOT_SESSION, name: "s2" });
    expect(added).toEqual({ identity: DOT, path: DOT_ROW, name: "dot" });
    await store.healRepoTab({ path: DOT_MAIN, name: "main" });
    await vi.waitFor(() => expect(h.saves).toBe(2));
    expect(diskTabs()).toEqual([
      A,
      { identity: DOT, path: DOT_MAIN, name: "main" },
    ]);
  });

  it("names the Git folder when re-pointed, until a listed worktree is opened", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const plan = store.planRetarget(A.path, SESSION, "open");
    await plan?.settled;
    expect(plan?.land(A.path)).toBe(true);
    expect(store.getRepoTabs()[0].path).toBe(BARE);
    await vi.waitFor(() => expect(diskTabs()).toEqual([AT_GIT, B]));
    await store.healRepoTab(LISTED);
    await vi.waitFor(() => expect(h.saves).toBe(2));
    expect(store.getRepoTabs()).toEqual([{ identity: BARE, ...LISTED }, B]);
    expect(diskTabs()).toEqual([{ identity: BARE, ...LISTED }, B]);
  });
});

describe("healRepoTab", () => {
  beforeEach(gitFoldersElsewhere);

  const BARE_TAB: RepoTabEntry = { identity: BARE, path: BARE, name: ".bare" };
  const MODULE_TAB: RepoTabEntry = {
    identity: MODULE,
    path: MODULE,
    name: "kolbot",
  };
  const MAIN = { path: BARE_MAIN, name: "main" };
  const HEALED: RepoTabEntry = { identity: BARE, ...MAIN };
  /** Makes every folder asked about missing, as validate_repo reports it. */
  const foldersGone = () =>
    h.validate.mockImplementation((path) =>
      Promise.reject({ kind: "notARepo", message: path }),
    );
  // The save, which a heal doesn't wait for.
  const saved = (n = 1) => vi.waitFor(() => expect(h.saves).toBe(n));

  it.each<[string, RepoTabEntry[], number]>([
    ["first", [BARE_TAB, A, B], 0],
    [
      "in the middle, in another case and slash form",
      [A, { ...BARE_TAB, path: "c:\\Repos\\Proj\\.BARE" }, B],
      1,
    ],
    [
      "last, its identity in another spelling",
      [A, B, { ...BARE_TAB, identity: "c:\\repos\\PROJ\\.bare" }],
      2,
    ],
  ])("corrects a tab in place: %s", async (_n, tabs, index) => {
    seed(tabs);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    const repointed = vi.fn();
    store.onRepoTabRetargeted(repointed);
    await store.healRepoTab(MAIN);
    for (const delivered of deliveries)
      expect(delivered.map((t) => t.identity)).toEqual(
        tabs.map((t) => t.identity),
      );
    await saved();
    const healed = { ...MAIN, identity: tabs[index].identity };
    const expected = tabs.map((t, i) => (i === index ? healed : t));
    expect(store.getRepoTabs()).toEqual(expected);
    expect(diskTabs()).toEqual(expected);
    expect(deliveries).toHaveLength(1);
    expect(repointed).not.toHaveBeenCalled();
    expect(h.list.mock.calls).toEqual([[BARE_MAIN, { prune: false }]]);
  });

  it("keeps the tab's cell, for a request already under way", async () => {
    seed([A, BARE_TAB]);
    const store = await fresh();
    await store.loadRepoTabs();
    const listed = store.tabInstanceListed(BARE);
    const departure = store.captureDeparture(BARE);
    await store.healRepoTab(MAIN);
    expect(listed()).toBe(true);
    expect(departure.tab()).toEqual(HEALED);
    await saved();
    expect(listed()).toBe(true);
  });

  it("corrects a submodule's tab", async () => {
    seed([A, MODULE_TAB]);
    const store = await fresh();
    await store.healRepoTab({ path: SUBMODULE, name: "kolbot" });
    await saved();
    const healed = { identity: MODULE, path: SUBMODULE, name: "kolbot" };
    expect(store.getRepoTabs()).toEqual([A, healed]);
    expect(diskTabs()).toEqual([A, healed]);
  });

  it("keeps the tab's saved place", async () => {
    seed([A, BARE_TAB]);
    const store = await fresh();
    const places = await import("@/lib/stores/repo-place");
    await store.loadRepoTabs();
    const place = { path: BARE_MAIN } as unknown as RepoPlace;
    places.saveRepoPlace(BARE, place);
    await store.healRepoTab(MAIN);
    await saved();
    expect(store.getRepoTabs()).toEqual([A, HEALED]);
    expect(places.takeRepoPlace(BARE)).toBe(place);
  });

  it("waits for a launch load still opening", async () => {
    seed([A, BARE_TAB]);
    const gate = gated();
    const store = await fresh();
    const heal = store.healRepoTab(MAIN);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.identity).not.toHaveBeenCalled();
    gate.release();
    await heal;
    await saved();
    expect(diskTabs()).toEqual([A, HEALED]);
  });

  it("puts the old entry back when the save fails, and the next landing corrects it", async () => {
    seed([A, BARE_TAB, B]);
    h.failSave = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const deliveries = record(store);
    await store.healRepoTab(MAIN);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(deliveries).toEqual([
      [A, HEALED, B],
      [A, BARE_TAB, B],
    ]);
    expect(diskTabs()).toEqual([A, BARE_TAB, B]);
    h.failSave = false;
    await store.healRepoTab(MAIN);
    await saved(2);
    expect(store.getRepoTabs()).toEqual([A, HEALED, B]);
    expect(diskTabs()).toEqual([A, HEALED, B]);
  });

  // Beside a bare .git folder, git's main row is the folder's parent, as an ordinary
  // repository's is.
  const DOT_TAB: RepoTabEntry = { identity: DOT, path: DOT_ROW, name: "dot" };
  const IN_DOT = { path: DOT_MAIN, name: "main" };

  it.each([
    ["first", DOT_ROW, 0],
    ["last, in another case and slash form", "c:\\Repos\\DOT", 2],
  ])(
    "corrects a tab saved beside a bare .git folder: %s",
    async (_n, path, index) => {
      const tabs = [A, B];
      tabs.splice(index, 0, { ...DOT_TAB, path });
      seed(tabs);
      const store = await fresh();
      await store.loadRepoTabs();
      const deliveries = record(store);
      await store.healRepoTab(IN_DOT);
      await saved();
      const expected = [A, B];
      expected.splice(index, 0, { identity: DOT, ...IN_DOT });
      expect(store.getRepoTabs()).toEqual(expected);
      expect(diskTabs()).toEqual(expected);
      expect(deliveries).toEqual([expected]);
    },
  );

  it("leaves that tab as it is, spelling included, from a worktree its list leaves out", async () => {
    const respelled = { ...DOT_TAB, path: "C:\\repos\\dot" };
    seed([respelled]);
    const store = await fresh();
    await store.healRepoTab({ path: DOT_SESSION, name: "s2" });
    expect(h.list).toHaveBeenCalledOnce();
    expect(store.getRepoTabs()).toEqual([respelled]);
    expect(h.locks).toBe(0);
  });

  it("leaves an ordinary repository's tab at its main checkout, from a linked worktree", async () => {
    const demo = { identity: DEMO_ID, path: DEMO_CALLER, name: "demo" };
    seed([A, demo]);
    const store = await fresh();
    await store.healRepoTab({ path: DEMO_WT, name: "demo-wt" });
    expect(h.list.mock.calls).toEqual([[DEMO_WT, { prune: false }]]);
    expect(h.validate).not.toHaveBeenCalled();
    expect(store.getRepoTabs()).toEqual([A, demo]);
    expect(h.locks + h.sets + h.saves).toBe(0);
  });

  it.each([
    ["the main checkout", { path: DEMO_GIT, name: "demo" }],
    ["another linked worktree", { path: "C:/repos/demo-two", name: "two" }],
  ])(
    "takes an ordinary repository's tab off its main row while Git calls it bare, and back from %s once repaired",
    async (_n, landed) => {
      const demo = { identity: DEMO_ID, path: DEMO_GIT, name: "demo" };
      const inWorktree = { path: DEMO_WT, name: "demo-wt" };
      const linked = [wt("C:/repos/demo-wt"), wt("C:/repos/demo-two")];
      h.identity.mockResolvedValue(DEMO_ID);
      h.list.mockResolvedValue([bareRow(DEMO_GIT), ...linked]);
      seed([A, demo]);
      const store = await fresh();
      await store.healRepoTab(inWorktree);
      await saved();
      expect(store.getRepoTabs()).toEqual([
        A,
        { identity: DEMO_ID, ...inWorktree },
      ]);
      h.list.mockResolvedValue([wt(DEMO_GIT, true), ...linked]);
      await store.healRepoTab(landed);
      await saved(2);
      expect(store.getRepoTabs()).toEqual([A, demo]);
      expect(diskTabs()).toEqual([A, demo]);
    },
  );

  it("asks git nothing with no tab listed", async () => {
    const store = await fresh();
    await store.healRepoTab(MAIN);
    expect(h.identity).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.locks + h.sets + h.saves).toBe(0);
  });

  it("reads no worktrees for a landing in the tab's own folder, in another spelling", async () => {
    h.identity.mockResolvedValue(BARE);
    seed([A, HEALED]);
    const store = await fresh();
    await store.healRepoTab({ path: "c:\\Repos\\Proj\\Main", name: "x" });
    expect(h.identity).toHaveBeenCalledOnce();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.locks + h.sets + h.saves).toBe(0);
  });

  it.each([
    ["a bare repository", BARE, "C:/repos/proj/gone", MAIN],
    ["a bare .git folder", DOT, "C:/repos/dot/gone", IN_DOT],
    [
      "a separate Git folder",
      APART,
      "C:/repos/apart-gone",
      { path: APART_WT, name: "apart-topic" },
    ],
  ])(
    "moves the tab of %s off a worktree that is gone",
    async (_n, identity, path, landed) => {
      const tab = { identity, path, name: "gone" };
      foldersGone();
      seed([A, tab, B]);
      const store = await fresh();
      await store.loadRepoTabs();
      const deliveries = record(store);
      await store.healRepoTab(landed);
      await saved();
      const expected = [A, { identity, ...landed }, B];
      expect(store.getRepoTabs()).toEqual(expected);
      expect(diskTabs()).toEqual(expected);
      expect(deliveries).toEqual([expected]);
    },
  );

  it("leaves a tab at a worktree still listed, from another one", async () => {
    const atFeat = { identity: BARE, path: BARE_FEAT, name: "feat" };
    seed([A, atFeat]);
    const store = await fresh();
    await store.healRepoTab(MAIN);
    expect(h.list.mock.calls).toEqual([[BARE_MAIN, { prune: false }]]);
    expect(h.validate).not.toHaveBeenCalled();
    expect(store.getRepoTabs()).toEqual([A, atFeat]);
    expect(h.locks + h.sets + h.saves).toBe(0);
  });

  it.each([
    ["moves off", true],
    ["stays at", false],
  ])(
    "%s a locked worktree, which stays listed, by whether its folder is gone",
    async (_n, gone) => {
      const atFeat = { identity: BARE, path: BARE_FEAT, name: "feat" };
      const locked = { ...wt(BARE_FEAT), isLocked: true };
      h.list.mockResolvedValue([bareRow(BARE), wt(BARE_MAIN), locked]);
      if (gone) foldersGone();
      seed([A, atFeat]);
      const store = await fresh();
      await store.healRepoTab(MAIN);
      expect(h.validate.mock.calls).toEqual([[BARE_FEAT]]);
      if (gone) await saved();
      expect(store.getRepoTabs()).toEqual([A, gone ? HEALED : atFeat]);
      expect(h.saves).toBe(gone ? 1 : 0);
    },
  );

  describe("whose folder the list doesn't name", () => {
    const CHECKOUT = "C:/repos/apart";
    const LINKED = { path: APART_WT, name: "apart-topic" };
    const atCheckout = { identity: APART, path: CHECKOUT, name: "apart" };
    const atLinked = { identity: APART, ...LINKED };

    /** A separate Git folder with its main checkout, which git's list names only
     *  when asked from there. */
    beforeEach(() => {
      const identity = h.identity.getMockImplementation();
      const list = h.list.getMockImplementation();
      h.identity.mockImplementation(async (p) =>
        p === CHECKOUT ? APART : ((await identity?.(p)) ?? p),
      );
      h.list.mockImplementation(async (p) =>
        p === CHECKOUT ? [wt(CHECKOUT, true), wt(APART_WT)] : list?.(p),
      );
    });

    async function heal(tab: RepoTabEntry, landed: typeof MAIN) {
      seed([A, tab, B]);
      const store = await fresh();
      await store.healRepoTab(landed);
      return store;
    }

    it("stays at a main checkout that is still there", async () => {
      const store = await heal(atCheckout, LINKED);
      expect(h.validate.mock.calls).toEqual([[CHECKOUT]]);
      expect(h.freshIdentity.mock.calls).toEqual([[CHECKOUT]]);
      expect(store.getRepoTabs()).toEqual([A, atCheckout, B]);
      expect(h.locks).toBe(0);
    });

    it("goes back to the main checkout from a linked worktree, and stays there on any later landing", async () => {
      const inCheckout = { path: CHECKOUT, name: "apart" };
      const store = await heal(atLinked, inCheckout);
      await saved();
      const expected = [A, atCheckout, B];
      expect(store.getRepoTabs()).toEqual(expected);
      expect(diskTabs()).toEqual(expected);
      const deliveries = record(store);
      for (const landed of [LINKED, inCheckout, LINKED, inCheckout])
        await store.healRepoTab(landed);
      expect(store.getRepoTabs()).toEqual(expected);
      expect(deliveries).toEqual([]);
      expect(h.saves).toBe(1);
    });

    it("moves to a worktree while the main checkout's drive is away, and back once it returns", async () => {
      foldersGone();
      const store = await heal(atCheckout, LINKED);
      await saved();
      expect(store.getRepoTabs()).toEqual([A, atLinked, B]);
      await store.healRepoTab({ path: CHECKOUT, name: "apart" });
      await saved(2);
      expect(store.getRepoTabs()).toEqual([A, atCheckout, B]);
      expect(diskTabs()).toEqual([A, atCheckout, B]);
    });

    it("goes back to the main checkout once its worktree is gone", async () => {
      foldersGone();
      h.list.mockImplementation(async () => [wt(CHECKOUT, true)]);
      const store = await heal(atLinked, { path: CHECKOUT, name: "apart" });
      await saved();
      expect(store.getRepoTabs()).toEqual([A, atCheckout, B]);
      expect(diskTabs()).toEqual([A, atCheckout, B]);
    });

    it("follows a submodule that was moved", async () => {
      foldersGone();
      const moved = {
        identity: MODULE,
        path: "C:/repos/super/old",
        name: "old",
      };
      const store = await heal(moved, { path: SUBMODULE, name: "kolbot" });
      await saved();
      expect(store.getRepoTabs()[1]).toEqual({
        identity: MODULE,
        path: SUBMODULE,
        name: "kolbot",
      });
    });

    it.each([
      [
        "another repository's now",
        () => h.freshIdentity.mockResolvedValue("C:/repos/new/.git"),
      ],
      [
        "inside another checkout now",
        () => h.validate.mockResolvedValue({ root: "C:/repos", name: "repos" }),
      ],
    ])("moves off a folder that is %s", async (_n, arrange) => {
      arrange();
      const store = await heal(atCheckout, LINKED);
      await saved();
      expect(store.getRepoTabs()).toEqual([A, atLinked, B]);
      expect(diskTabs()).toEqual([A, atLinked, B]);
    });

    it.each([
      [
        "git timed out on",
        () => h.validate.mockRejectedValue({ kind: "timeout", message: "15" }),
      ],
      [
        "git is missing for",
        () =>
          h.validate.mockRejectedValue({ kind: "gitNotFound", message: "" }),
      ],
      [
        "whose identity can't be read",
        () => h.freshIdentity.mockRejectedValue(new Error("ipc down")),
      ],
      [
        "whose identity git doesn't name",
        () => h.freshIdentity.mockImplementation(async (p) => p),
      ],
    ])(
      "stays at a folder %s, and the next landing asks again",
      async (_n, arrange) => {
        arrange();
        const store = await heal(atCheckout, LINKED);
        expect(store.getRepoTabs()).toEqual([A, atCheckout, B]);
        expect(h.locks).toBe(0);
        foldersGone();
        await store.healRepoTab(LINKED);
        await saved();
        expect(store.getRepoTabs()).toEqual([A, atLinked, B]);
      },
    );

    it.each([
      ["an ordinary repository", DEMO_ID, { path: DEMO_WT, name: "demo-wt" }],
      ["a submodule", MODULE, { path: SUBMODULE, name: "kolbot" }],
    ])(
      "stays for %s while the folder is still its own",
      async (_n, identity, landed) => {
        const tab = { identity, path: "C:/elsewhere/kept", name: "kept" };
        h.freshIdentity.mockResolvedValue(identity);
        const store = await heal(tab, landed);
        expect(h.validate).toHaveBeenCalledOnce();
        expect(store.getRepoTabs()).toEqual([A, tab, B]);
        expect(h.locks + h.sets + h.saves).toBe(0);
      },
    );
  });

  // An unlisted folder never stands in: the entry is git's main row, which is the
  // identity itself for the first and refused, and the folder's parent for the second.
  it.each([
    [
      "stays",
      BARE,
      "C:/repos/proj/gone",
      "C:/repos/proj/gone",
      SESSION_WT,
      MAIN,
    ],
    [
      "waits on git's main row",
      DOT,
      "C:/repos/dot/gone",
      DOT_ROW,
      DOT_SESSION,
      IN_DOT,
    ],
  ])(
    "a tab whose worktree is gone %s after a landing its list leaves out, until a listed one",
    async (_n, identity, path, meanwhile, session, listed) => {
      foldersGone();
      seed([A, { identity, path, name: "gone" }]);
      const store = await fresh();
      await store.healRepoTab({ path: session, name: "s" });
      expect(store.getRepoTabs()[1].path).toBe(meanwhile);
      await store.healRepoTab(listed);
      const expected = [A, { identity, ...listed }];
      await vi.waitFor(() => expect(diskTabs()).toEqual(expected));
      expect(store.getRepoTabs()).toEqual(expected);
    },
  );

  it.each<[string, (store: Store) => unknown, RepoTabEntry]>([
    [
      "re-pointed to another repository",
      (store) => store.retargetRepoTab(DOT, D),
      D,
    ],
    [
      "moved to another folder of its own",
      (store) => store.rehomeRepoTabs(DOT_ROW, "C:/repos/dot/feat", DOT),
      { identity: DOT, path: "C:/repos/dot/feat", name: "feat" },
    ],
  ])(
    "leaves a tab that was %s while the worktrees were read",
    async (_n, change, expected) => {
      seed([A, DOT_TAB]);
      const rows = [bareRow(DOT_ROW), wt(DOT_MAIN), wt("C:/repos/dot/feat")];
      let answer = (_rows: unknown) => undefined as void;
      h.list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      const store = await fresh();
      const heal = store.healRepoTab(IN_DOT);
      await vi.waitFor(() => expect(h.list).toHaveBeenCalledOnce());
      await change(store);
      await saved();
      answer(rows);
      await heal;
      expect(store.getRepoTabs()).toEqual([A, expected]);
      expect(diskTabs()).toEqual([A, expected]);
      expect(h.locks).toBe(1);
    },
  );

  it("reads no worktrees for a landing in another repository, tabbed or not", async () => {
    seed([A, BARE_TAB]);
    const store = await fresh();
    await store.healRepoTab({ path: A.path, name: A.name });
    await store.healRepoTab({ path: C.path, name: C.name });
    expect(h.identity.mock.calls).toEqual([[A.path], [C.path]]);
    expect(h.list).not.toHaveBeenCalled();
    expect(h.locks + h.sets + h.saves).toBe(0);
    expect(store.getRepoTabs()).toEqual([A, BARE_TAB]);
  });

  it("changes nothing from a worktree its list leaves out, and a listed one corrects the tab", async () => {
    seed([A, BARE_TAB]);
    const store = await fresh();
    await store.healRepoTab({ path: SESSION_WT, name: "s1" });
    expect(store.getRepoTabs()).toEqual([A, BARE_TAB]);
    expect(h.list).toHaveBeenCalledOnce();
    expect(h.locks).toBe(0);
    await store.healRepoTab(MAIN);
    await saved();
    expect(diskTabs()).toEqual([A, HEALED]);
  });

  it.each([
    ["the identity", () => h.identity.mockRejectedValue(new Error("git"))],
    ["the worktrees", () => h.list.mockRejectedValue(new Error("git"))],
  ])("stays quiet when %s can't be read", async (_n, arrange) => {
    seed([BARE_TAB]);
    const warn = vi.spyOn(console, "warn");
    arrange();
    const store = await fresh();
    await expect(store.healRepoTab(MAIN)).resolves.toBeUndefined();
    expect(store.getRepoTabs()).toEqual([BARE_TAB]);
    expect(h.locks).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves the tab when another one already has the folder", async () => {
    const taken = { ...A, path: BARE_MAIN };
    seed([taken, BARE_TAB]);
    const store = await fresh();
    await store.healRepoTab(MAIN);
    expect(h.list).toHaveBeenCalledOnce();
    expect(store.getRepoTabs()).toEqual([taken, BARE_TAB]);
    expect(h.locks).toBe(0);
  });

  it("keeps the first of two landings' checkouts", async () => {
    seed([BARE_TAB]);
    const store = await fresh();
    await Promise.all([
      store.healRepoTab(MAIN),
      store.healRepoTab({ path: BARE_FEAT, name: "feat" }),
    ]);
    await saved();
    expect(store.getRepoTabs()).toEqual([HEALED]);
    expect(diskTabs()).toEqual([HEALED]);
    expect(h.locks).toBe(1);
  });

  it("leaves a tab closed during its lookups closed", async () => {
    seed([A, BARE_TAB]);
    let answer = (_rows: unknown) => undefined as void;
    h.list.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const store = await fresh();
    const heal = store.healRepoTab(MAIN);
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledOnce());
    await store.closeRepoTab(BARE);
    answer([wt(BARE, true), wt(BARE_MAIN)]);
    await heal;
    expect(store.getRepoTabs()).toEqual([A]);
    expect(diskTabs()).toEqual([A]);
    expect(h.locks).toBe(1);
  });

  it("doesn't bring back a tab another window closed", async () => {
    seed([A, BARE_TAB]);
    const store = await fresh();
    await store.loadRepoTabs();
    h.onReload = () => h.disk.set("tabs", [A]);
    await store.healRepoTab(MAIN);
    await vi.waitFor(() => expect(store.getRepoTabs()).toEqual([A]));
    expect(diskTabs()).toEqual([A]);
    expect(h.sets).toBe(0);
  });
});

describe("tabInstanceListed", () => {
  it("stays true for its tab while listed, moved or re-pointed, and is false for an identity no tab has", async () => {
    seed([A, B, C]);
    const store = await fresh();
    await store.loadRepoTabs();
    const a = store.tabInstanceListed(A.identity);
    const b = store.tabInstanceListed(B.identity);
    expect(store.tabInstanceListed("C:/nope/.git")()).toBe(false);
    expect(a()).toBe(true);
    store.moveRepoTab(A.identity, 2);
    expect(store.getRepoTabs().map((t) => t.identity)).toEqual([
      B.identity,
      C.identity,
      A.identity,
    ]);
    expect(a()).toBe(true);
    expect(store.retargetRepoTab(B.identity, tab(4))).toBe(true);
    expect(b()).toBe(true);
  });

  it("is false once its tab closes, also after the repository is added again", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const a = store.tabInstanceListed(A.identity);
    store.closeRepoTab(A.identity);
    expect(a()).toBe(false);
    await store.addRepoTab({ path: A.path, name: A.name });
    expect(store.getRepoTabs().map((t) => t.identity)).toEqual([
      B.identity,
      A.identity,
    ]);
    expect(a()).toBe(false);
    expect(store.tabInstanceListed(A.identity)()).toBe(true);
  });
});

describe("timing and merging", () => {
  it("lands two mutations issued together, in call order", async () => {
    seed([A, B, C, D]);
    const store = await fresh();
    await store.loadRepoTabs();
    store.closeRepoTab(A.identity);
    store.moveRepoTab(D.identity, 1);
    expect(store.getRepoTabs()).toEqual([B, D, C]);
    await vi.waitFor(() => expect(h.saves).toBe(2));
    expect(diskTabs()).toEqual([B, D, C]);
    expect(store.getRepoTabs()).toEqual([B, D, C]);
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

describe("removalUndone", () => {
  /** The ids of the changes whose optimistic deliveries arrived, in order. */
  function changeIds(store: Store) {
    const ids: number[] = [];
    store.onRepoTabsChange((_tabs, delivery) => {
      if (delivery?.change !== undefined && !delivery.rollback)
        ids.push(delivery.change);
    });
    return ids;
  }

  it("is true for a failed change's removal while the saved list has the tab", async () => {
    seed([A, B]);
    h.failSave = true;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = changeIds(store);
    await store.closeRepoTab(A.identity);
    expect(store.removalUndone(A.identity, ids[0])).toBe(true);
    // The saved list is compared by normPath.
    const respelled = A.identity.replace(/\//g, "\\").toUpperCase();
    expect(store.removalUndone(respelled, ids[0])).toBe(true);
  });

  it("is false for a failed change once a later save drops the tab", async () => {
    seed([A, B]);
    h.failSave = true;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = changeIds(store);
    await store.closeRepoTab(A.identity);
    h.failSave = false;
    await store.closeRepoTab(A.identity);
    expect(diskTabs()).toEqual([B]);
    expect(ids).toHaveLength(2);
    expect(store.removalUndone(A.identity, ids[0])).toBe(false);
  });

  it("is false for a change that saved, the tab still listed", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = changeIds(store);
    await store.moveRepoTab(B.identity, 0);
    expect(diskTabs()).toEqual([B, A]);
    expect(ids).toHaveLength(1);
    expect(store.removalUndone(A.identity, ids[0])).toBe(false);
  });

  it("is false once the tab left the saved list after the change, even when another window puts it back", async () => {
    seed([A, B]);
    h.failSave = true;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = changeIds(store);
    await store.closeRepoTab(A.identity);
    h.failSave = false;
    await store.closeRepoTab(A.identity);
    expect(diskTabs()).toEqual([B]);
    // Another window puts A back; the next save here merges it in.
    seed([B, A]);
    await store.addRepoTab({ path: C.path, name: C.name });
    expect(diskTabs()).toEqual([B, A, C]);
    expect(store.getRepoTabs()).toEqual([B, A, C]);
    expect(ids).toHaveLength(3);
    expect(store.removalUndone(A.identity, ids[0])).toBe(false);
  });

  it("is true when the tab left the saved list before the change and came back", async () => {
    seed([A, B]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = changeIds(store);
    await store.closeRepoTab(A.identity);
    expect(diskTabs()).toEqual([B]);
    seed([B, A]);
    await store.addRepoTab({ path: C.path, name: C.name });
    expect(store.getRepoTabs()).toEqual([B, A, C]);
    h.failSave = true;
    await store.closeRepoTab(A.identity);
    expect(ids).toHaveLength(3);
    expect(store.removalUndone(A.identity, ids[2])).toBe(true);
  });

  it("is false for a failed add, whose tab the saved list never had", async () => {
    seed([A]);
    h.failSave = true;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = changeIds(store);
    await expect(
      store.addRepoTab({ path: B.path, name: B.name }),
    ).rejects.toThrow(/disk full/);
    expect(ids).toHaveLength(1);
    expect(store.removalUndone(B.identity, ids[0])).toBe(false);
  });

  it("is false once a save here dropped a tab only the disk list had, though it is back", async () => {
    seed([A, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = changeIds(store);
    h.failSave = true;
    await expect(
      store.addRepoTab({ path: B.path, name: B.name }),
    ).rejects.toThrow(/disk full/);
    h.failSave = false;
    // Another window adds B; closing the others here writes a list without it.
    seed([A, C, B]);
    await store.closeOtherRepoTabs(A.identity);
    expect(diskTabs()).toEqual([A]);
    // B comes back from another window, and the next save here merges it in.
    seed([A, B]);
    await store.addRepoTab({ path: D.path, name: D.name });
    expect(store.getRepoTabs()).toEqual([A, B, D]);
    expect(ids).toHaveLength(3);
    expect(store.removalUndone(B.identity, ids[0])).toBe(false);
  });

  /** Close B, then two more changes, all three pending together: the first
   *  and last saves fail, the middle one saves. */
  async function closeAroundASave(store: Store, middle: () => unknown) {
    const gate = gated();
    // Each write's reload decides whether its save fails.
    const plan = [true, false, true];
    const next = () => {
      h.failSave = plan.shift() ?? false;
      h.onReload = plan.length > 0 ? next : null;
    };
    h.onReload = next;
    const ids = changeIds(store);
    const closing = store.closeRepoTab(B.identity);
    const middling = middle();
    await vi.waitFor(() => expect(ids).toHaveLength(2));
    const others = store.closeOtherRepoTabs(A.identity);
    gate.release();
    await Promise.all([closing, middling, others]);
    expect(ids).toHaveLength(3);
    return ids;
  }

  it("stays true across a middle save that only reorders the saved list", async () => {
    seed([A, B, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = await closeAroundASave(store, () =>
      store.moveRepoTab(C.identity, 0),
    );
    expect(diskTabs()).toEqual([C, A, B]);
    expect(store.getRepoTabs()).toEqual([C, A, B]);
    expect(store.removalUndone(B.identity, ids[0])).toBe(true);
  });

  it("stays true across a middle save that adds another tab", async () => {
    seed([A, B, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = await closeAroundASave(store, () =>
      store.addRepoTab({ path: D.path, name: D.name }),
    );
    expect(diskTabs()).toEqual([A, B, C, D]);
    expect(store.getRepoTabs()).toEqual([A, B, C, D]);
    expect(store.removalUndone(B.identity, ids[0])).toBe(true);
  });

  it("stays true across a middle save that swaps another tab for a new one", async () => {
    seed([A, B, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = await closeAroundASave(store, () =>
      store.retargetRepoTab(C.identity, D),
    );
    expect(diskTabs()).toEqual([A, B, D]);
    expect(store.getRepoTabs()).toEqual([A, B, D]);
    expect(store.removalUndone(B.identity, ids[0])).toBe(true);
  });

  it("is false once another window took the tab away and put it back before the close's save", async () => {
    seed([A, B, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const gate = gated();
    // Each write's reload stages another window's disk list first: without B
    // for the first reorder, with B again for the second; the close then fails.
    const plan: (() => void)[] = [
      () => seed([A, C]),
      () => seed([C, A, B]),
      () => {
        h.failSave = true;
      },
    ];
    const next = () => {
      plan.shift()?.();
      h.onReload = plan.length > 0 ? next : null;
    };
    h.onReload = next;
    const ids = changeIds(store);
    const reorders = [
      store.moveRepoTab(C.identity, 0),
      store.moveRepoTab(A.identity, 0),
    ];
    const closing = store.closeRepoTab(B.identity);
    gate.release();
    await Promise.all([...reorders, closing]);
    expect(ids).toHaveLength(3);
    expect(diskTabs()).toEqual([A, C, B]);
    expect(store.getRepoTabs()).toEqual([A, C, B]);
    expect(store.removalUndone(B.identity, ids[2])).toBe(false);
  });

  it("is true for this window's own add and then close, the close's save failing", async () => {
    seed([A]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const gate = gated();
    h.onReload = () => {
      h.onReload = () => {
        h.failSave = true;
      };
    };
    const ids = changeIds(store);
    const adding = store.addRepoTab({ path: B.path, name: B.name });
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    const closing = store.closeRepoTab(B.identity);
    gate.release();
    await Promise.all([adding, closing]);
    expect(diskTabs()).toEqual([A, B]);
    expect(store.getRepoTabs()).toEqual([A, B]);
    expect(store.removalUndone(B.identity, ids[1])).toBe(true);
  });

  it("stays true when only a failed save read the tab from another window", async () => {
    seed([A]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const gate = gated();
    // Another window adds B before the first save, which fails, and removes it
    // before the second; this window then adds B itself and closes it.
    const plan: (() => void)[] = [
      () => {
        seed([A, B]);
        h.failSave = true;
      },
      () => {
        seed([A]);
        h.failSave = false;
      },
      () => {
        h.failSave = true;
      },
    ];
    const next = () => {
      plan.shift()?.();
      h.onReload = plan.length > 0 ? next : null;
    };
    h.onReload = next;
    const ids = changeIds(store);
    const failing = store
      .addRepoTab({ path: C.path, name: C.name })
      .catch(() => undefined);
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    const adding = store.addRepoTab({ path: B.path, name: B.name });
    await vi.waitFor(() => expect(ids).toHaveLength(2));
    const closing = store.closeRepoTab(B.identity);
    gate.release();
    await Promise.all([failing, adding, closing]);
    expect(diskTabs()).toEqual([A, B]);
    expect(store.getRepoTabs()).toEqual([A, B]);
    expect(store.removalUndone(B.identity, ids[2])).toBe(true);
  });

  it("is false once a save that writes nothing adopts a disk list with the tab", async () => {
    seed([A, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const ids = changeIds(store);
    h.failSave = true;
    await expect(
      store.addRepoTab({ path: B.path, name: B.name }),
    ).rejects.toThrow(/disk full/);
    h.failSave = false;
    // Another window adds B and D, so adding D here finds it saved already.
    seed([A, C, B, D]);
    const sets = h.sets;
    const saves = h.saves;
    await store.addRepoTab({ path: D.path, name: D.name });
    expect(h.sets).toBe(sets);
    expect(h.saves).toBe(saves);
    expect(store.getRepoTabs()).toEqual([A, C, B, D]);
    expect(ids).toHaveLength(2);
    expect(store.removalUndone(B.identity, ids[0])).toBe(false);
  });

  it("is false once a save dropped the tab, though this window's own relocation puts it back", async () => {
    seed([A, B, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const gate = gated();
    // The close of B fails; closing the others, which also hides B, saves.
    const plan = [true, false];
    const next = () => {
      h.failSave = plan.shift() ?? false;
      h.onReload = plan.length > 0 ? next : null;
    };
    h.onReload = next;
    const ids = changeIds(store);
    const closing = store.closeRepoTab(B.identity);
    const others = store.closeOtherRepoTabs(A.identity);
    gate.release();
    await Promise.all([closing, others]);
    expect(diskTabs()).toEqual([A]);
    // A relocation re-keys A's tab onto B's identity: this window's own write.
    await store.rehomeRepoTabs(A.path, A.path, B.identity);
    const saved = diskTabs() as RepoTabEntry[];
    expect(saved.map((t) => t.identity)).toEqual([B.identity]);
    expect(store.getRepoTabs().map((t) => t.identity)).toEqual([B.identity]);
    expect(ids).toHaveLength(3);
    expect(store.removalUndone(B.identity, ids[0])).toBe(false);
  });

  it("is false once a save that writes nothing adopts a list without the tab, though this window's own relocation puts it back", async () => {
    seed([A, B, C]);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    const gate = gated();
    // The close of B fails. Another window then saves [A], so closing the
    // others here finds nothing to write and adopts that list.
    let before = { sets: 0, saves: 0 };
    const plan: (() => void)[] = [
      () => {
        h.failSave = true;
      },
      () => {
        h.failSave = false;
        seed([A]);
        before = { sets: h.sets, saves: h.saves };
      },
    ];
    const next = () => {
      plan.shift()?.();
      h.onReload = plan.length > 0 ? next : null;
    };
    h.onReload = next;
    const ids = changeIds(store);
    const closing = store.closeRepoTab(B.identity);
    const others = store.closeOtherRepoTabs(A.identity);
    gate.release();
    await Promise.all([closing, others]);
    expect({ sets: h.sets, saves: h.saves }).toEqual(before);
    expect(store.getRepoTabs()).toEqual([A]);
    // A relocation re-keys A's tab onto B's identity: this window's own write.
    await store.rehomeRepoTabs(A.path, A.path, B.identity);
    const saved = diskTabs() as RepoTabEntry[];
    expect(saved.map((t) => t.identity)).toEqual([B.identity]);
    expect(ids).toHaveLength(3);
    expect(store.removalUndone(B.identity, ids[0])).toBe(false);
  });

  it("is false for no change", async () => {
    seed([A, B]);
    h.failSave = true;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = await fresh();
    await store.loadRepoTabs();
    await store.closeRepoTab(A.identity);
    expect(store.removalUndone(A.identity, undefined)).toBe(false);
  });
});

describe("the tab writes answer their save", () => {
  const WRITES: [string, (store: Store) => Promise<unknown>][] = [
    ["a close", (store) => store.closeRepoTab(A.identity)],
    ["Close other tabs", (store) => store.closeOtherRepoTabs(A.identity)],
    ["a move", (store) => store.moveRepoTab(B.identity, 0)],
    ["a close by folder", (store) => store.closeRepoTabAt(A.path)],
  ];

  it.each(WRITES)(
    "%s answers a failed save's error, never rejecting, and is taken back",
    async (_name, write) => {
      seed([A, B]);
      h.failSave = true;
      const warn = vi
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      const store = await fresh();
      await store.loadRepoTabs();
      const answer = await write(store);
      expect(answer).toEqual({ error: new Error("disk full") });
      expect(warn).toHaveBeenCalledOnce();
      expect(store.getRepoTabs()).toEqual([A, B]);
      expect(diskTabs()).toEqual([A, B]);
    },
  );

  it.each(WRITES)("%s answers null once saved", async (_name, write) => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    await expect(write(store)).resolves.toBeNull();
    expect(h.saves).toBe(1);
  });

  it.each([
    ["a close", (store: Store) => store.closeRepoTab(C.identity)],
    [
      "Close other tabs",
      (store: Store) => store.closeOtherRepoTabs(C.identity),
    ],
    ["a move", (store: Store) => store.moveRepoTab(A.identity, 0)],
  ])(
    "%s that changes nothing answers null and takes no lock",
    async (_name, write) => {
      seed([A, B]);
      const store = await fresh();
      await store.loadRepoTabs();
      await expect(write(store)).resolves.toBeNull();
      expect(h.locks).toBe(0);
    },
  );

  it("a close by folder before the load lands closes that folder's tab on disk", async () => {
    seed([A, B]);
    const gate = gated();
    const store = await fresh();
    const loading = store.loadRepoTabs();
    expect(store.getRepoTabs()).toEqual([]);
    const closing = store.closeRepoTabAt("c:\\REPOS\\r1");
    gate.release();
    await loading;
    await expect(closing).resolves.toBeNull();
    expect(diskTabs()).toEqual([B]);
    expect(store.getRepoTabs()).toEqual([B]);
  });

  it("a close by folder no tab has saves nothing", async () => {
    seed([A, B]);
    const store = await fresh();
    await expect(store.closeRepoTabAt("C:/repos/r9")).resolves.toBeNull();
    expect(h.saves).toBe(0);
    expect(diskTabs()).toEqual([A, B]);
  });
});

describe("repoTabsRead", () => {
  it("is false before the load, through a failed load and past its bound", async () => {
    vi.useFakeTimers();
    seed([A]);
    h.failLoads = 1;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const gate = gated();
    const store = await fresh();
    expect(store.repoTabsRead()).toBe(false);
    const load = store.loadRepoTabs();
    await vi.advanceTimersByTimeAsync(store.REPO_TABS_LOAD_BOUND_MS);
    // The read is still held: the bound settles the signal, not the read.
    expect(store.repoTabsLoadSettled()).toBe(true);
    expect(store.repoTabsRead()).toBe(false);
    gate.release();
    await load;
    expect(store.repoTabsRead()).toBe(false);
    await store.loadRepoTabs();
    expect(store.repoTabsRead()).toBe(true);
  });

  it("turns true on a write that saved, with no load read", async () => {
    seed([A]);
    const store = await fresh();
    await store.closeRepoTabAt(A.path);
    expect(store.repoTabsRead()).toBe(true);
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

  it("answers no entry when the departure's own read fails", async () => {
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
    expect(plan?.entry()).toBeNull();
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

  it("makes no identity call for a path whose plan a departure-free rule refuses", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const commands = unmockedCommands.length;
    // The departure is unknown to memory; the target already has a tab.
    expect(store.planRetarget("C:/u", { path: B.path }, "open")).toBeNull();
    expect(store.planRetarget("C:/u", { path: B.path }, "history")).toBeNull();
    noCalls(commands);
  });

  it("uses a capture as given, with no second capture and no second read", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    const departure = store.captureDeparture(R1_WT);
    expect(h.identity.mock.calls).toEqual([[R1_WT]]);
    const plan = store.planRetarget(departure, { path: Z.path }, "open");
    await plan?.settled;
    expect(h.identity.mock.calls.map(([p]) => p).sort()).toEqual(
      [R1_WT, Z.path].sort(),
    );
    expect(plan?.entry()).toEqual(Z);
  });

  it("keeps a capture taken as no tab at none after the folder gains a tab", async () => {
    seed([A]);
    const store = await fresh();
    await store.loadRepoTabs();
    h.peek.set("C:/u", "C:/u/.git");
    const departure = store.captureDeparture("C:/u");
    expect(departure.state()).toBe("none");
    await store.addRepoTab({ path: "C:/u", name: "u" });
    expect(store.tabForPath("C:/u")).not.toBeNull();
    expect(departure.state()).toBe("none");
    expect(departure.tab()).toBeNull();
    expect(store.planRetarget(departure, { path: Z.path }, "open")).toBeNull();
  });

  it.each(["before", "after"] as const)(
    "resolves a held departure read against the list at the capture, the folder kept %s the target resolves",
    async (when) => {
      seed([A]);
      const store = await fresh();
      await store.loadRepoTabs();
      const departure = deferDeparture("C:/u");
      const target: { release: () => void } = { release: () => undefined };
      let targetAnswered = false;
      const list = h.list.getMockImplementation();
      h.list.mockImplementation(async (p, opts) => {
        if (p === Z.path && when === "before")
          await new Promise<void>((r) => {
            target.release = r;
          });
        const answer = await list?.(p, opts);
        if (p === Z.path) targetAnswered = true;
        return answer;
      });
      const plan = store.planRetarget("C:/u", { path: Z.path }, "open");
      expect(plan).not.toBeNull();
      if (when === "after") await new Promise((r) => setTimeout(r, 10));
      expect(targetAnswered).toBe(when === "after");
      await store.addRepoTab({ path: "C:/u", name: "u" });
      target.release();
      departure.release();
      await plan?.settled;
      expect(plan?.entry()).toBeNull();
      expect(plan?.land("C:/u")).toBe(false);
      expect(store.getRepoTabs().map((t) => t.name)).toEqual(["r1", "u"]);
    },
  );

  it.each([
    ["rejects", () => Promise.reject(new Error("ipc down"))],
    ["is still pending at the ask", () => new Promise<string>(() => undefined)],
  ])(
    "re-points nothing when the departure's read %s and the folder is kept in the hold",
    async (_n, firstRead) => {
      seed([A]);
      const store = await fresh();
      await store.loadRepoTabs();
      const resolve = h.identity.getMockImplementation();
      let first = true;
      h.identity.mockImplementation((p) => {
        if (p === "C:/u" && first) {
          first = false;
          return firstRead();
        }
        return (resolve ?? (async () => p))(p);
      });
      const plan = store.planRetarget("C:/u", { path: Z.path }, "open");
      expect(plan).not.toBeNull();
      await store.addRepoTab({ path: "C:/u", name: "u" });
      await vi.waitFor(() =>
        expect(h.list).toHaveBeenCalledWith(Z.path, { prune: false }),
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(plan?.entry()).toBeNull();
      expect(plan?.land("C:/u")).toBe(false);
      expect(store.getRepoTabs().map((t) => t.name)).toEqual(["r1", "u"]);
    },
  );

  it("re-points the plan's cell from the tab on screen", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const plan = store.planRetarget(A.path, { path: Z.path }, "open");
    await plan?.settled;
    // Not the tab on screen: nothing changes.
    expect(plan?.land(B.path)).toBe(false);
    expect(plan?.land(null)).toBe(false);
    expect(store.getRepoTabs()).toEqual([A, B]);
    expect(plan?.land(A.path)).toBe(true);
    expect(store.getRepoTabs()).toEqual([Z, B]);
  });

  it("re-points a history step's cell only while the screen is on it", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const plan = store.planRetarget(A.path, { path: Z.path }, "history");
    await plan?.settled;
    expect(plan?.land(B.path)).toBe(false);
    expect(store.getRepoTabs()).toEqual([A, B]);
    expect(plan?.land(A.path)).toBe(true);
    expect(store.getRepoTabs()).toEqual([Z, B]);
  });

  it("follows the cell through an earlier landing's re-point", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const Y = { identity: "C:/y/.git", path: "C:/y", name: "y" };
    const first = store.planRetarget(A.path, { path: Z.path }, "open");
    const second = store.planRetarget(A.path, { path: Y.path }, "open");
    await Promise.all([first?.settled, second?.settled]);
    expect(first?.land(A.path)).toBe(true);
    expect(second?.land(Z.path)).toBe(true);
    expect(store.getRepoTabs()).toEqual([Y, B]);
    await vi.waitFor(() => expect(h.saves).toBe(2));
    expect(diskTabs()).toEqual([Y, B]);
  });

  it("re-points nothing once the captured tab closed in the hold", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const departure = store.captureDeparture(A.path);
    const plan = store.planRetarget(departure, { path: Z.path }, "open");
    await plan?.settled;
    store.closeRepoTab(A.identity);
    expect(departure.state()).toBe("cell");
    expect(departure.tab()).toBeNull();
    expect(plan?.land(A.path)).toBe(false);
    expect(store.getRepoTabs()).toEqual([B]);
  });

  describe("given a caller's earlier capture", () => {
    it("refuses a given capture of no tab, the folder kept in between", async () => {
      seed([A, B]);
      const store = await fresh();
      await store.loadRepoTabs();
      h.peek.set("C:/u", "C:/u/.git");
      const given = store.captureDeparture("C:/u");
      await store.addRepoTab({ path: "C:/u", name: "u" });
      const plan = store.planRetarget("C:/u", { path: Z.path }, "open");
      await plan?.settled;
      expect(plan?.land("C:/u", given)).toBe(false);
      expect(store.getRepoTabs().map((t) => t.name)).toEqual(["r1", "r2", "u"]);
      // Without it, the call-time capture decides.
      expect(plan?.land("C:/u")).toBe(true);
      expect(store.getRepoTabs()).toEqual([A, B, Z]);
    });

    it("refuses a given live cell that is not the tab on screen", async () => {
      seed([A, B]);
      const store = await fresh();
      await store.loadRepoTabs();
      const given = store.captureDeparture(B.path);
      const plan = store.planRetarget(A.path, { path: Z.path }, "open");
      await plan?.settled;
      expect(plan?.land(A.path, given)).toBe(false);
      expect(store.getRepoTabs()).toEqual([A, B]);
    });

    it("refuses a given capture still pending", async () => {
      seed([A, B]);
      const store = await fresh();
      await store.loadRepoTabs();
      const gate = deferDeparture(R1_WT);
      const given = store.captureDeparture(R1_WT);
      expect(given.state()).toBe("pending");
      const plan = store.planRetarget(A.path, { path: Z.path }, "open");
      await plan?.settled;
      expect(plan?.land(A.path, given)).toBe(false);
      expect(store.getRepoTabs()).toEqual([A, B]);
      gate.release();
      await given.settled;
      expect(given.tab()).toEqual(A);
    });

    it("re-points with a given capture of the plan's own cell", async () => {
      seed([A, B]);
      const store = await fresh();
      await store.loadRepoTabs();
      const given = store.captureDeparture(A.path);
      const plan = store.planRetarget(A.path, { path: Z.path }, "open");
      await plan?.settled;
      expect(plan?.land(A.path, given)).toBe(true);
      expect(store.getRepoTabs()).toEqual([Z, B]);
      expect(given.tab()).toEqual(Z);
    });
  });
});

describe("captureDeparture", () => {
  const R1_WT = "C:/repos/r1-wt";

  it("answers from memory with no IPC call", async () => {
    const commands = unmockedCommands.length;
    const empty = await fresh();
    await empty.loadRepoTabs();
    expect(empty.captureDeparture(A.path).state()).toBe("none");
    seed([A, B]);
    h.opened = false;
    const store = await fresh();
    await store.loadRepoTabs();
    const none = store.captureDeparture(null);
    expect([none.path, none.state(), none.tab()]).toEqual([null, "none", null]);
    const cell = store.captureDeparture("c:\\Repos\\R2");
    expect(cell.state()).toBe("cell");
    expect(cell.tab()).toBe(store.getRepoTabs()[1]);
    await expect(cell.settled).resolves.toBeUndefined();
    h.peek.set("C:/u", "C:/u/.git");
    expect(store.captureDeparture("C:/u").state()).toBe("none");
    expect(h.identity).not.toHaveBeenCalled();
    expect(unmockedCommands.length).toBe(commands);
  });

  it("starts one identity read for a folder memory cannot place, and resolves it to the cell", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const departure = store.captureDeparture(R1_WT);
    expect(h.identity.mock.calls).toEqual([[R1_WT]]);
    expect([departure.state(), departure.tab()]).toEqual(["pending", null]);
    await departure.settled;
    expect(departure.state()).toBe("cell");
    expect(departure.tab()).toEqual(A);
    expect(h.identity).toHaveBeenCalledOnce();
  });

  it.each([
    ["an identity with no tab", async (p: string) => `${p}/.git`, "C:/u"],
    // A folder spelled as A's identity: read as an identity, it would place A.
    ["the raw path", async (p: string) => p, A.identity],
    [
      "a rejection",
      async (): Promise<string> => {
        throw new Error("ipc down");
      },
      "C:/u",
    ],
  ])("reads %s as no tab", async (_n, read, folder) => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    h.identity.mockImplementation(read);
    const departure = store.captureDeparture(folder);
    expect(departure.state()).toBe("pending");
    await expect(departure.settled).resolves.toBeUndefined();
    expect([departure.state(), departure.tab()]).toEqual(["none", null]);
  });

  /** Holds R1_WT's first identity read until the returned function answers it;
   *  every other read answers at once. */
  const holdRead = () => {
    const resolve = h.identity.getMockImplementation();
    let answer: (identity: string) => void = () => undefined;
    let held = false;
    h.identity.mockImplementation((p) => {
      if (p !== R1_WT || held) return (resolve ?? (async () => p))(p);
      held = true;
      return new Promise<string>((r) => {
        answer = r;
      });
    });
    return (identity: string) => answer(identity);
  };

  it("resolves a held read to the cell, which has followed a re-point meanwhile", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const answer = holdRead();
    const departure = store.captureDeparture(R1_WT);
    expect(departure.state()).toBe("pending");
    expect(store.retargetRepoTab(A.identity, Z)).toBe(true);
    answer(A.identity);
    await departure.settled;
    expect(departure.state()).toBe("cell");
    expect(departure.tab()).toEqual(Z);
  });

  it("resolves a held read to a dead cell when its tab closed and was added back", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const answer = holdRead();
    const departure = store.captureDeparture(R1_WT);
    expect(departure.state()).toBe("pending");
    store.closeRepoTab(A.identity);
    await store.addRepoTab({ path: A.path, name: A.name });
    expect(store.getRepoTabs().map((t) => t.identity)).toContain(A.identity);
    answer(A.identity);
    await departure.settled;
    expect(departure.state()).toBe("cell");
    expect(departure.tab()).toBeNull();
  });

  it.each([
    [
      "throws synchronously",
      (): Promise<string> => {
        throw new Error("sync");
      },
    ],
    // A's own identity, which would place the folder were it read.
    ["answers a non-promise", () => A.identity as unknown as Promise<string>],
  ])(
    "never throws when the resolver %s, and reads no tab at once",
    async (_n, read) => {
      seed([A]);
      const store = await fresh();
      await store.loadRepoTabs();
      h.identity.mockImplementation(read);
      let departure: ReturnType<Store["captureDeparture"]> | undefined;
      expect(() => {
        departure = store.captureDeparture("C:/u");
      }).not.toThrow();
      expect(h.identity).toHaveBeenCalledOnce();
      expect([departure?.state(), departure?.tab()]).toEqual(["none", null]);
      await expect(departure?.settled).resolves.toBeUndefined();
    },
  );
});

describe("departure cells", () => {
  const Y = { identity: "C:/y/.git", path: "C:/y", name: "y" };

  it("follows its tab through two re-points and a move", async () => {
    seed([A, B, C]);
    const store = await fresh();
    await store.loadRepoTabs();
    const departure = store.captureDeparture(A.path);
    expect(store.retargetRepoTab(A.identity, Z)).toBe(true);
    expect(departure.tab()).toEqual(Z);
    const atZ = store.captureDeparture(Z.path);
    expect(store.retargetRepoTab(Z.identity, Y)).toBe(true);
    expect(departure.tab()).toEqual(Y);
    expect(atZ.tab()).toEqual(Y);
    store.moveRepoTab(Y.identity, 2);
    expect(store.getRepoTabs()).toEqual([B, C, Y]);
    expect(departure.tab()).toEqual(Y);
    await vi.waitFor(() => expect(h.saves).toBe(3));
    expect(departure.tab()).toEqual(Y);
  });

  it("follows a re-home that keeps the identity, and not one that changes it", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const departure = store.captureDeparture(A.path);
    await store.rehomeRepoTabs(A.path, "D:/moved", "D:/moved");
    expect(departure.tab()).toEqual({
      identity: A.identity,
      path: "D:/moved",
      name: "moved",
    });
    await store.rehomeRepoTabs("D:/moved", "D:/again", "D:/again/.git");
    expect(store.getRepoTabs()[0].identity).toBe("D:/again/.git");
    expect(departure.tab()).toBeNull();
  });

  it.each([
    ["closed", (s: Store) => s.closeRepoTab(A.identity)],
    ["closed by close others", (s: Store) => s.closeOtherRepoTabs(B.identity)],
    [
      "dropped by a disk re-apply",
      (s: Store) => {
        h.onReload = () => h.disk.set("tabs", [B, C]);
        s.closeRepoTab(C.identity);
      },
    ],
    [
      "re-pointed by a write that failed",
      (s: Store) => {
        h.failSave = true;
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        s.retargetRepoTab(A.identity, Z);
      },
    ],
    [
      "forgotten by the test reset",
      async (s: Store) => {
        await s.__resetRepoTabsForTests();
        await s.loadRepoTabs();
      },
    ],
  ])("is dead once its tab is %s", async (_n, act) => {
    seed([A, B, C]);
    const store = await fresh();
    await store.loadRepoTabs();
    const departure = store.captureDeparture(A.path);
    await act(store);
    await new Promise((r) => setTimeout(r, 10));
    expect(departure.state()).toBe("cell");
    expect(departure.tab()).toBeNull();
  });

  it("is a different cell for a tab added back under the same identity", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const departure = store.captureDeparture(A.path);
    store.closeRepoTab(A.identity);
    await store.addRepoTab({ path: A.path, name: A.name });
    expect(store.getRepoTabs()).toEqual([B, A]);
    expect(departure.tab()).toBeNull();
    expect(store.captureDeparture(A.path).tab()).toEqual(A);
  });

  it("stays with the target's tab when another window already lists it", async () => {
    seed([A, B]);
    const store = await fresh();
    await store.loadRepoTabs();
    const departure = store.captureDeparture(A.path);
    h.onReload = () => h.disk.set("tabs", [A, Z, B]);
    expect(store.retargetRepoTab(A.identity, Z)).toBe(true);
    await vi.waitFor(() => expect(store.getRepoTabs()).toEqual([A, Z, B]));
    expect(departure.tab()).toEqual(Z);
    expect(store.captureDeparture(A.path).tab()).toEqual(A);
  });

  it("a capture stays with its repository when a failed write changes nothing", async () => {
    seed([A, Z]);
    const store = await fresh();
    await store.loadRepoTabs();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // Holding the lock holds the first write's save; the second queues behind it.
    let unlock: () => void = () => undefined;
    h.lockTail = new Promise<void>((r) => {
      unlock = r;
    });
    expect(store.retargetRepoTab(A.identity, B)).toBe(true);
    expect(store.retargetRepoTab(B.identity, A)).toBe(true);
    expect(store.getRepoTabs()).toEqual([A, Z]);
    const capture = store.captureDeparture(A.path);
    const deliveries = record(store);
    h.failSave = true;
    unlock();
    await vi.waitFor(() => expect(h.saves).toBe(1));
    await new Promise((r) => setTimeout(r, 10));
    expect(store.getRepoTabs()).toEqual([A, Z]);
    expect(capture.tab()).toEqual(A);
    expect(deliveries).toEqual([]);
    h.failSave = false;
    const plan = store.planRetarget(
      capture,
      { path: C.path, name: C.name },
      "open",
    );
    expect(plan).not.toBeNull();
    await plan?.settled;
    expect(plan?.land(A.path)).toBe(true);
    expect(store.getRepoTabs()).toEqual([C, Z]);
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
