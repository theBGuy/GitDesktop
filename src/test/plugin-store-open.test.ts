// How an app-data store opens and is read again when its file is locked, empty or damaged,
// and what the user hears of a damaged one.
import type { Store } from "@tauri-apps/plugin-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  disk,
  putFile,
  putSettings,
  quit,
  resetDisk,
  STEP_FAILED,
  step,
} from "./fixtures/settings-disk";

const h = vi.hoisted(() => ({
  warning: vi.fn(),
  reveal: vi.fn(async (_path: string) => undefined as void),
  toastError: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { warning: h.warning } }));
vi.mock("@/lib/git/api", () => ({ revealInExplorer: h.reveal }));
vi.mock("@/lib/toast", () => ({ toastError: h.toastError }));
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);

const DAMAGED = "Failed to deserialize store.";
const KEPT = "C:\\data\\a.json.damaged";

async function start() {
  vi.resetModules();
  // Renamed: scripts/app-store-lock.test.mjs takes any file that calls it by its own name
  // for a store module, which this isn't.
  const { memoizedStoreLoader: openerOf, ...app } = await import(
    "@/lib/plugin-store"
  );
  return { openerOf, ...app };
}
/** `a.json`, open and with this text in its file since. */
async function opened(before: string | null, now: string | null) {
  const app = await start();
  const file = putFile("a.json", before);
  const store = await app.openerOf("a.json")();
  file.text = now;
  file.reads = 0;
  return { ...app, file, store };
}
const texts = () =>
  h.warning.mock.calls.map(([, { description }]) => description);
const noticed = (count: number) =>
  vi.waitFor(() => expect(h.warning).toHaveBeenCalledTimes(count));
/** Long enough for a notice that must not come. */
const quiet = async () => {
  await vi.dynamicImportSettled();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.warning).not.toHaveBeenCalled();
};

beforeEach(() => {
  resetDisk();
  vi.clearAllMocks();
});
afterEach(async () => {
  // A notice on its way belongs to the test that is ending.
  await vi.dynamicImportSettled();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(window, "__GD_INSTANCE_ID__");
});

describe("the open", () => {
  it.each([
    ["values", '{"x":1}', { found: "read" }, 1],
    ["none in its file", "{}", { found: "read" }, 2],
    ["no file", null, { found: "missing" }, 2],
    ["an empty file", "", { found: "empty" }, 3],
  ])("of a store with %s", async (_, text, read, reads) => {
    const { openerOf } = await start();
    const file = putFile("a.json", text);
    const hook = vi.fn();
    const getStore = openerOf("a.json", hook);
    const store = await getStore();
    expect(await getStore()).toBe(store);
    expect(hook).toHaveBeenCalledExactlyOnceWith(store, read);
    expect(file.reads).toBe(reads);
    expect(step.calls).toEqual([]);
  });

  it("reads the file when it can't be told what is in memory", async () => {
    const { openerOf } = await start();
    const file = putFile("a.json", '{"x":1}');
    file.isLengthFailing = true;
    await openerOf("a.json")();
    expect(file.reads).toBe(2);
  });

  it("goes on without the values of a store whose every write re-reads", async () => {
    const { openerOf } = await start();
    const file = putFile("a.json", '{"x":1}');
    file.isLocked = true;
    const store = await openerOf("a.json")();
    expect(await store.length()).toBe(0);
    expect(file.reads).toBe(3);
    expect(file.isOpen).toBe(true);
  });

  it.each(["analytics.json", "notifications.json"])(
    "of %s fails while its file is held, and works later",
    async (name) => {
      const { openerOf } = await start();
      const file = putFile(name, '{"x":1}');
      file.isLocked = true;
      const getStore = openerOf(name);
      await expect(getStore()).rejects.toMatch("os error 32");
      expect(file.reads).toBe(3);
      expect(file.isOpen).toBe(false);
      file.isLocked = false;
      expect(await (await getStore()).get("x")).toBe(1);
    },
  );

  it("fails with its hook, and closes the store", async () => {
    const { openerOf } = await start();
    const file = putFile("a.json", '{"x":1}');
    const no = new Error("no");
    const hook = vi.fn().mockRejectedValueOnce(no);
    const getStore = openerOf("a.json", hook);
    await expect(getStore()).rejects.toBe(no);
    expect(file.isOpen).toBe(false);
    await getStore();
    expect(file.isOpen).toBe(true);
  });

  it("names only a test instance's own files to the step", async () => {
    vi.stubEnv("VITE_COLD_START", "1");
    Object.assign(window, { __GD_INSTANCE_ID__: "b" });
    const { openerOf } = await start();
    putFile("coldstart-b-a.json", "{");
    putSettings("{");
    await openerOf("a.json")();
    await openerOf("settings.json")();
    expect(step.calls).toEqual([
      { store: "coldstart-b-a.json", markUnchecked: false },
      { store: "coldstart-b-settings.json", markUnchecked: true },
    ]);
    await noticed(1);
    expect(texts()[0]).toMatch(/^coldstart-b-a\.json was damaged/);
  });
});

