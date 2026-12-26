// Settings whose values were lost are defaults nobody chose: the file says so until the user
// has answered, and so does every settings object made from it.
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  disk,
  putSettings,
  quit,
  resetDisk,
  step,
} from "./fixtures/settings-disk";

// Every window imports the settings modules anew.
vi.setConfig({ testTimeout: 60_000 });

const h = vi.hoisted(() => ({ notice: vi.fn() }));
vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock("@/lib/store-set-aside-notice", () => ({
  noticeStoreSetAside: h.notice,
}));
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<object>()),
  repoIdentity: async (path: string) => path,
}));

const KEPT = "C:\\data\\settings.json.damaged";
const REPO = { path: "C:/repos/shop", name: "shop" };
const MARK = { unchecked: true, keptAt: KEPT };
const MARK_SEEN = { isUnchecked: true, keptAt: KEPT };
const put = (file: object) => putSettings(JSON.stringify(file));
const onDisk = () => JSON.parse(disk.text ?? "null");
/** What the marks of a settings object point at. */
const marksOf = (settings: object) =>
  Object.getOwnPropertySymbols(settings).map((mark) =>
    Reflect.get(settings, mark),
  );
const server = (id: string) =>
  ({
    id,
    name: id,
    transport: "stdio",
    command: "npx",
  }) as unknown as AppSettings["mcpServers"][number];

/** One window of the app: they share the file and what the plugin keeps of it. */
async function openWindow() {
  vi.resetModules();
  const api = await import("@/lib/settings/api");
  const marks = await import("@/lib/settings/stand-in");
  const state = await import("@/lib/settings/file-state");
  return { ...api, ...marks, ...state, file: state.useSettingsFile.getState };
}

beforeEach(() => {
  localStorage.clear();
  resetDisk();
  h.notice.mockClear();
});

