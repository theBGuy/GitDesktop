// saveSettingsMerged commits every patch-owned field from its in-chain read,
// never from the caller's snapshot: a bulk Save built from an older or
// optimistic snapshot must not write a field-only writer's value back, whether
// that writer's patch landed or failed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AppSettings,
  PATCH_OWNED_SETTINGS,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

// One in-memory settings.json behind the settings chain's seams: the lock and
// the rollback just run, and the next forced save can be made to fail.
const disk = vi.hoisted(() => ({
  settings: undefined as unknown,
  failNextSave: false,
}));
vi.mock("@/lib/plugin-store", () => {
  const store = {
    get: async () => structuredClone(disk.settings),
    set: async (_key: string, value: unknown) => {
      disk.settings = structuredClone(value);
    },
    save: async () => {
      if (!disk.failNextSave) return;
      disk.failNextSave = false;
      throw new Error("disk full");
    },
  };
  return {
    memoizedStoreLoader: () => async () => store,
    reloadToleratingEmptyStore: async () => undefined,
  };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => fn(),
}));
// The real helper restores the store from disk on a failed save; the stand-in
// restores the snapshot it took, which is what disk held.
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: async (_store: unknown, fn: () => Promise<unknown>) => {
    const before = structuredClone(disk.settings);
    try {
      return await fn();
    } catch (e) {
      disk.settings = before;
      throw e;
    }
  },
}));

const base = (): AppSettings => structuredClone(DEFAULT_SETTINGS);
const stored = () => disk.settings as AppSettings;

/** A snapshot whose every patch-owned field differs from the defaults. */
const optimistic = (): AppSettings => ({
  ...base(),
  theme: "dark",
  sidebarTabs: ["history", "changes", "pulls"],
  sidebarCollapsed: true,
  sidebarTabPosition: "side",
  sidebarTabNames: false,
  commentComposerCollapsed: true,
  zoom: 1.5,
  editHistoryOrder: "oldest-first",
  diffHideWhitespace: true,
  fileListViewMode: "tree",
  diffFileListCollapsed: true,
  diffViewMode: "split",
  changesViewMode: "tree",
  imageDiffView: "swipe",
});

beforeEach(() => {
  disk.settings = { ...base(), sidebarTabs: ["compare", "tags", "tasks"] };
  disk.failNextSave = false;
});

describe("saveSettingsMerged", () => {
  it("re-pins every patch-owned field from disk over the caller's snapshot", async () => {
    const before = stored();
    const committed = await saveSettingsMerged({
      ...optimistic(),
      createPrsAsDraft: true,
    });
    for (const name of PATCH_OWNED_SETTINGS) {
      expect(stored()[name], name).toEqual(before[name]);
      expect(committed[name], name).toEqual(before[name]);
    }
    expect(stored().sidebarTabs).toEqual(["compare", "tags", "tasks"]);
    // The caller's other fields are its intent and land.
    expect(stored().createPrsAsDraft).toBe(true);
  });

  it("lists every field the snapshot above changes", () => {
    const changed = Object.keys(optimistic()).filter(
      (k) =>
        JSON.stringify(optimistic()[k as keyof AppSettings]) !==
        JSON.stringify(base()[k as keyof AppSettings]),
    );
    expect([...PATCH_OWNED_SETTINGS].sort()).toEqual(changed.sort());
  });

  it("keeps a failed patch's value off disk when a Save lands behind it", async () => {
    // The patch is queued first, the Save second (a Save pressed while the
    // theme, collapse and zoom writes are pending), and the patch's save fails.
    disk.failNextSave = true;
    const patch = saveSettingsPatch({
      theme: "dark",
      sidebarCollapsed: true,
      zoom: 1.5,
    });
    const save = saveSettingsMerged({
      ...optimistic(),
      createPrsAsDraft: true,
    });
    await expect(patch).rejects.toThrow("disk full");
    const committed = await save;
    expect(stored().theme).toBe("system");
    expect(stored().sidebarCollapsed).toBe(false);
    expect(stored().zoom).toBe(DEFAULT_SETTINGS.zoom);
    expect(committed.theme).toBe("system");
    expect(stored().createPrsAsDraft).toBe(true);
  });
});
