// What a start learns of settings.json before it takes the place for its agents from there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  disk,
  putSettings,
  quit,
  resetDisk,
  step,
} from "./fixtures/settings-disk";

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);

/** The app right after its start: nothing opened the file yet. */
async function launch() {
  vi.resetModules();
  const api = await import("@/lib/settings/api");
  const { setLost, useSettingsFile } = await import(
    "@/lib/settings/file-state"
  );
  const marks = await import("@/lib/settings/stand-in");
  return { ...api, ...marks, setLost, file: useSettingsFile.getState };
}
const container = { ...DEFAULT_SETTINGS, agentIsolation: "container" };
const KEPT = "C:\\data\\settings.json.damaged";
const onDisk = () => JSON.parse(disk.text ?? "null");

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetDisk();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(window, "__GD_INSTANCE_ID__");
});

describe("where new sessions run", () => {
  it.each([
    ["no file: a first run", null, "worktree"],
    ["what the file says", container, "container"],
    ["a file of before there was a choice", { editorPath: "" }, "worktree"],
  ] as const)("%s", async (_, content, place) => {
    putSettings(content);
    const { readAgentIsolation, file } = await launch();
    expect(await readAgentIsolation()).toBe(place);
    expect(file()).toMatchObject({ isLost: false, isUnreadable: false });
  });

  it("nobody can say while the file is held", async () => {
    putSettings(container);
    disk.isLocked = true;
    const { loadSettings, readAgentIsolation, file } = await launch();
    // The rest of the app goes on as before.
    expect((await loadSettings()).agentIsolation).toBe("worktree");
    expect(await readAgentIsolation()).toBeNull();
    expect(file()).toMatchObject({ isLost: false, isUnreadable: true });
  });

  it("the settings are still there when the app closed without reading them", async () => {
    putSettings(container);
    disk.isLocked = true;
    const { loadSettings } = await launch();
    await loadSettings();
    disk.isLocked = false;
    quit();
    const next = await launch();
    expect(await next.readAgentIsolation()).toBe("container");
  });

  it("the app reads a file again that was only locked at its start", async () => {
    putSettings(container);
    disk.isLocked = true;
    const { loadSettings } = await launch();
    expect((await loadSettings()).agentIsolation).toBe("worktree");
    disk.isLocked = false;
    expect((await loadSettings()).agentIsolation).toBe("container");
  });

  it("is read again once the file isn't locked any more", async () => {
    putSettings(container);
    disk.isLocked = true;
    const { readAgentIsolation, file } = await launch();
    expect(await readAgentIsolation()).toBeNull();
    disk.isLocked = false;
    expect(await readAgentIsolation()).toBe("container");
    expect(file().isUnreadable).toBe(false);
  });

  it("any write that got through ends an unreadable file, too", async () => {
    putSettings(container);
    disk.isLocked = true;
    const { readAgentIsolation, addRecentRepo, file } = await launch();
    await readAgentIsolation();
    disk.isLocked = false;
    await addRecentRepo({ path: "C:/repos/shop", name: "shop" });
    expect(file().isUnreadable).toBe(false);
  });

  it("waits for a write that is on its way, and loses none of it", async () => {
    putSettings(DEFAULT_SETTINGS);
    const { readAgentIsolation, saveSettingsMerged } = await launch();
    const saved = saveSettingsMerged(container as never);
    expect(await readAgentIsolation()).toBe("container");
    await saved;
    expect(JSON.parse(disk.text ?? "").settings.agentIsolation).toBe(
      "container",
    );
  });
});