describe("the mark in the file", () => {
  it.each([
    ["with the kept file", { ...MARK, settings: { zoom: 1.5 } }, KEPT, 1.5],
    ["alone", { unchecked: true }, null, 1],
    ["with something else as the path", { ...MARK, keptAt: 7 }, null, 1],
  ])("counts at a start: %s", async (_, file, keptAt, zoom) => {
    put(file);
    const app = await openWindow();
    const settings = await app.loadSettings();
    expect(settings.zoom).toBe(zoom);
    expect(app.isUncheckedSettings(settings)).toBe(true);
    expect(app.isStandIn(settings)).toBe(false);
    expect(app.file()).toMatchObject({
      isLost: true,
      isUnchecked: true,
      keptAt,
    });
    expect(disk.reads).toBe(1);
    expect({ ...localStorage }).toEqual({ "gd-settings-lost": "1" });
  });

  it.each([false, "true", 1, null])(
    "is nothing but true: %s",
    async (value) => {
      put({ unchecked: value, keptAt: KEPT, settings: {} });
      const app = await openWindow();
      expect(app.isUncheckedSettings(await app.loadSettings())).toBe(false);
      expect(app.file()).toMatchObject({ isUnchecked: false, keptAt: null });
    },
  );

  it("stays through the saves of other things", async () => {
    putSettings("{");
    const app = await openWindow();
    await app.addRecentRepo(REPO);
    await app.saveSettingsPatch({ zoom: 1.5 });
    expect(onDisk()).toMatchObject({
      ...MARK,
      settings: { zoom: 1.5, recentRepos: [{ name: "shop" }] },
    });
    expect(disk.writes).toEqual([
      "set settings",
      "save",
      "set settings",
      "save",
    ]);
    expect(Object.keys(localStorage)).toHaveLength(1);
    expect(h.notice).not.toHaveBeenCalled();
  });

  it("keeps the first kept file when the file is damaged again before any save", async () => {
    putSettings("{");
    const app = await openWindow();
    await app.loadSettings();
    disk.text = "[";
    expect(await app.readAgentIsolation()).toBeNull();
    expect(onDisk()).toEqual(MARK);
    expect(step.kept).toEqual({ [KEPT]: "{", [`${KEPT}-2`]: "[" });
    expect(app.file()).toMatchObject({ isLost: true, ...MARK_SEEN });
    expect(h.notice).not.toHaveBeenCalled();
    // Nor is the mark alone worth writing over a damaged file at the quit.
    disk.text = "{";
    quit();
    expect(disk.text).toBe("{");
  });

  it("goes with the answer, and only that", async () => {
    putSettings("{");
    const app = await openWindow();
    await app.addRecentRepo(REPO);
    const { settings } = onDisk();
    const before = { ...localStorage };
    await app.keepSettings();
    expect(app.file()).toMatchObject({
      isLost: true,
      isUnchecked: false,
      keptAt: null,
    });
    expect(onDisk()).toEqual({ settings });
    expect({ ...localStorage }).toEqual(before);
    expect(disk.writes.slice(-3)).toEqual([
      "delete unchecked",
      "delete keptAt",
      "save",
    ]);
  });

  it("stays when the answer can't be saved", async () => {
    put({ ...MARK, settings: {} });
    const app = await openWindow();
    await app.loadSettings();
    disk.isSaveFailing = true;
    await expect(app.keepSettings()).rejects.toMatch("not enough space");
    expect(onDisk()).toEqual({ ...MARK, settings: {} });
    expect(app.file()).toMatchObject({ isUnchecked: true, keptAt: KEPT });
    expect(app.isUncheckedSettings(await app.loadSettings())).toBe(true);
  });

  it("is looked at before the answer that ends it, however slowly", async () => {
    put({ ...MARK, settings: {} });
    const app = await openWindow();
    await app.loadSettings();
    disk.onGet = () => {
      disk.onGet = null;
      return new Promise((r) => setTimeout(r, 20));
    };
    await app.keepSettings();
    await new Promise((r) => setTimeout(r, 40));
    expect(app.file()).toMatchObject({ isUnchecked: false, keptAt: null });
  });

  it("goes in another window with its next read", async () => {
    put({ ...MARK, settings: {} });
    const a = await openWindow();
    const b = await openWindow();
    const seen = await b.loadSettings();
    await a.loadSettings();
    await a.keepSettings();
    expect(b.file().isUnchecked).toBe(true);
    await b.readAgentIsolation();
    expect(b.file()).toMatchObject({ isUnchecked: false, keptAt: null });
    expect(b.isUncheckedSettings(seen)).toBe(true);
    expect(b.isUncheckedSettings(await b.loadSettings())).toBe(false);
  });

  it("isn't there when another instance saved newer settings meanwhile", async () => {
    putSettings("{");
    step.onMoved = () => putSettings({ zoom: 1.5 });
    const app = await openWindow();
    const settings = await app.loadSettings();
    expect(settings.zoom).toBe(1.5);
    expect(app.isUncheckedSettings(settings)).toBe(false);
    expect(app.file()).toMatchObject({ isLost: false, isUnchecked: false });
    await vi.waitFor(() =>
      expect(h.notice).toHaveBeenCalledExactlyOnceWith({
        name: "settings.json",
        keptAt: KEPT,
        saved: false,
      }),
    );
  });

  it("is told by the notice for values that were in memory", async () => {
    putSettings({ zoom: 1.5 });
    const app = await openWindow();
    await app.loadSettings();
    putSettings("{");
    await app.addRecentRepo(REPO);
    expect(onDisk().settings.zoom).toBe(1.5);
    expect(app.file()).toMatchObject({ isLost: false, isUnchecked: false });
    await vi.waitFor(() =>
      expect(h.notice).toHaveBeenCalledExactlyOnceWith({
        name: "settings.json",
        keptAt: KEPT,
        saved: true,
      }),
    );
  });

  it.each(["lets go in time", "holds it over the open"])(
    "is still a loss when a scanner has the new file right after the step, and %s",
    async (how) => {
      putSettings("{");
      const app = await openWindow();
      step.onMoved = () => {
        disk.isLocked = true;
        const letGo = () => {
          disk.isLocked = false;
        };
        if (how === "lets go in time") setTimeout(letGo, 20);
      };
      const first = await app.loadSettings();
      expect(app.isStandIn(first)).toBe(how !== "lets go in time");
      disk.isLocked = false;
      expect(app.isUncheckedSettings(await app.loadSettings())).toBe(true);
      expect(app.file()).toMatchObject({ isLost: true, keptAt: KEPT });
      expect(step.calls).toHaveLength(1);
    },
  );
});

