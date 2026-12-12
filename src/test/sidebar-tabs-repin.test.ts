// saveSettingsMerged commits sidebarTabs from its in-chain read, never from the
// caller's snapshot: a bulk Save or a collapse write built from an older
// snapshot must not write old tabs back over a newer pick.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AppSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

// One in-memory settings.json behind the settings chain's seams: the lock and
// the rollback just run.
const disk = vi.hoisted(() => ({ settings: undefined as unknown }));
vi.mock("@/lib/plugin-store", () => {
  const store = {
    get: async () => structuredClone(disk.settings),
    set: async (_key: string, value: unknown) => {
      disk.settings = structuredClone(value);
    },
    save: async () => undefined,
  };
  return {
    memoizedStoreLoader: () => async () => store,
    reloadToleratingEmptyStore: async () => undefined,
  };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: (_store: unknown, fn: () => Promise<unknown>) => fn(),
}));

const base = (): AppSettings => structuredClone(DEFAULT_SETTINGS);

beforeEach(() => {
  disk.settings = { ...base(), sidebarTabs: ["compare", "tags", "tasks"] };
});

describe("saveSettingsMerged", () => {
  it("re-pins sidebarTabs from disk over the caller's snapshot", async () => {
    const committed = await saveSettingsMerged({
      ...base(),
      sidebarTabs: ["history", "changes", "pulls"],
      editHistoryOrder: "oldest-first",
    });
    expect((disk.settings as AppSettings).sidebarTabs).toEqual([
      "compare",
      "tags",
      "tasks",
    ]);
    expect(committed.sidebarTabs).toEqual(["compare", "tags", "tasks"]);
    // The caller's other fields are its intent and land.
    expect((disk.settings as AppSettings).editHistoryOrder).toBe(
      "oldest-first",
    );
  });
});