describe("a damaged file", () => {
  it("is lost, and never one to try again", async () => {
    putSettings("{");
    const app = await launch();
    const settings = await app.loadSettings();
    expect(settings.agentIsolation).toBe("worktree");
    expect(app.isStandIn(settings)).toBe(false);
    expect(app.isUncheckedSettings(settings)).toBe(true);
    expect(await app.readAgentIsolation()).toBeNull();
    expect(app.file()).toMatchObject({
      isLost: true,
      isUnreadable: false,
      isUnchecked: true,
      keptAt: KEPT,
    });
    expect(onDisk()).toEqual({ unchecked: true, keptAt: KEPT });
  });

  it("is moved aside at once, so that this run can save", async () => {
    putSettings("{");
    const { addRecentRepo } = await launch();
    await addRecentRepo({ path: "C:/repos/shop", name: "shop" });
    expect(onDisk()).toMatchObject({
      settings: { recentRepos: [{ name: "shop" }] },
      unchecked: true,
      keptAt: KEPT,
    });
    expect(disk.writes).toEqual(["set settings", "save"]);
    expect(step.kept).toEqual({ [KEPT]: "{" });
    quit();
    const next = await launch();
    expect(await next.readAgentIsolation()).toBeNull();
  });

  it.each([false, true])(
    "is lost when another window's newer file is gone again: held after that: %s",
    async (isHeld) => {
      putSettings("{");
      step.onMoved = () => {
        putSettings(container);
        queueMicrotask(() => {
          disk.text = null;
          disk.isLocked = isHeld;
        });
      };
      const app = await launch();
      const settings = await app.loadSettings();
      expect(app.isStandIn(settings)).toBe(isHeld);
      expect(app.isUncheckedSettings(settings)).toBe(!isHeld);
      disk.isLocked = false;
      expect(app.isUncheckedSettings(await app.loadSettings())).toBe(true);
      expect(await app.readAgentIsolation()).toBeNull();
      expect(app.file()).toMatchObject({ isLost: true, keptAt: KEPT });
      expect(onDisk()).toEqual({ unchecked: true, keptAt: KEPT });
    },
  );

  it.each([
    ["damaged", "{"],
    ["empty", ""],
  ])(
    "is lost when it was %s, then whole, and then moved by another window",
    async (_, text) => {
      putSettings(text);
      step.onStart = () => {
        step.onStart = null;
        putSettings(container);
        // The other window is between its own move and its save.
        queueMicrotask(() => {
          step.kept[KEPT] = disk.text ?? "";
          disk.text = null;
        });
      };
      const app = await launch();
      expect(app.isUncheckedSettings(await app.loadSettings())).toBe(true);
      expect(await app.readAgentIsolation()).toBeNull();
      expect(app.file()).toMatchObject({ isLost: true, keptAt: KEPT });
      expect(onDisk()).toEqual({ unchecked: true, keptAt: KEPT });
    },
  );

  it("asks once: an answer counts while the file is still like that", async () => {
    putSettings("{");
    const { readAgentIsolation, setLost } = await launch();
    await readAgentIsolation();
    setLost(false);
    expect(await readAgentIsolation()).toBe("worktree");
  });

  it("loses nothing while this run has its values", async () => {
    putSettings(container);
    const { loadSettings, readAgentIsolation, file } = await launch();
    await loadSettings();
    putSettings("{");
    expect(await readAgentIsolation()).toBe("container");
    expect(file()).toMatchObject({ isLost: false, isUnchecked: false });
    expect(onDisk()).toEqual({ settings: container });
    expect(step.kept).toEqual({ [KEPT]: "{" });
  });
});

describe("a loss that the page hasn't noted, or whose question was answered", () => {
  const LOST_FILE = '{"settings":{"agentIsolation":"container"';
  const mark = () => putSettings(JSON.stringify({ unchecked: true }));
  const asks = async (app: Awaited<ReturnType<typeof launch>>) => {
    expect(await app.readAgentIsolation()).toBeNull();
    expect(app.file()).toMatchObject({ isLost: true, isUnreadable: false });
  };

  it("is asked about after a quit when the read after the step failed", async () => {
    putSettings(LOST_FILE);
    step.onMoved = () => {
      disk.isLocked = true;
    };
    const app = await launch();
    expect(app.isStandIn(await app.loadSettings())).toBe(true);
    disk.isLocked = false;
    step.onMoved = null;
    expect(onDisk()).toEqual({ unchecked: true, keptAt: KEPT });
    quit();
    await asks(await launch());
  });

  it("is asked about when the page was loaded again before it noted the loss", async () => {
    putSettings(LOST_FILE);
    const app = await launch();
    // The first page never gets another answer.
    disk.onGet = () => new Promise(() => undefined);
    void app.loadSettings();
    await vi.waitFor(() => expect(onDisk()?.unchecked).toBe(true));
    expect(localStorage).toHaveLength(0);
    disk.onGet = null;
    await asks(await launch());
  });

  it("isn't asked about again over the marked file once it was answered", async () => {
    mark();
    const app = await launch();
    await asks(app);
    app.setLost(false);
    expect(await app.readAgentIsolation()).toBe("worktree");
    quit();
    const next = await launch();
    expect(await next.readAgentIsolation()).toBe("worktree");
    expect(next.file()).toMatchObject({ isLost: false, isUnchecked: true });
  });

  it.each(["the settings are kept", "another window kept them"])(
    "forgets the answer when %s, so the next loss is asked about",
    async (how) => {
      mark();
      const app = await launch();
      await asks(app);
      app.setLost(false);
      if (how === "the settings are kept") await app.keepSettings();
      else {
        putSettings(DEFAULT_SETTINGS);
        await app.readAgentIsolation();
      }
      expect(localStorage).toHaveLength(0);
      quit();
      mark();
      await asks(await launch());
    },
  );

  it("is asked about when it comes after an answer and this run finds it itself", async () => {
    mark();
    const app = await launch();
    await app.readAgentIsolation();
    app.setLost(false);
    quit();
    putSettings("[");
    await asks(await launch());
  });

  it("takes an answer given while the marked file can't be read", async () => {
    putSettings(LOST_FILE);
    await asks(await launch());
    quit();
    disk.isLocked = true;
    const app = await launch();
    expect(await app.readAgentIsolation()).toBeNull();
    expect(app.file()).toMatchObject({ isLost: true, isKnown: false });
    app.setLost(false);
    disk.isLocked = false;
    expect(await app.readAgentIsolation()).toBe("worktree");
    expect(app.file()).toMatchObject({ isLost: false, isUnchecked: true });
    quit();
    expect(await (await launch()).readAgentIsolation()).toBe("worktree");
  });

  it("is still asked about after a restart when only the settings were kept", async () => {
    putSettings(LOST_FILE);
    const app = await launch();
    await asks(app);
    await app.keepSettings();
    await asks(app);
    expect(app.file().isUnchecked).toBe(false);
    quit();
    await asks(await launch());
  });

  it("isn't asked about in a second window once it was answered in the first", async () => {
    putSettings(DEFAULT_SETTINGS);
    const [first, second] = [await launch(), await launch()];
    await second.loadSettings();
    mark();
    await asks(first);
    first.setLost(false);
    expect(await second.readAgentIsolation()).toBe("worktree");
    expect(second.file()).toMatchObject({ isLost: false, isUnchecked: true });
  });

  it("is asked about once in each run when the browser keeps no record", async () => {
    const refuse = () => {
      throw new Error("denied");
    };
    for (const name of ["getItem", "setItem", "removeItem"] as const)
      vi.spyOn(Storage.prototype, name).mockImplementation(refuse);
    mark();
    for (const _ of ["first", "second"]) {
      const app = await launch();
      await asks(app);
      app.setLost(false);
      expect(await app.readAgentIsolation()).toBe("worktree");
      quit();
    }
  });
});