describe("a read of the settings", () => {
  /** Holds the plugin's saves until the answer is called. */
  function holdSaves() {
    let letGo = () => undefined as void;
    disk.saveWait = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    return letGo;
  }

  it("answers from memory, with no lock and no wait, while no mark is known", async () => {
    putSettings({ zoom: 1.5 });
    const app = await openWindow();
    await app.loadSettings();
    putSettings({ zoom: 2 });
    expect((await app.loadSettings()).zoom).toBe(1.5);
    expect(disk).toMatchObject({ reads: 1, locks: 0 });
    const letGo = holdSaves();
    const saved = app.saveSettingsPatch({ zoom: 1.25 });
    await vi.waitFor(() => expect(disk.writes.at(-1)).toBe("save"));
    expect((await app.loadSettings()).zoom).toBe(1.25);
    expect(disk).toMatchObject({ reads: 2, locks: 1 });
    letGo();
    await saved;
  });

  it("finds a file that was put back while the mark is known", async () => {
    put({ ...MARK, settings: {} });
    const app = await openWindow();
    await app.loadSettings();
    putSettings({ zoom: 1.5 });
    expect(disk.locks).toBe(0);
    const settings = await app.loadSettings();
    expect(disk.locks).toBe(1);
    expect(settings.zoom).toBe(1.5);
    expect(app.isUncheckedSettings(settings)).toBe(false);
    expect(app.file()).toMatchObject({ isUnchecked: false, keptAt: null });
    // From here on it is a read like any other.
    const { reads, locks } = disk;
    await app.loadSettings();
    expect(disk).toMatchObject({ reads, locks });
  });

  /** A window whose memory holds the mark that a failed save's rollback took in, and whose
   *  page doesn't know of it. */
  async function markedByRollback() {
    putSettings({ zoom: 1.5 });
    const app = await openWindow();
    await app.loadSettings();
    const letGo = holdSaves();
    const saved = app.saveSettingsPatch({ zoom: 1.25 });
    await vi.waitFor(() => expect(disk.writes.at(-1)).toBe("save"));
    put({ ...MARK, settings: {} });
    disk.isSaveFailing = true;
    letGo();
    await expect(saved).rejects.toMatch("not enough space");
    expect(disk.memory).toMatchObject(MARK);
    expect(app.file().isUnchecked).toBe(false);
    return app;
  }

  it("takes note of a mark that a failed save's rollback took in", async () => {
    const app = await markedByRollback();
    const { locks } = disk;
    expect(app.isUncheckedSettings(await app.loadSettings())).toBe(true);
    expect(app.file()).toMatchObject({ isLost: true, ...MARK_SEEN });
    expect(disk.locks).toBe(locks + 1);
  });

  it("finds a file that was put back after such a rollback", async () => {
    const app = await markedByRollback();
    putSettings({ zoom: 1.5 });
    const settings = await app.loadSettings();
    expect(settings.zoom).toBe(1.5);
    expect(app.isUncheckedSettings(settings)).toBe(false);
    expect(app.file()).toMatchObject({ isLost: false, isUnchecked: false });
  });

  it.each([
    ["works", false],
    ["fails", true],
  ])("waits for an answer that %s", async (_, isFailing) => {
    put({ ...MARK, settings: {} });
    const app = await openWindow();
    await app.loadSettings();
    const letGo = holdSaves();
    const kept = app.keepSettings().catch(() => undefined);
    await vi.waitFor(() => expect(disk.writes.at(-1)).toBe("save"));
    let isBack = false;
    const read = app.loadSettings().finally(() => {
      isBack = true;
    });
    // Long enough for one that doesn't wait.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isBack).toBe(false);
    disk.isSaveFailing = isFailing;
    letGo();
    await kept;
    expect(app.isUncheckedSettings(await read)).toBe(isFailing);
    expect(app.file().isUnchecked).toBe(isFailing);
  });

  it.each([
    ["works", false],
    ["fails", true],
  ])(
    "that began before the loss waits for an answer that %s",
    async (_, isFailing) => {
      putSettings({ zoom: 1.5 });
      const app = await openWindow();
      await app.loadSettings();
      // The read's first look at the mark finds none, and goes on only once the answer is
      // being saved.
      let goOn = () => undefined as void;
      const isAnswered = new Promise<void>((resolve) => {
        goOn = resolve;
      });
      const looked = vi.fn(() => {
        disk.onGet = null;
        return isAnswered;
      });
      disk.onGet = looked;
      let isBack = false;
      const read = app.loadSettings().finally(() => {
        isBack = true;
      });
      await vi.waitFor(() =>
        expect(looked).toHaveBeenCalledExactlyOnceWith("unchecked"),
      );
      put({ ...MARK, settings: {} });
      await app.readAgentIsolation();
      expect(app.file().isUnchecked).toBe(true);
      const letGo = holdSaves();
      const kept = app.keepSettings().catch(() => undefined);
      await vi.waitFor(() => expect(disk.writes.at(-1)).toBe("save"));
      goOn();
      // Long enough for one that doesn't wait.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(isBack).toBe(false);
      disk.isSaveFailing = isFailing;
      letGo();
      await kept;
      const settings = await read;
      expect(settings.zoom).toBe(1);
      expect(app.isUncheckedSettings(settings)).toBe(isFailing);
      expect(app.file().isUnchecked).toBe(isFailing);
    },
  );

  it.each([
    ["is held", () => Object.assign(disk, { isLocked: true })],
    [
      "is damaged and can't be set aside",
      () => {
        disk.text = "{";
        step.isFailing = true;
      },
    ],
  ])("stays in doubt while the file %s", async (_, block) => {
    vi.spyOn(console, "warn").mockReturnValue();
    put({ ...MARK, settings: { zoom: 1.5 } });
    const app = await openWindow();
    await app.loadSettings();
    // As an answer leaves it whose rollback couldn't restore the memory.
    delete disk.memory.unchecked;
    block();
    for (const _ of ["first", "second"]) {
      const settings = await app.loadSettings();
      expect(settings.zoom).toBe(1.5);
      expect(app.isUncheckedSettings(settings)).toBe(true);
      expect(app.isStandIn(settings)).toBe(false);
      expect(app.file()).toMatchObject(MARK_SEEN);
    }
    step.isFailing = false;
    putSettings({ zoom: 2 });
    const settings = await app.loadSettings();
    expect(settings.zoom).toBe(2);
    expect(app.isUncheckedSettings(settings)).toBe(false);
  });

  it("gets through beside every writer while the mark is known", async () => {
    put({ ...MARK, settings: {} });
    const app = await openWindow();
    await app.loadSettings();
    const { path } = REPO;
    const owners = [
      { path, owner: "me", host: null, provider: "github", repoName: "shop" },
    ];
    const writers = [
      () => app.addRecentRepo(REPO),
      () => app.persistRepoOwners(owners),
      () => app.persistRepoVisibility([{ path, visibility: "private" }]),
      () => app.setRepoAlias(path, "Shop"),
      () => app.relocateRecentRepo(path, "D:/shop"),
      () => app.setBitbucketTokenExpiresAt("2027-01-01"),
      () => app.saveSettingsPatch({ zoom: 1.5 }),
      () => app.saveSettingsMerged({ ...DEFAULT_SETTINGS, autoFetch: false }),
      () => app.readAgentIsolation(),
    ];
    for (const write of writers) {
      const [, settings] = await Promise.all([write(), app.loadSettings()]);
      expect(app.isUncheckedSettings(settings)).toBe(true);
    }
    expect(onDisk()).toMatchObject({
      ...MARK,
      settings: {
        recentRepos: [
          {
            path: "D:/shop",
            alias: "Shop",
            owner: "me",
            visibility: "private",
          },
        ],
        bitbucketTokenExpiresAt: "2027-01-01",
        zoom: 1.5,
        autoFetch: false,
      },
    });
    await app.removeRecentRepo("D:/shop");
    expect(onDisk().settings.recentRepos).toEqual([]);
    await app.keepSettings();
    expect(app.isUncheckedSettings(await app.loadSettings())).toBe(false);
  });
});

