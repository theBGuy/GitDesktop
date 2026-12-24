// What a start learns of settings.json before it takes the place for its agents from there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { disk, putSettings, quit } from "./fixtures/settings-disk";

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);

/** The app right after its start: nothing opened the file yet. */
async function launch() {
  vi.resetModules();
  const api = await import("@/lib/settings/api");
  const { setLost, useSettingsFile } = await import(
    "@/lib/settings/file-state"
  );
  return { ...api, setLost, file: useSettingsFile.getState };
}
const container = { ...DEFAULT_SETTINGS, agentIsolation: "container" };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  putSettings(null);
  Object.assign(disk, { wait: null, isOpen: false, reads: 0 });
});

afterEach(() => {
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
    const { loadSettings, readAgentIsolation, file } = await launch();
    expect((await loadSettings()).agentIsolation).toBe("worktree");
    expect(await readAgentIsolation()).toBeNull();
    expect(file()).toMatchObject({ isLost: true, isUnreadable: false });
  });

  it("is replaced as the app closes, so that the next run can save", async () => {
    putSettings("{");
    const { loadSettings } = await launch();
    await loadSettings();
    quit();
    const next = await launch();
    expect(await next.readAgentIsolation()).toBeNull();
    await next.addRecentRepo({ path: "C:/repos/shop", name: "shop" });
    expect(disk.text).toContain("shop");
  });

  it("asks once: an answer counts while the file is still like that", async () => {
    putSettings("{");
    const { readAgentIsolation, setLost } = await launch();
    await readAgentIsolation();
    setLost(false);
    expect(await readAgentIsolation()).toBe("worktree");
  });

  it("is read again when somebody repaired it", async () => {
    putSettings("{");
    const { loadSettings } = await launch();
    const { isStandIn } = await import("@/lib/settings/stand-in");
    expect(isStandIn(await loadSettings())).toBe(true);
    putSettings(container);
    const settings = await loadSettings();
    expect(isStandIn(settings)).toBe(false);
    expect(settings.agentIsolation).toBe("container");
  });

  it("loses nothing while this run has its values", async () => {
    putSettings(container);
    const { loadSettings, readAgentIsolation, file } = await launch();
    await loadSettings();
    putSettings("{");
    expect(await readAgentIsolation()).toBe("container");
    expect(file().isLost).toBe(false);
  });
});

describe("the first look at the file", () => {
  it.each(["half-written", "held"])(
    "tries again when it is %s",
    async (how) => {
      putSettings(how === "held" ? DEFAULT_SETTINGS : "{");
      disk.isLocked = how === "held";
      const { loadSettings, readAgentIsolation, file } = await launch();
      const settings = loadSettings();
      await vi.waitFor(() => expect(disk.reads).toBe(2), { interval: 5 });
      putSettings({ ...container, agentIsolation: "worktree", zoom: 1.5 });
      expect((await settings).zoom).toBe(1.5);
      expect(await readAgentIsolation()).toBe("worktree");
      expect(file()).toMatchObject({ isLost: false, isUnreadable: false });
    },
  );

  it.each([
    ["a normal start", DEFAULT_SETTINGS],
    ["a first run", null],
  ])("reads it once beside the plugin's own at %s", async (_, content) => {
    putSettings(content);
    const { loadSettings } = await launch();
    await loadSettings();
    await loadSettings();
    expect(disk.reads).toBe(2);
  });
});

describe("a file that a crash left empty", () => {
  it("stays lost, whatever was written over it since", async () => {
    putSettings("");
    const { addRecentRepo, readAgentIsolation, file } = await launch();
    await addRecentRepo({ path: "C:/repos/shop", name: "shop" });
    expect(disk.text).toContain("shop");
    expect(await readAgentIsolation()).toBeNull();
    expect(file()).toMatchObject({ isLost: true, isUnreadable: false });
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
    expect(cold.file().isLost).toBe(false);
    cold.setLost(true);
    Object.assign(window, { __GD_INSTANCE_ID__: "b" });
    expect((await launch()).file().isLost).toBe(false);
    cold.setLost(false);
    expect({ ...localStorage }).toEqual(real);
  });

  it("isn't one that another window is just saving", async () => {
    putSettings("");
    const { readAgentIsolation, file } = await launch();
    const place = readAgentIsolation();
    await vi.waitFor(() => expect(disk.reads).toBe(2), { interval: 5 });
    putSettings(DEFAULT_SETTINGS);
    expect(await place).toBe("worktree");
    expect(file().isLost).toBe(false);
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
    expect(file().isLost).toBe(false);
  });
});