describe("a re-read", () => {
  it("of a damaged file saves the values in memory again", async () => {
    const { reloadToleratingEmptyStore, keptCopyOf, file, store } =
      await opened('{"x":1}', "{");
    expect(await reloadToleratingEmptyStore(store)).toBe("rewritten");
    expect(file.text).toBe('{"x":1}');
    expect(file.reads).toBe(1);
    expect(step.kept).toEqual({ [KEPT]: "{" });
    expect(keptCopyOf(store)).toBe(KEPT);
    await noticed(1);
    expect(texts()).toEqual([
      "a.json was damaged. GitDesktop kept it as a.json.damaged and saved your current data again.",
    ]);
  });

  it("of a damaged file without values leaves none", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(null, "{");
    expect(await reloadToleratingEmptyStore(store)).toBe("set-aside");
    expect(file.text).toBeNull();
    expect(file.reads).toBe(2);
    await noticed(1);
    expect(texts()).toEqual([
      "a.json was damaged. GitDesktop kept it as a.json.damaged and started a new one.",
    ]);
  });

  it("of an empty file asks nobody, and tells nobody", async () => {
    const { reloadToleratingEmptyStore, store } = await opened('{"x":1}', "");
    expect(await reloadToleratingEmptyStore(store)).toBe("empty");
    expect(step.calls).toEqual([]);
    await quiet();
  });

  it("goes by a newer file that came meanwhile", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(
      '{"x":1}',
      "{",
    );
    step.onMoved = () => {
      file.text = '{"x":2}';
    };
    expect(await reloadToleratingEmptyStore(store)).toBe("set-aside");
    expect(await store.get("x")).toBe(2);
    await noticed(1);
    expect(texts()[0]).toContain("started a new one");
  });

  it("says what the step failed with, which can name the kept file", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(null, "{");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    file.memory.x = 1;
    file.isSaveFailing = true;
    step.isMoveBackFailing = true;
    await expect(reloadToleratingEmptyStore(store)).rejects.toMatch(DAMAGED);
    const [, error] = warn.mock.calls[0];
    expect(error).toMatchObject({
      message: expect.stringContaining(`The damaged file is now ${KEPT},`),
    });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("leaves everything as it was when the values can't be saved", async () => {
    const { reloadToleratingEmptyStore, keptCopyOf, file, store } =
      await opened('{"x":1}', "{");
    file.isSaveFailing = true;
    await expect(reloadToleratingEmptyStore(store)).rejects.toMatch(DAMAGED);
    expect(file.text).toBe("{");
    expect(step.kept).toEqual({});
    expect(file.memory).toEqual({ x: 1 });
    expect(keptCopyOf(store)).toBeNull();
    // Nor does the quit get through, and nobody hears of it.
    quit();
    expect(file.text).toBe("{");
    expect(step.kept).toEqual({});
    await quiet();
  });

  it("keeps a moved file that turned out whole, beside the values in memory", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(
      '{"x":1}',
      "{",
    );
    step.movedText = '{"x":2}';
    expect(await reloadToleratingEmptyStore(store)).toBe("set-aside");
    expect(file.text).toBe('{"x":1}');
    expect(step.kept).toEqual({ [KEPT]: '{"x":2}' });
    await noticed(1);
    expect(texts()[0]).toContain("started a new one");
  });

  it.each(["held", "missing"])(
    "fails with the first error when the step can't finish, and looks no more: %s",
    async (after) => {
      const { reloadToleratingEmptyStore, keptCopyOf, file, store } =
        await opened('{"x":1}', "{");
      step.isFailing = true;
      step.onStart = () => {
        if (after === "missing") file.text = null;
      };
      const damage = new Error(`${DAMAGED} key must be a string`);
      const reload = vi.spyOn(store, "reload").mockRejectedValueOnce(damage);
      await expect(reloadToleratingEmptyStore(store)).rejects.toBe(damage);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(step.calls).toHaveLength(1);
      expect(keptCopyOf(store)).toBeNull();
      await quiet();
    },
  );

  it.each([
    ["is whole again", '{"x":3}', "read"],
    ["is gone", null, "missing"],
    ["is empty", "", "empty"],
  ])(
    "looks once more when the step had nothing to do: %s",
    async (_, now, found) => {
      const { reloadToleratingEmptyStore, file, store } = await opened(
        null,
        "{",
      );
      step.onStart = () => {
        file.text = "{}";
        queueMicrotask(() => {
          file.text = now;
        });
      };
      expect(await reloadToleratingEmptyStore(store)).toBe(found);
      expect(file.reads).toBe(2);
      expect(step.kept).toEqual({});
    },
  );

  it("fails for settings that are empty again after the step had nothing to do", async () => {
    putSettings({ zoom: 1 });
    const { openerOf, reloadToleratingEmptyStore } = await start();
    const store = await openerOf("settings.json")();
    putSettings("");
    step.onStart = () => {
      putSettings({ zoom: 2 });
      queueMicrotask(() => putSettings(""));
    };
    await expect(reloadToleratingEmptyStore(store)).rejects.toMatch(DAMAGED);
    expect(step.calls).toHaveLength(1);
    expect(disk.text).toBe("");
  });

  it.each(["damaged", "empty"])(
    "fails for settings that are %s when the step can't finish",
    async (how) => {
      putSettings({ zoom: 1 });
      const { openerOf, reloadToleratingEmptyStore } = await start();
      const store = await openerOf("settings.json")();
      putSettings(how === "empty" ? "" : "{");
      step.isFailing = true;
      const error = await reloadToleratingEmptyStore(store).catch((e) => e);
      if (how === "empty") expect(error).toEqual(STEP_FAILED);
      else expect(error).toMatch(DAMAGED);
      expect(disk.reads).toBe(2);
      expect(step.calls).toHaveLength(1);
    },
  );

  it("asks the step about a missing file only for settings", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(
      null,
      null,
    );
    expect(await reloadToleratingEmptyStore(store)).toBe("missing");
    expect(file.reads).toBe(1);
    expect(step.calls).toEqual([]);
    const settings = await (await start()).openerOf("settings.json")();
    // The plugin's own read, ours, and one after the step's answer.
    expect(disk.reads).toBe(3);
    expect(step.calls).toHaveLength(1);
    expect(await settings.length()).toBe(0);
  });

  it("fails for missing settings that the step can't look into", async () => {
    const { openerOf, reloadToleratingEmptyStore } = await start();
    const store = await openerOf("settings.json")();
    step.isFailing = true;
    await expect(reloadToleratingEmptyStore(store)).rejects.toEqual(
      STEP_FAILED,
    );
  });

  it("takes the mark out of memory again when it can't be saved", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { openerOf, reloadToleratingEmptyStore } = await start();
    const store = await openerOf("settings.json")();
    for (const text of ["{", ""]) {
      disk.text = text;
      disk.isSaveFailing = true;
      await expect(reloadToleratingEmptyStore(store)).rejects.toBeDefined();
      expect([disk.text, disk.memory, step.kept]).toEqual([text, {}, {}]);
    }
  });

  it("forgets an earlier kept file after an empty one, which has none", async () => {
    putSettings({ zoom: 1 });
    const { openerOf, keptCopyOf, reloadToleratingEmptyStore } = await start();
    const store = await openerOf("settings.json")();
    disk.text = "{";
    expect(await reloadToleratingEmptyStore(store)).toBe("rewritten");
    expect(keptCopyOf(store)).toBe("C:\\data\\settings.json.damaged");
    disk.text = "";
    expect(await reloadToleratingEmptyStore(store)).toBe("rewritten");
    expect(keptCopyOf(store)).toBeNull();
  });

  it("asks the step only once, also when the file is damaged again", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(null, "{");
    step.onStart = () => {
      file.text = "{}";
      queueMicrotask(() => {
        file.text = "{";
      });
    };
    await expect(reloadToleratingEmptyStore(store)).rejects.toMatch(DAMAGED);
    expect(step.calls).toHaveLength(1);
    expect(file.reads).toBe(2);
  });

  it("fails as before for a file that is held", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(
      null,
      "{}",
    );
    file.isLocked = true;
    await expect(reloadToleratingEmptyStore(store)).rejects.toMatch(
      "os error 32",
    );
    expect(step.calls).toEqual([]);
  });

  it("leaves the damaged file of a store alone that was opened elsewhere", async () => {
    const { reloadToleratingEmptyStore, keptCopyOf } = await start();
    const damage = new Error(`${DAMAGED} key must be a string`);
    const reload = vi.fn().mockRejectedValue(damage);
    const store = { reload } as unknown as Store;
    await expect(reloadToleratingEmptyStore(store)).rejects.toBe(damage);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(step.calls).toEqual([]);
    expect(keptCopyOf(store)).toBeNull();
  });

  it("keeps what a writer beside it has set and not saved", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(
      '{"x":1}',
      "{",
    );
    file.memory.y = 2;
    expect(await reloadToleratingEmptyStore(store)).toBe("rewritten");
    expect(file.text).toBe('{"x":1,"y":2}');
    // And what it sets right after the step.
    file.text = "{";
    const read = reloadToleratingEmptyStore(store);
    step.onMoved = () =>
      queueMicrotask(() => {
        file.memory.z = 3;
      });
    await read;
    expect(await store.get("z")).toBe(3);
  });

  it("twice at once moves the file once", async () => {
    const { reloadToleratingEmptyStore, store } = await opened('{"x":1}', "{");
    const found = await Promise.all([
      reloadToleratingEmptyStore(store),
      reloadToleratingEmptyStore(store),
    ]);
    expect(found.sort()).toEqual(["read", "rewritten"]);
    expect(Object.keys(step.kept)).toEqual([KEPT]);
    await noticed(1);
  });

  it("writes nothing itself, whatever the file is like", async () => {
    for (const text of ["{", "", null, "{}"]) {
      const { reloadToleratingEmptyStore, file, store } = await opened(
        '{"x":1}',
        text,
      );
      await reloadToleratingEmptyStore(store);
      expect(file.writes).toEqual([]);
    }
    expect(step.calls).not.toHaveLength(0);
  });
});