describe("a loss that this run didn't find itself", () => {
  const container = { agentIsolation: "container" };

  it.each([
    ["had values of its own", container],
    ["began without a file", null],
  ])("is noted when this window %s", async (_, settings) => {
    putSettings(settings);
    const app = await openWindow();
    await app.loadSettings();
    put(MARK);
    expect(await app.readAgentIsolation()).toBeNull();
    expect(app.file()).toMatchObject({ isLost: true, ...MARK_SEEN });
    // Once: the answer counts while the file is still marked.
    app.setLost(false);
    expect(await app.readAgentIsolation()).toBe("worktree");
  });

  it("is asked about by a start over the marked file, until it is answered", async () => {
    put(MARK);
    const app = await openWindow();
    expect(await app.readAgentIsolation()).toBeNull();
    expect(await app.readAgentIsolation()).toBeNull();
    app.setLost(false);
    expect(await app.readAgentIsolation()).toBe("worktree");
    expect(app.file()).toMatchObject({ isLost: false, ...MARK_SEEN });
  });

  it("is read from a kept file with no settings beside it", async () => {
    step.kept = {
      [KEPT]: "{",
      [`${KEPT}-2`]: "[",
      [`${KEPT}-3`]: "",
      // Not one of the step's names.
      [`${KEPT}.txt`]: "{",
    };
    const app = await openWindow();
    const settings = await app.loadSettings();
    expect(app.isUncheckedSettings(settings)).toBe(true);
    const keptAt = `${KEPT}-2`;
    expect(app.file()).toMatchObject({ isLost: true, keptAt });
    expect(onDisk()).toEqual({ unchecked: true, keptAt });
  });

  it("is no first run after neither the save nor the way back worked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    putSettings("{");
    disk.isSaveFailing = true;
    step.isMoveBackFailing = true;
    const app = await openWindow();
    expect(app.isStandIn(await app.loadSettings())).toBe(true);
    expect(disk.text).toBeNull();
    expect(step.kept).toEqual({ [KEPT]: "{" });
    expect(app.file().isLost).toBe(false);
    disk.isSaveFailing = false;
    expect(app.isUncheckedSettings(await app.loadSettings())).toBe(true);
    expect(app.file()).toMatchObject({ isLost: true, ...MARK_SEEN });
    expect(onDisk()).toEqual(MARK);
  });

  it("is none when another instance finishes the file between our look and the step's", async () => {
    const theirs = { aiIgnorePatterns: "secrets/**", zoom: 1.5 };
    step.onStart = () => {
      step.onStart = null;
      putSettings(theirs);
    };
    const app = await openWindow();
    expect(await app.loadSettings()).toMatchObject(theirs);
    expect(app.file()).toMatchObject({ isLost: false, isUnchecked: false });
  });

  it("keeps what another instance finished between a save's look and the step's", async () => {
    const app = await openWindow();
    await app.loadSettings();
    step.onStart = () => {
      step.onStart = null;
      putSettings({ aiIgnorePatterns: "secrets/**", zoom: 1.5 });
    };
    await app.saveSettingsPatch({ zoom: 2 });
    expect(onDisk().settings).toMatchObject({
      aiIgnorePatterns: "secrets/**",
      zoom: 2,
    });
  });

  it("isn't ruled out while nobody can look for a kept file", async () => {
    step.isFailing = true;
    const app = await openWindow();
    expect(app.isStandIn(await app.loadSettings())).toBe(true);
    expect(await app.readAgentIsolation()).toBeNull();
    expect(app.file()).toMatchObject({ isLost: false, isUnreadable: true });
  });
});

