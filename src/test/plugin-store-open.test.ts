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
    ["values", '{"x":1}', { found: "read" }, 1, 0],
    ["none in its file", "{}", { found: "read" }, 2, 0],
    ["no file", null, { found: "missing" }, 3, 1],
    ["an empty file", "", { found: "empty" }, 3, 0],
  ])("of a store with %s", async (_, text, read, reads, asked) => {
    const { openerOf } = await start();
    const file = putFile("a.json", text);
    const hook = vi.fn();
    const getStore = openerOf("a.json", hook);
    const store = await getStore();
    expect(await getStore()).toBe(store);
    expect(hook).toHaveBeenCalledExactlyOnceWith(store, read);
    expect(file.reads).toBe(reads);
    expect(step.calls).toHaveLength(asked);
  });

  it("reads the file when it can't be told what is in memory", async () => {
    const { openerOf } = await start();
    const file = putFile("a.json", '{"x":1}');
    file.isLengthFailing = true;
    await openerOf("a.json")();
    expect(file.reads).toBe(2);
  });

  it.each(["a.json", "analytics.json", "notifications.json"])(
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

  it.each(["a.json", "analytics.json", "notifications.json", "settings.json"])(
    "of %s fails while its file is out of reach, and works later",
    async (name) => {
      const { openerOf, nothingToPreserve } = await start();
      const file = name === "settings.json" ? disk : putFile(name, null);
      file.text = '{"x":1}';
      file.isAway = true;
      const hook = vi.fn();
      const getStore = openerOf(name, hook);
      const error = await getStore().catch((e) => e);
      expect(error).toEqual({
        kind: "command",
        message: expect.stringMatching(/^Couldn't set aside .*os error 2.$/),
      });
      // It quotes the plugin's words for a missing file.
      expect(nothingToPreserve(error)).toBeNull();
      expect(hook).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        cause: error,
      });
      expect(step.calls).toHaveLength(2);
      expect(file.isOpen).toBe(false);
      file.isAway = false;
      expect(await (await getStore()).get("x")).toBe(1);
      expect(file.writes).toEqual([]);
      await quiet();
    },
  );

  it("of settings looks at the file again when a failed step left only the mark in memory", async () => {
    const { openerOf } = await start();
    putSettings(null);
    step.kept[KEPT.replace("a.json", "settings.json")] = "{";
    disk.isSaveFailing = true;
    let inPause: string[] = [];
    step.onSaveFailed = () => {
      // Another window has them again before the second look.
      setTimeout(() => {
        inPause = Object.keys(disk.memory);
        putSettings({ theme: "dark" });
      }, 0);
    };
    const store = await openerOf("settings.json")();
    expect(inPause).toEqual(["unchecked", "keptAt"]);
    expect(await store.entries()).toEqual([["settings", { theme: "dark" }]]);
  });

  it("of a store that never had a file lets its first save make one", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(
      null,
      null,
    );
    expect(await reloadToleratingEmptyStore(store)).toBe("missing");
    await store.set("x", 1);
    await store.save();
    expect(file.text).toBe('{"x":1}');
    expect(await reloadToleratingEmptyStore(store)).toBe("read");
  });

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
    expect(texts()[0]).toMatch(
      /^GitDesktop couldn't read coldstart-b-a\.json\. /,
    );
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
      "GitDesktop couldn't read a.json. It kept that file as a.json.damaged and saved your current data again.",
    ]);
  });

  it("of a damaged file without values leaves none", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(null, "{");
    expect(await reloadToleratingEmptyStore(store)).toBe("set-aside");
    expect(file.text).toBeNull();
    expect(file.reads).toBe(2);
    await noticed(1);
    expect(texts()).toEqual([
      "GitDesktop couldn't read a.json. It kept that file as a.json.damaged.",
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
    expect(texts()[0]).toMatch(/ as a\.json\.damaged\.$/);
  });

  describe("that can neither be saved nor undone", () => {
    const SETTINGS_KEPT = "C:\\data\\settings.json.damaged";
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it.each([
      ["can't be moved", "missing", 1],
      ["has a held file of another program in its place", "read", 2],
    ])(
      "tells where the damaged file is, which %s, and fails as before",
      async (_, next, x) => {
        const { reloadToleratingEmptyStore, keptCopyOf, file, store } =
          await opened('{"x":1}', "{");
        file.isSaveFailing = true;
        const theirs = next === "read" ? '{"x":2}' : null;
        step.isMoveBackFailing = theirs === null;
        step.onSaveFailed = () => {
          file.text = theirs;
          file.isLocked = theirs !== null;
        };
        const damage = new Error(`${DAMAGED} key must be a string`);
        vi.spyOn(store, "reload").mockRejectedValueOnce(damage);
        await expect(reloadToleratingEmptyStore(store)).rejects.toBe(damage);
        expect(keptCopyOf(store)).toBe(KEPT);
        expect(step.kept).toEqual({ [KEPT]: "{" });
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.any(String),
          expect.objectContaining({
            message: expect.stringMatching(
              /^Couldn't set aside a\.json: .*The damaged file is now /,
            ),
          }),
        );
        expect(file.text).toBe(theirs);
        file.isLocked = false;
        expect(await reloadToleratingEmptyStore(store)).toBe(next);
        await noticed(1);
        expect(texts()).toEqual([
          "GitDesktop couldn't read a.json. It kept that file as a.json.damaged.",
        ]);
        expect(await store.get("x")).toBe(x);
      },
    );

    it.each([
      ["values", { settings: { zoom: 1 } }, "missing"],
      ["none", {}, "set-aside"],
    ] as const)(
      "fails with the step's words when only the step saw the damage, with %s in memory",
      async (_, memory, next) => {
        putSettings(JSON.stringify(memory));
        const { openerOf, keptCopyOf, reloadToleratingEmptyStore } =
          await start();
        const store = await openerOf("settings.json")();
        disk.text = "";
        // An earlier loss.
        step.kept = { [SETTINGS_KEPT]: "[" };
        step.onStart = () => {
          step.onStart = null;
          disk.text = "{";
        };
        disk.isSaveFailing = true;
        step.isMoveBackFailing = true;
        const second = `${SETTINGS_KEPT}-2`;
        await expect(reloadToleratingEmptyStore(store)).rejects.toEqual({
          kind: "command",
          message: expect.stringContaining(
            `The damaged file is now ${second},`,
          ),
        });
        expect(warn).not.toHaveBeenCalled();
        expect(keptCopyOf(store)).toBe(second);
        disk.isSaveFailing = false;
        expect(await reloadToleratingEmptyStore(store)).toBe(next);
        expect("unchecked" in disk.memory).toBe(next === "set-aside");
        await noticed(1);
        expect(texts()).toEqual([
          "GitDesktop couldn't read settings.json. It kept that file as settings.json.damaged-2.",
        ]);
      },
    );

    it("is told once while the settings open, which then fail", async () => {
      putSettings("{");
      disk.isSaveFailing = true;
      step.isMoveBackFailing = true;
      const { openerOf } = await start();
      const getStore = openerOf("settings.json");
      await expect(getStore()).rejects.toMatchObject({ kind: "command" });
      expect(step.calls).toHaveLength(2);
      disk.isSaveFailing = false;
      await getStore();
      expect(JSON.parse(disk.text ?? "")).toEqual({
        unchecked: true,
        keptAt: SETTINGS_KEPT,
      });
      await noticed(1);
    });
  });

  it.each(["a.json", "settings.json"])(
    "of a damaged %s names the kept file beside one that was saved while our save failed",
    async (name) => {
      const { openerOf, keptCopyOf, reloadToleratingEmptyStore } =
        await start();
      const file = name === "a.json" ? putFile(name, null) : disk;
      file.text = '{"x":1}';
      const store = await openerOf(name)();
      file.text = "{";
      file.isSaveFailing = true;
      step.onSaveFailed = () => {
        file.text = '{"x":2}';
      };
      expect(await reloadToleratingEmptyStore(store)).toBe("set-aside");
      expect(await store.get("x")).toBe(2);
      expect(file.text).toBe('{"x":2}');
      const keptAt = `C:\\data\\${name}.damaged`;
      expect(step.kept).toEqual({ [keptAt]: "{" });
      expect(keptCopyOf(store)).toBe(keptAt);
      // The settings' own open and writes tell of theirs.
      if (name === "a.json") await noticed(1);
      else await quiet();
      expect(await reloadToleratingEmptyStore(store)).toBe("read");
    },
  );

  it.each(["a.json", "settings.json"])(
    "takes %s for lost when the newer file is gone again, too",
    async (name) => {
      const { openerOf, reloadToleratingEmptyStore } = await start();
      const isSettings = name === "settings.json";
      const file = isSettings ? disk : putFile(name, null);
      const store = await openerOf(name)();
      file.text = "{";
      step.onMoved = () => {
        file.text = '{"x":2}';
        queueMicrotask(() => {
          file.text = null;
        });
      };
      const read = () => reloadToleratingEmptyStore(store);
      if (isSettings) {
        await expect(read()).rejects.toMatch("os error 2");
        expect(file.memory).toEqual({});
      }
      expect(await read()).toBe("set-aside");
      const keptAt = `C:\\data\\${name}.damaged`;
      expect(file.memory).toEqual(
        isSettings ? { unchecked: true, keptAt } : {},
      );
      expect(await read()).toBe(isSettings ? "read" : "missing");
      if (isSettings) await quiet();
      else await noticed(1);
    },
  );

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
    expect(texts()[0]).toMatch(/ as a\.json\.damaged\.$/);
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

  it.each([
    ["a.json", false],
    ["settings.json", true],
  ])("asks the step once about a missing %s", async (name, markUnchecked) => {
    const { openerOf } = await start();
    const file = name === "a.json" ? putFile(name, null) : disk;
    const store = await openerOf(name)();
    // The plugin's own read, ours, and one after the step's answer.
    expect(file.reads).toBe(3);
    expect(step.calls).toEqual([{ store: name, markUnchecked }]);
    expect(await store.length()).toBe(0);
    await quiet();
  });

  it("finds a file that another instance wrote while the step looked", async () => {
    const { reloadToleratingEmptyStore, file, store } = await opened(
      null,
      null,
    );
    step.onStart = () =>
      queueMicrotask(() => {
        file.text = '{"x":2}';
      });
    expect(await reloadToleratingEmptyStore(store)).toBe("read");
    expect(await store.get("x")).toBe(2);
  });

  it.each(["a.json", "settings.json"])(
    "of %s fails while its file is out of reach, and changes nothing",
    async (name) => {
      const { openerOf, reloadToleratingEmptyStore } = await start();
      const file = name === "a.json" ? putFile(name, null) : disk;
      file.text = '{"x":1}';
      const store = await openerOf(name)();
      file.isAway = true;
      await expect(reloadToleratingEmptyStore(store)).rejects.toMatchObject({
        kind: "command",
      });
      expect(file.memory).toEqual({ x: 1 });
      expect(file.text).toBe('{"x":1}');
      file.isAway = false;
      expect(await reloadToleratingEmptyStore(store)).toBe("read");
    },
  );

  it("takes a missing file of a store that was opened elsewhere for never written", async () => {
    const { reloadToleratingEmptyStore } = await start();
    const reload = vi.fn().mockRejectedValue("gone (os error 2)");
    const store = { reload } as unknown as Store;
    expect(await reloadToleratingEmptyStore(store)).toBe("missing");
    expect(step.calls).toEqual([]);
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
    const { reloadToleratingEmptyStore, file, store } = await opened("{}", "{");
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
      "{}",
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

describe("a save", () => {
  const SAVED = '{"x":1}';
  /** The store with a value to save, and the commands of ours its save runs. The disk refuses
   *  either command for a store of the other kind. */
  async function saving(name: string) {
    const { openerOf } = await start();
    const { invoke } = await import("@/lib/tauri/invoke");
    const file = putFile(name, null);
    const store = await openerOf(name.replace(/^coldstart-(b-)?/, ""))();
    await store.set("x", 1);
    return { file, store, invoke, openerOf };
  }

  it.each(["local-prs.json", "local-issues.json", "a.json", "pr-reviews.json"])(
    "of %s reaches its file by the one way the store has",
    async (name) => {
      const { file, store } = await saving(name);
      await store.save();
      expect(file.text).toBe(SAVED);
      expect(file.writes).toEqual(["set x", "save"]);
    },
  );

  it("of a test instance's local pull requests goes to its own file", async () => {
    vi.stubEnv("VITE_COLD_START", "1");
    Object.assign(window, { __GD_INSTANCE_ID__: "b" });
    const { file, store } = await saving("coldstart-b-local-prs.json");
    await store.save();
    expect(file.text).toBe(SAVED);
  });

  it.each(["is closed", "was opened again"])(
    "rejects when the store %s, since that one lacks the change",
    async (how) => {
      const { file, store, openerOf } = await saving("local-prs.json");
      file.text = "{}";
      await store.close();
      if (how === "was opened again") await openerOf("local-prs.json")();
      await expect(store.set("x", 2)).rejects.toBe(
        `The resource id ${store.rid} is invalid.`,
      );
      await expect(store.save()).rejects.toEqual({
        kind: "command",
        message: "Couldn't save local-prs.json: the store isn't open",
      });
      expect(file.isOpen).toBe(how === "was opened again");
      if (file.isOpen) expect(file.memory).toEqual({});
      expect(file.text).toBe("{}");
    },
  );

  it.each(["before its repair", "from its move on"])(
    "of a repair says that the file can't be read when it is held %s",
    async (when) => {
      const { file, store } = await saving("local-prs.json");
      const { reloadToleratingEmptyStore } = await import("@/lib/plugin-store");
      const logged = vi.spyOn(console, "warn").mockReturnValue(undefined);
      file.text = "{";
      const hold = () => {
        file.isLocked = true;
      };
      if (when === "before its repair") step.onStart = hold;
      else step.onMoved = hold;
      await expect(reloadToleratingEmptyStore(store)).rejects.toMatch(DAMAGED);
      const [[, cause]] = logged.mock.calls;
      logged.mockRestore();
      expect(cause).toEqual({
        kind: "command",
        message: expect.stringMatching(
          /^Couldn't set aside local-prs\.json: The process .*? \(os error 32\)/,
        ),
      });
    },
  );

  it.each(["local-prs.json", "a.json"])(
    "of %s while another program holds its file",
    async (name) => {
      const { file, store } = await saving(name);
      file.text = "{}";
      file.isLocked = true;
      const isWhole = name === "local-prs.json";
      const saved = store.save();
      // The plugin writes into the file, which only its readers were refused here.
      if (!isWhole) await saved;
      else
        await expect(saved).rejects.toEqual({
          kind: "command",
          message:
            "Couldn't save local-prs.json: Access is denied. (os error 5)",
        });
      expect(file.text).toBe(isWhole ? "{}" : SAVED);
      file.isFreeForWrites = true;
      await store.save();
      expect(file.text).toBe(SAVED);
    },
  );

  it.each([
    ["local-prs.json", "leaves", "{"],
    ["a.json", "empties", ""],
  ])(
    "of %s that fails at the quit %s an empty file that holds cut-off bytes by then",
    async (name, _does, left) => {
      const { file } = await saving(name);
      file.text = "";
      file.isSaveFailing = true;
      step.onSaveFailed = () => {
        file.text = "{";
      };
      quit();
      expect(file.text).toBe(left);
    },
  );

  it("that fails leaves the file whole, and says which store it was", async () => {
    const { file, store } = await saving("local-prs.json");
    file.text = "{}";
    file.isSaveFailing = true;
    await expect(store.save()).rejects.toEqual({
      kind: "command",
      message: expect.stringMatching(/^Couldn't save local-prs\.json: /),
    });
    expect(file.text).toBe("{}");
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
      "GitDesktop couldn't read settings.json. It kept that file as settings.json.damaged-2 and saved your current data again.",
    ]);
  });

  const APPROVE_AGAIN =
    " Local pull requests you approved need your approval again.";
  it.each([
    ["local-prs.json", "with", APPROVE_AGAIN],
    ["coldstart-b-local-prs.json", "with", APPROVE_AGAIN],
    ["local-issues.json", "without", ""],
  ])(
    "of %s, saved again, comes %s a word on approvals",
    async (name, _with, more) => {
      if (name.startsWith("coldstart")) {
        vi.stubEnv("VITE_COLD_START", "1");
        Object.assign(window, { __GD_INSTANCE_ID__: "b" });
      }
      const { openerOf, reloadToleratingEmptyStore } = await start();
      const file = putFile(name, '{"x":1}');
      const store = await openerOf(name.replace("coldstart-b-", ""))();
      file.text = "{";
      expect(await reloadToleratingEmptyStore(store)).toBe("rewritten");
      await noticed(1);
      expect(texts()).toEqual([
        `GitDesktop couldn't read ${name}. It kept that file as ${name}.damaged and saved your current data again.${more}`,
      ]);
    },
  );

  it("of local pull requests, when nothing was saved, asks for no approval", async () => {
    const { openerOf } = await start();
    putFile("local-prs.json", "{");
    await openerOf("local-prs.json")();
    await noticed(1);
    expect(texts()).toEqual([
      "GitDesktop couldn't read local-prs.json. It kept that file as local-prs.json.damaged.",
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
      "kept that file as settings.json.damaged-3 and saved",
    );
  });
});