describe("the notice", () => {
  it("comes once for each kept file, stays, and shows the file", async () => {
    const { openerOf } = await start();
    putFile("a.json", "{");
    putFile("b.json", "{");
    await openerOf("a.json")();
    await openerOf("b.json")();
    await noticed(2);
    const [title, options] = h.warning.mock.calls[0];
    expect(title).toBe("Some saved data couldn't be read");
    expect(options).toMatchObject({
      id: KEPT,
      duration: Number.POSITIVE_INFINITY,
      action: { label: "Show file" },
    });
    const click = {
      preventDefault: vi.fn(),
      currentTarget: { blur: vi.fn() },
    };
    options.action.onClick(click);
    expect(click.preventDefault).toHaveBeenCalled();
    expect(click.currentTarget.blur).toHaveBeenCalled();
    expect(h.reveal).toHaveBeenCalledExactlyOnceWith(KEPT);
    expect(h.toastError).not.toHaveBeenCalled();
    h.reveal.mockRejectedValueOnce(STEP_FAILED);
    options.action.onClick(click);
    await vi.waitFor(() =>
      expect(h.toastError.mock.calls[0]?.[0]).toBe(STEP_FAILED),
    );
  });

  it("names a kept file of a system with slashes", async () => {
    const { noticeStoreSetAside } = await import(
      "@/lib/store-set-aside-notice"
    );
    noticeStoreSetAside({
      name: "settings.json",
      keptAt: "/home/me/data/settings.json.damaged-2",
      saved: true,
    });
    expect(texts()).toEqual([
      "settings.json was damaged. GitDesktop kept it as settings.json.damaged-2 and saved your current data again.",
    ]);
  });

  it("is left to the settings when theirs are lost", async () => {
    const { openerOf, keptCopyOf, reloadToleratingEmptyStore } = await start();
    putSettings("{");
    const store = await openerOf("settings.json")();
    expect(keptCopyOf(store)).toBe("C:\\data\\settings.json.damaged");
    await quiet();
    // The mark alone is nothing of the user's.
    disk.text = "{";
    expect(await reloadToleratingEmptyStore(store)).toBe("set-aside");
    await quiet();
    // Values that were in memory aren't lost, so that one is told here.
    disk.memory.settings = { zoom: 1.5 };
    disk.text = "{";
    expect(await reloadToleratingEmptyStore(store)).toBe("rewritten");
    await noticed(1);
    expect(texts()[0]).toContain(
      "kept it as settings.json.damaged-3 and saved",
    );
  });
});