describe("the stamp of a settings object", () => {
  type App = Awaited<ReturnType<typeof openWindow>>;
  const owner = {
    path: REPO.path,
    owner: "me",
    host: "github.com",
    provider: "github",
    repoName: "shop",
  };
  const WRITERS: [string, (app: App) => Promise<AppSettings | null>][] = [
    ["addRecentRepo", (app) => app.addRecentRepo(REPO)],
    ["persistRepoOwners", (app) => app.persistRepoOwners([owner])],
    ["setRepoAlias", (app) => app.setRepoAlias(REPO.path, "Shop")],
    ["removeRecentRepo", (app) => app.removeRecentRepo(REPO.path)],
    [
      "relocateRecentRepo",
      (app) => app.relocateRecentRepo(REPO.path, "D:/shop"),
    ],
    ["saveSettingsPatch", (app) => app.saveSettingsPatch({ zoom: 1.5 })],
    [
      "saveSettingsMerged",
      (app) => app.saveSettingsMerged({ ...DEFAULT_SETTINGS }),
    ],
  ];
  it.each(WRITERS)("%s gives back the file's", async (_, write) => {
    const settings = { recentRepos: [{ ...REPO, lastOpenedAt: "" }] };
    put({ ...MARK, settings });
    const app = await openWindow();
    const marked = (await write(app)) as AppSettings;
    expect(app.isUncheckedSettings(marked)).toBe(true);
    expect(marksOf(marked)).toEqual([marked]);
    expect(marksOf(marked)[0]).toBe(marked);
    expect(Object.keys(onDisk()).sort()).toEqual([
      "keptAt",
      "settings",
      "unchecked",
    ]);
    await app.keepSettings();
    putSettings(settings);
    expect(app.isUncheckedSettings(await write(app))).toBe(false);
  });

  it.each(["comes", "goes"])(
    "is there when the mark %s while the settings are read",
    async (how) => {
      const isLate = how === "comes";
      put(isLate ? { settings: {} } : { ...MARK, settings: {} });
      const app = await openWindow();
      await app.loadSettings();
      disk.onGet = (key) => {
        if (key === "settings") disk.memory.unchecked = isLate;
      };
      const settings = await app.loadSettings();
      expect(app.isUncheckedSettings(settings)).toBe(true);
    },
  );

  it("isn't taken from what a save was given", async () => {
    put({ ...MARK, settings: {} });
    const app = await openWindow();
    const stamped = await app.loadSettings();
    await app.keepSettings();
    const saved = await app.saveSettingsMerged(stamped);
    expect(app.isUncheckedSettings(saved)).toBe(false);
  });

  it("points at the settings it was put on, however often they are copied", async () => {
    const { stampUnchecked, carryStandIn } = await openWindow();
    const o = { a: 1 } as { a: number; b?: number };
    const s = stampUnchecked(o, true);
    expect(s).toBe(o);
    const spread = { ...s, b: 2 };
    const copy = carryStandIn(spread, { a: spread.a });
    for (const one of [o, spread, copy, { ...copy }]) {
      expect(marksOf(one)).toHaveLength(1);
      expect(marksOf(one)[0]).toBe(o);
    }
    expect(marksOf(stampUnchecked(spread, false))).toEqual([]);
  });

  it("goes into a draft of the settings screen", async () => {
    const app = await openWindow();
    const { toDraft } = await import("@/features/settings/settings-form");
    const plain = { ...DEFAULT_SETTINGS };
    expect(marksOf(toDraft(plain))).toEqual([]);
    const standIn = toDraft(app.standIn());
    expect(app.isStandIn(standIn)).toBe(true);
    expect(app.isUncheckedSettings(standIn)).toBe(false);
    const stamped = app.stampUnchecked(plain, true);
    expect(marksOf(toDraft(stamped))[0]).toBe(stamped);
  });
});