describe.each([
  ["damaged", "{", "Failed to deserialize store."],
  ["empty", "", "Couldn't set aside settings.json"],
])("a file that is %s and can't be replaced", (_, text, cause) => {
  it("is only unreadable at the first look, until it can be read", async () => {
    putSettings(text);
    step.isFailing = true;
    const app = await launch();
    const settings = await app.loadSettings();
    expect(app.isStandIn(settings)).toBe(true);
    expect(app.isUncheckedSettings(settings)).toBe(false);
    // Both looks of the open asked for the step, and one more pair with the next call.
    expect(step.calls).toHaveLength(2);
    expect(await app.readAgentIsolation()).toBeNull();
    expect(step.calls).toHaveLength(4);
    expect(app.file()).toMatchObject({ isLost: false, isUnreadable: true });
    expect(disk.text).toBe(text);
    putSettings(container);
    const read = await app.loadSettings();
    expect(app.isStandIn(read)).toBe(false);
    expect(read.agentIsolation).toBe("container");
  });

  it("counts as lost once the step gets through", async () => {
    putSettings(text);
    step.isFailing = true;
    const app = await launch();
    await app.loadSettings();
    step.isFailing = false;
    expect(app.isUncheckedSettings(await app.loadSettings())).toBe(true);
    expect(app.file().isLost).toBe(true);
  });

  it("leaves this run its values, and no save gets through", async () => {
    putSettings(container);
    const app = await launch();
    await app.loadSettings();
    putSettings(text);
    step.isFailing = true;
    expect(await app.readAgentIsolation()).toBeNull();
    expect((await app.loadSettings()).agentIsolation).toBe("container");
    const write = app.addRecentRepo({ path: "C:/repos/shop", name: "shop" });
    const error = await write.catch((e: unknown) => e);
    expect(JSON.stringify(error)).toContain(cause);
    expect(step.calls).toHaveLength(2);
    expect(app.file()).toMatchObject({ isLost: false, isUnreadable: true });
    expect(disk.text).toBe(text);
  });
});