describe("what a stamped draft changes on settings that came meanwhile", () => {
  const X = server("x");
  const Y = server("y");
  const Z = server("z");
  /** The defaults of a marked file, with some values since. */
  const base = {
    ...DEFAULT_SETTINGS,
    createPrsAsDraft: true,
    aiIgnorePatterns: "old/**",
    mcpServers: [X],
    syntaxMap: { foo: "rust", bar: "go" },
    hotkeys: { "go-back": "alt+q", push: null },
  } as unknown as AppSettings;
  const stored = {
    ...DEFAULT_SETTINGS,
    createPrsAsDraft: true,
    aiIgnorePatterns: "secrets/**",
    mcpServers: [X, Y],
    syntaxMap: { foo: "rust", bar: "go", own: "c" },
    hotkeys: { "go-back": "alt+q", push: null, pull: "alt+p" },
  } as unknown as AppSettings;

  it.each<[string, Partial<AppSettings>, Partial<AppSettings>]>([
    ["nothing", {}, {}],
    [
      "a field back to its default",
      { createPrsAsDraft: false },
      { createPrsAsDraft: false },
    ],
    ["a list with one more", { mcpServers: [X, Z] }, { mcpServers: [X, Y, Z] }],
    ["a list with one less", { mcpServers: [] }, { mcpServers: [Y] }],
    [
      "maps with one less",
      {
        syntaxMap: { bar: "go" },
        hotkeys: { "go-back": "alt+q" } as AppSettings["hotkeys"],
      },
      {
        syntaxMap: { bar: "go", own: "c" },
        hotkeys: {
          "go-back": "alt+q",
          pull: "alt+p",
        } as unknown as AppSettings["hotkeys"],
      },
    ],
  ])("%s", async (_, change, expected) => {
    const app = await openWindow();
    const stamped = app.stampUnchecked({ ...base }, true);
    const result = app.overStored({ ...stamped, ...change }, stored);
    expect(result).toEqual({ ...stored, ...expected });
    expect(marksOf(result)).toEqual([]);
  });

  it("a shortcut that was cleared, which is stored as null", async () => {
    const app = await openWindow();
    const cleared = { fetch: null } as AppSettings["hotkeys"];
    const over = (on: AppSettings) =>
      app.overStored({ ...on, hotkeys: { ...on.hotkeys, ...cleared } }, stored)
        .hotkeys;
    const expected = { ...stored.hotkeys, ...cleared };
    expect(over(app.stampUnchecked({ ...base }, true))).toEqual(expected);
    expect(over(app.standIn())).toEqual(expected);
  });

  it("the security audits' own model with its provider, or nothing of it", async () => {
    const app = await openWindow();
    const { ai } = DEFAULT_SETTINGS;
    const theirs = { ...ai, provider: "ollama", model: "llama" };
    const now = { ...stored, securityReviewAi: theirs } as AppSettings;
    const mine = { ...ai, model: "claude-opus" };
    const draft = app.stampUnchecked({ ...base, securityReviewAi: ai }, true);
    expect(
      app.overStored({ ...draft, securityReviewAi: mine }, now)
        .securityReviewAi,
    ).toEqual(mine);
    // Switched off as it was before, which the form writes as undefined.
    const off = app.stampUnchecked({ ...base }, true);
    expect(
      app.overStored({ ...off, securityReviewAi: undefined }, now)
        .securityReviewAi,
    ).toEqual(theirs);
  });

  const edited = (id: string, command: string) => ({
    ...server(id),
    command,
  });
  type Servers = AppSettings["mcpServers"];
  it.each<[string, Servers, Servers, Servers]>([
    [
      "edited in both windows",
      [edited("x", "mine"), Y],
      [edited("x", "theirs"), Y],
      [edited("x", "mine"), Y],
    ],
    [
      "edited in the other one only",
      [X, Y, Z],
      [edited("x", "theirs"), Y],
      [edited("x", "theirs"), Y, Z],
    ],
    ["removed here and edited there", [Y], [edited("x", "theirs"), Y], [Y]],
    [
      "edited here and removed there",
      [edited("x", "mine"), Y],
      [Y],
      [Y, edited("x", "mine")],
    ],
    ["removed there only", [X, Y, Z], [Y], [Y, Z]],
    [
      "added in both",
      [X, Y, edited("z", "mine")],
      [X, Y, edited("z", "theirs")],
      [X, Y, edited("z", "mine")],
    ],
  ])("a server %s is there once at most", async (_, here, there, merged) => {
    const app = await openWindow();
    const stamped = app.stampUnchecked({ ...base, mcpServers: [X, Y] }, true);
    const { mcpServers } = app.overStored(
      { ...stamped, mcpServers: here },
      { ...stored, mcpServers: there },
    );
    expect(mcpServers).toEqual(merged);
  });

  it("counts a default for no change over a stand-in, as before", async () => {
    const app = await openWindow();
    const draft = { ...app.standIn(), createPrsAsDraft: false };
    expect(app.overStored(draft, stored).createPrsAsDraft).toBe(true);
  });

  it("is all that a save puts over real settings", async () => {
    put({ ...MARK, settings: base });
    const b = await openWindow();
    const draft = await b.loadSettings();
    const a = await openWindow();
    await a.saveSettingsPatch({ aiIgnorePatterns: "secrets/**" });
    await a.keepSettings();
    const saved = await b.saveSettingsMerged({
      ...draft,
      createPrsAsDraft: false,
      autoFetch: false,
    });
    expect(b.isUncheckedSettings(saved)).toBe(false);
    expect(onDisk()).toEqual({
      settings: {
        ...base,
        aiIgnorePatterns: "secrets/**",
        createPrsAsDraft: false,
        autoFetch: false,
      },
    });
  });

  it("is saved with the rest while the file is still marked", async () => {
    put({ ...MARK, settings: base });
    const app = await openWindow();
    const draft = await app.loadSettings();
    const a = await openWindow();
    await a.saveSettingsPatch({ aiIgnorePatterns: "secrets/**" });
    const saved = await app.saveSettingsMerged({
      ...draft,
      createPrsAsDraft: false,
    });
    expect(app.isUncheckedSettings(saved)).toBe(true);
    expect(onDisk()).toEqual({
      ...MARK,
      settings: { ...base, createPrsAsDraft: false },
    });
  });
});