describe("the first look at the file", () => {
  it.each(["half-written", "held"])(
    "tries again when it is %s",
    async (how) => {
      const isHeld = how === "held";
      const fill = () =>
        putSettings({ ...container, agentIsolation: "worktree", zoom: 1.5 });
      putSettings(isHeld ? DEFAULT_SETTINGS : "{");
      disk.isLocked = isHeld;
      if (!isHeld) step.onStart = fill;
      const { loadSettings, readAgentIsolation, file } = await launch();
      const settings = loadSettings();
      if (isHeld) {
        await vi.waitFor(() => expect(disk.reads).toBe(2), { interval: 5 });
        fill();
      }
      expect((await settings).zoom).toBe(1.5);
      expect(await readAgentIsolation()).toBe("worktree");
      expect(file()).toMatchObject({ isLost: false, isUnreadable: false });
      expect(step.calls).toHaveLength(isHeld ? 0 : 1);
      expect(step.kept).toEqual({});
    },
  );

  it.each([
    ["a normal start", DEFAULT_SETTINGS, 1],
    ["a first run", null, 3],
  ])("reads it no more than needed at %s", async (_, content, reads) => {
    putSettings(content);
    const { loadSettings } = await launch();
    await loadSettings();
    await loadSettings();
    expect(disk.reads).toBe(reads);
  });

  it("is unreadable when another writer is still in the middle of it", async () => {
    putSettings("");
    const app = await launch();
    let looks = 0;
    // The step finds it whole, and the read after that finds the next save.
    step.onStart = () => {
      putSettings(DEFAULT_SETTINGS);
      queueMicrotask(() => putSettings(looks++ ? "{" : ""));
    };
    expect(app.isStandIn(await app.loadSettings())).toBe(true);
    expect(step.calls).toHaveLength(2);
    expect(app.file()).toMatchObject({ isLost: false, isKnown: false });
  });
});

describe("a file that a crash left empty", () => {
  it("stays lost, whatever was written over it since", async () => {
    putSettings("");
    const { addRecentRepo, readAgentIsolation, file } = await launch();
    await addRecentRepo({ path: "C:/repos/shop", name: "shop" });
    expect(onDisk()).toMatchObject({
      settings: { recentRepos: [{ name: "shop" }] },
      unchecked: true,
    });
    expect(await readAgentIsolation()).toBeNull();
    expect(file()).toMatchObject({
      isLost: true,
      isUnreadable: false,
      isUnchecked: true,
      keptAt: null,
    });
    expect(step.kept).toEqual({});
  });

  it("stays lost when the page is loaded again, and after a restart", async () => {
    putSettings("");
    const first = await launch();
    await first.addRecentRepo({ path: "C:/repos/shop", name: "shop" });
    const again = await launch();
    expect(await again.readAgentIsolation()).toBeNull();
    quit();
    sessionStorage.clear();
    const next = await launch();
    expect(next.file().isLost).toBe(true);
    expect(await next.readAgentIsolation()).toBeNull();
    // An answer ends it for later runs too.
    next.setLost(false);
    quit();
    const last = await launch();
    expect(await last.readAgentIsolation()).toBe("worktree");
  });

  it("is lost only for the instance whose file it is", async () => {
    putSettings("");
    await (await launch()).loadSettings();
    const real = { ...localStorage };
    expect(Object.keys(real)).toHaveLength(1);
    quit();

    putSettings(DEFAULT_SETTINGS);
    vi.stubEnv("VITE_COLD_START", "1");
    const cold = await launch();
    await cold.loadSettings();
    expect(cold.file().isLost).toBe(false);
    cold.setLost(true);
    Object.assign(window, { __GD_INSTANCE_ID__: "b" });
    expect((await launch()).file().isLost).toBe(false);
    cold.setLost(false);
    expect({ ...localStorage }).toEqual(real);
  });

  it("isn't one that another window is just saving", async () => {
    putSettings("");
    step.onStart = () => putSettings(DEFAULT_SETTINGS);
    const { readAgentIsolation, file } = await launch();
    expect(await readAgentIsolation()).toBe("worktree");
    expect(step.calls).toHaveLength(1);
    expect(file()).toMatchObject({ isLost: false, isUnchecked: false });
  });

  it("counts again once a place is saved in Settings", async () => {
    putSettings("");
    const api = await launch();
    const defaults = await api.loadSettings();
    await api.saveSettingsMerged({ ...defaults, createPrsAsDraft: true });
    expect(await api.readAgentIsolation()).toBeNull();
    await api.saveSettingsMerged({ ...defaults, agentIsolation: "container" });
    expect(api.file().isLost).toBe(false);
    await api.saveSettingsMerged({ ...defaults, agentIsolation: "worktree" });
    expect(await api.readAgentIsolation()).toBe("worktree");
  });

  it("counts again once another window saved a container", async () => {
    putSettings("");
    const { loadSettings, readAgentIsolation } = await launch();
    await loadSettings();
    putSettings(container);
    expect(await readAgentIsolation()).toBe("container");
  });

  it("loses nothing while this run has its values", async () => {
    putSettings(DEFAULT_SETTINGS);
    const { loadSettings, readAgentIsolation, file } = await launch();
    await loadSettings();
    putSettings("");
    expect(await readAgentIsolation()).toBe("worktree");
    expect(file()).toMatchObject({ isLost: false, isUnchecked: false });
    expect(onDisk()).toEqual({ settings: DEFAULT_SETTINGS });
    expect(step.kept).toEqual({});
  });
});