describe("the cached settings", () => {
  async function cache() {
    const app = await openWindow();
    const { settingsOptions } = await import("@/lib/settings/queries");
    const client = new QueryClient();
    const read = () => client.fetchQuery({ ...settingsOptions, staleTime: 0 });
    const cached = () =>
      client.getQueryData<AppSettings>(["settings"]) as AppSettings;
    return { ...app, client, read, cached };
  }

  it("change their stamp with the file, for equal values too", async () => {
    put({ ...MARK, settings: {} });
    const { isUncheckedSettings, read, cached, keepSettings, client } =
      await cache();
    await read();
    const first = cached();
    expect(isUncheckedSettings(first)).toBe(true);
    await read();
    expect(cached()).toBe(first);
    client.setQueryData(["settings"], { ...first, zoom: 1.5 });
    expect(isUncheckedSettings(cached())).toBe(true);
    await keepSettings();
    await read();
    const second = cached();
    expect(isUncheckedSettings(second)).toBe(false);
    await read();
    expect(cached()).toBe(second);
    put({ ...onDisk(), ...MARK });
    disk.memory = onDisk();
    await read();
    expect(isUncheckedSettings(cached())).toBe(true);
    expect({ ...cached() }).toMatchObject({ zoom: second.zoom });
  });

  it("tell a stamp from a stand-in's mark", async () => {
    put({ ...MARK, settings: {} });
    disk.isLocked = true;
    const { isStandIn, isUncheckedSettings, read, cached } = await cache();
    await read();
    expect([isStandIn(cached()), isUncheckedSettings(cached())]).toEqual([
      true,
      false,
    ]);
    disk.isLocked = false;
    await read();
    expect([isStandIn(cached()), isUncheckedSettings(cached())]).toEqual([
      false,
      true,
    ]);
  });
});
