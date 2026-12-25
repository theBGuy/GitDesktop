// The PATCH_OWNED_SETTINGS fields over useSettingsFieldWriter: two fields'
// writes in flight at once, a failure that restores its field with no settings
// read, the root theme follower, and the merged save's re-pin of every
// patch-owned field. The writer's generic behaviour on one field (supersession,
// the hold over a landing read, the settled value across settlements, an empty
// cache) is pinned in settings-rollback-field-only.test.tsx. Runs the REAL
// queries.ts hooks over an in-memory settings.json; each write is held until
// the test settles it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toDraft } from "@/features/settings/settings-form";
import {
  type AppSettings,
  loadSettings,
  PATCH_OWNED_SETTINGS,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { useToggleFileListViewMode } from "@/lib/settings/file-list-view-mode";
import { DEFAULT_SETTINGS, healLoadedSettings } from "@/lib/settings/heal";
import {
  settingsKeys,
  useApplyTheme,
  useSettings,
  useSettingsFieldWriter,
  useThemeFollowsSettings,
} from "@/lib/settings/queries";
import { commitTheme } from "@/lib/theme";
import { toastError } from "@/lib/toast";

type PatchOwned = (typeof PATCH_OWNED_SETTINGS)[number];

/** The theme classes the document carries. */
const docTheme = () => {
  const root = document.documentElement.classList;
  if (root.contains("slate")) return "slate";
  return root.contains("dark") ? "dark" : "not dark";
};

const disk = vi.hoisted(() => {
  const state: { settings: unknown } = { settings: undefined };
  const store = {
    get: async () => structuredClone(state.settings),
    set: async (_key: string, value: unknown) => {
      state.settings = structuredClone(value);
    },
    save: async () => undefined,
  };
  return { state, store };
});
const realApi = vi.hoisted(() => ({
  saveSettingsMerged: undefined as
    | undefined
    | typeof import("@/lib/settings/api").saveSettingsMerged,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/api")>();
  realApi.saveSettingsMerged = actual.saveSettingsMerged;
  return {
    ...actual,
    loadSettings: vi.fn(),
    saveSettingsMerged: vi.fn(),
    saveSettingsPatch: vi.fn(),
  };
});
vi.mock("@/lib/plugin-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/plugin-store")>();
  return {
    ...actual,
    memoizedStoreLoader: (file: string) =>
      file === "settings.json"
        ? async () => disk.store
        : actual.memoizedStoreLoader(file),
    reloadToleratingEmptyStore: async (
      store: Parameters<typeof actual.reloadToleratingEmptyStore>[0],
    ) =>
      (store as unknown) === disk.store
        ? undefined
        : actual.reloadToleratingEmptyStore(store),
  };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: (_store: unknown, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

type Held = {
  patch: object;
  resolve: () => void;
  reject: (e: Error) => void;
};
let held: Held[] = [];

/** Holds every settings write; a resolve lands it on disk, as the serialized
 *  chain would, in the order the test settles them. */
function holdWrites() {
  const hold = (patch: object) =>
    new Promise<AppSettings>((res, rej) => {
      held.push({
        patch,
        resolve: () => {
          disk.state.settings = {
            ...(disk.state.settings as AppSettings),
            ...patch,
          };
          res(healLoadedSettings(disk.state.settings as AppSettings));
        },
        reject: rej,
      });
    });
  vi.mocked(saveSettingsPatch).mockImplementation(hold);
  vi.mocked(saveSettingsMerged).mockImplementation(hold);
}

/** Lets every continuation of a settled write run. */
const drain = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });

async function settle(w: Held | undefined, ok: boolean) {
  if (w === undefined) throw new Error("no held write");
  if (ok) w.resolve();
  else w.reject(new Error("disk full"));
  await drain();
}
const settleNext = (ok: boolean) => settle(held.shift(), ok);

/** The theme writer's callbacks, re-pointed per test. */
const themeHooks = {
  onRestore: vi.fn<(restored: AppSettings["theme"]) => void>(),
  onError: vi.fn<(e: unknown) => void>(),
};

function setup(cached: AppSettings | undefined) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (cached !== undefined)
    client.setQueryData(settingsKeys.settings, structuredClone(cached));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => ({
      theme: useSettingsFieldWriter("theme", {
        onRestore: (restored) => themeHooks.onRestore(restored),
        onError: (e) => themeHooks.onError(e),
      }),
      tree: useSettingsFieldWriter("fileListViewMode"),
      changes: useSettingsFieldWriter("changesViewMode"),
      applyTheme: useApplyTheme(),
      toggle: useToggleFileListViewMode(),
    }),
    { wrapper },
  );
  // By default, refetchQueries includes inactive matches, but invalidateQueries
  // refetches only active queries. Tests counting reads from invalidation
  // need an observer.
  const observe = () => renderHook(() => useSettings(), { wrapper });
  // The app root's theme follower; it observes the settings query too.
  const follow = () => renderHook(() => useThemeFollowsSettings(), { wrapper });
  const cachedNow = () =>
    client.getQueryData<AppSettings>(settingsKeys.settings);
  return { client, hook, observe, follow, cached: cachedNow };
}

const onDisk = () => disk.state.settings as AppSettings;
const reads = () => vi.mocked(loadSettings).mock.calls.length;

/** Another window's write, which this window sees only through a read. */
async function otherWindowWrites(
  client: QueryClient,
  patch: Partial<AppSettings>,
) {
  disk.state.settings = { ...onDisk(), ...patch };
  await act(async () => {
    await client.refetchQueries({ queryKey: settingsKeys.settings });
  });
}

beforeEach(() => {
  held = [];
  disk.state.settings = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    healLoadedSettings(disk.state.settings as AppSettings),
  );
  vi.mocked(toastError).mockClear();
  themeHooks.onRestore.mockReset();
  themeHooks.onError.mockReset();
  commitTheme("system");
  vi.mocked(saveSettingsMerged).mockReset();
  vi.mocked(saveSettingsPatch).mockReset();
});

afterEach(async () => {
  await act(async () => {
    for (const w of held.splice(0)) w.resolve();
  });
});

describe("two fields in flight at once", () => {
  // Kills: a restore that writes a whole snapshot.
  it("each failure restores its own field only", async () => {
    holdWrites();
    const { hook, cached } = setup(DEFAULT_SETTINGS);
    act(() => {
      hook.result.current.tree("tree");
    });
    act(() => {
      hook.result.current.changes("tree");
    });
    await waitFor(() => expect(held).toHaveLength(2));
    await settleNext(false);
    expect(cached()?.fileListViewMode).toBe("list");
    expect(cached()?.changesViewMode).toBe("tree");
    await settleNext(false);
    expect(cached()?.fileListViewMode).toBe("list");
    expect(cached()?.changesViewMode).toBe("list");
  });

  it.each([
    ["the tree write fails first", [0, 1]],
    ["the theme write fails first", [1, 0]],
  ] as const)(
    "a theme change and a tree flip both refused: %s",
    async (_, order) => {
      holdWrites();
      const { hook, observe, follow, cached } = setup(DEFAULT_SETTINGS);
      observe();
      follow();
      const before = reads();
      act(() => {
        hook.result.current.toggle();
      });
      act(() => {
        hook.result.current.applyTheme("dark");
      });
      await waitFor(() => expect(held).toHaveLength(2));
      expect(docTheme()).toBe("dark");
      const writes = [...held];
      held = [];
      await settle(writes[order[0]], false);
      expect(cached()?.theme).toBe(order[0] === 0 ? "dark" : "system");
      expect(cached()?.fileListViewMode).toBe(order[0] === 0 ? "list" : "tree");
      await settle(writes[order[1]], false);
      expect(cached()?.theme).toBe("system");
      expect(cached()?.fileListViewMode).toBe("list");
      expect(onDisk().theme).toBe("system");
      expect(onDisk().fileListViewMode).toBe("list");
      expect(docTheme()).toBe("not dark");
      // Kills: a failure that starts a settings read of its own. The other
      // field's pending write is kept by its writer's hold, which puts the owed
      // value back over any landing, a settings read included.
      await drain();
      expect(reads()).toBe(before);
    },
  );
});

describe("the root theme follower", () => {
  // Kills: a follower that applies nothing.
  it("applies a theme a re-read lands in the cache", async () => {
    const { client, follow } = setup(DEFAULT_SETTINGS);
    follow();
    expect(docTheme()).toBe("not dark");
    await otherWindowWrites(client, { theme: "slate" });
    await waitFor(() => expect(docTheme()).toBe("slate"));
  });

  it("applies a write before it settles", async () => {
    holdWrites();
    const { hook, follow } = setup(DEFAULT_SETTINGS);
    follow();
    act(() => {
      hook.result.current.theme("dark");
    });
    await waitFor(() => expect(docTheme()).toBe("dark"));
    expect(held).toHaveLength(1);
  });

  // Kills: a theme write that leaves the document to the follower, which waits
  // for react-query's batched notification, so a frame can paint the old theme.
  it("useApplyTheme applies the theme before its call returns, ahead of the batched re-render", () => {
    holdWrites();
    const { hook } = setup(DEFAULT_SETTINGS);
    let seen: string | undefined;
    act(() => {
      hook.result.current.applyTheme("dark");
      seen = docTheme();
    });
    expect(seen).toBe("dark");
  });

  it("applies a failed write's restore", async () => {
    holdWrites();
    disk.state.settings = { ...onDisk(), theme: "slate" };
    const { hook, follow } = setup({ ...DEFAULT_SETTINGS, theme: "slate" });
    follow();
    await waitFor(() => expect(docTheme()).toBe("slate"));
    act(() => {
      hook.result.current.theme("dark");
    });
    await waitFor(() => expect(docTheme()).toBe("dark"));
    const before = reads();
    await settleNext(false);
    await waitFor(() => expect(docTheme()).toBe("slate"));
    expect(reads()).toBe(before);
  });
});

describe("a failure's restore, which starts no settings read of its own", () => {
  // The one read here is the superseded success's owed re-read
  // (settingsSeedCallbacks), which the failure's settle pays; the restore
  // itself reads nothing and lands first.
  it("after an older success: restores that success, then the success's owed re-read lands disk", async () => {
    holdWrites();
    const { hook, observe, cached } = setup(DEFAULT_SETTINGS);
    observe();
    for (const next of ["light", "dark"] as const)
      act(() => {
        hook.result.current.theme(next);
      });
    await waitFor(() => expect(held).toHaveLength(2));
    await settleNext(true);
    // A write this window never saw, which only the owed re-read brings in.
    disk.state.settings = { ...onDisk(), hideAi: true };
    const before = reads();
    let releaseRead: () => void = () => undefined;
    vi.mocked(loadSettings).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseRead = () => resolve(healLoadedSettings(onDisk()));
        }),
    );
    await settleNext(false);
    expect(reads()).toBe(before + 1);
    expect(cached()?.theme).toBe("light");
    expect(cached()?.hideAi).toBe(false);
    await act(async () => {
      releaseRead();
    });
    await waitFor(() => expect(cached()).toEqual(healLoadedSettings(onDisk())));
    await drain();
    expect(reads()).toBe(before + 1);
  });

  // The accepted cost of a read-free restore: another window's value for the
  // field shows only once a later read brings it in.
  it("restores the settled list over another window's tree", async () => {
    holdWrites();
    const { client, hook, observe, cached } = setup(DEFAULT_SETTINGS);
    observe();
    act(() => {
      hook.result.current.tree("tree");
    });
    await waitFor(() => expect(held).toHaveLength(1));
    await otherWindowWrites(client, { fileListViewMode: "tree" });
    expect(cached()?.fileListViewMode).toBe("tree");
    const before = reads();
    await settleNext(false);
    expect(cached()?.fileListViewMode).toBe("list");
    await drain();
    expect(reads()).toBe(before);
    expect(onDisk().fileListViewMode).toBe("tree");
  });

  it("restores the settled theme when two overlapping writes both fail over another window's slate", async () => {
    holdWrites();
    const { client, hook, observe, follow, cached } = setup(DEFAULT_SETTINGS);
    observe();
    follow();
    act(() => {
      hook.result.current.theme("light");
    });
    await waitFor(() => expect(held).toHaveLength(1));
    await otherWindowWrites(client, { theme: "slate" });
    // The hold puts the pending write's value back over the read.
    expect(cached()?.theme).toBe("light");
    act(() => {
      hook.result.current.theme("dark");
    });
    await waitFor(() => expect(held).toHaveLength(2));
    const before = reads();
    await settleNext(false);
    expect(cached()?.theme).toBe("dark");
    await settleNext(false);
    expect(cached()?.theme).toBe("system");
    await waitFor(() => expect(docTheme()).toBe("not dark"));
    await drain();
    expect(reads()).toBe(before);
    expect(onDisk().theme).toBe("slate");
  });
});

describe("the failure callbacks", () => {
  // Kills: an error report gated on the failed write still being the newest.
  it("every failure reports its error, a superseded one included", async () => {
    holdWrites();
    const { hook } = setup(DEFAULT_SETTINGS);
    for (const next of ["light", "dark"] as const)
      act(() => {
        hook.result.current.theme(next);
      });
    await waitFor(() => expect(held).toHaveLength(2));
    await settleNext(false);
    expect(themeHooks.onError).toHaveBeenCalledTimes(1);
    expect(themeHooks.onRestore).not.toHaveBeenCalled();
    await settleNext(false);
    expect(themeHooks.onError).toHaveBeenCalledTimes(2);
    expect(themeHooks.onRestore).toHaveBeenCalledTimes(1);
  });

  // Kills: a restore ahead of onRestore.
  it("onRestore runs with the restored value while the failed one is still cached", async () => {
    holdWrites();
    const { hook, cached } = setup(DEFAULT_SETTINGS);
    const seen: unknown[] = [];
    themeHooks.onRestore.mockImplementation((restored) => {
      seen.push([restored, cached()?.theme]);
    });
    act(() => {
      hook.result.current.theme("light");
    });
    await waitFor(() => expect(held).toHaveLength(1));
    await settleNext(false);
    expect(seen).toEqual([["system", "light"]]);
    expect(cached()?.theme).toBe("system");
  });
});

describe("guards", () => {
  // An empty cache: settings-rollback-field-only.test.tsx, "writes nothing and
  // answers false while no settings are cached".
  it("an equal value writes nothing", async () => {
    const { hook, client, cached } = setup(DEFAULT_SETTINGS);
    const before = cached();
    const written = client.getQueryState(
      settingsKeys.settings,
    )?.dataUpdateCount;
    let wrote: boolean | undefined;
    act(() => {
      wrote = hook.result.current.tree("list");
    });
    expect(wrote).toBe(false);
    expect(client.getQueryState(settingsKeys.settings)?.dataUpdateCount).toBe(
      written,
    );
    expect(cached()).toBe(before);
    await drain();
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("a write pending on one client leaves another client's settled value alone", async () => {
    holdWrites();
    const a = setup(DEFAULT_SETTINGS);
    const b = setup({ ...DEFAULT_SETTINGS, theme: "slate" });
    act(() => {
      a.hook.result.current.theme("light");
    });
    act(() => {
      b.hook.result.current.theme("dark");
    });
    await waitFor(() => expect(held).toHaveLength(2));
    await settle(held.splice(1, 1)[0], false);
    expect(b.cached()?.theme).toBe("slate");
    expect(a.cached()?.theme).toBe("light");
  });
});

/** A value of the field's own kind that differs from `value`; a string field
 *  takes one no heal accepts, which only a re-pin keeps off disk. */
const otherThan = (value: unknown): unknown => {
  if (typeof value === "boolean") return !value;
  if (typeof value === "number") return value + 0.25;
  if (Array.isArray(value)) return [...value].reverse();
  return `${String(value)}-optimistic`;
};

/** Disk's patch-owned fields, each off its default, so a re-pin from anything
 *  but disk lands a different value. */
const DISK_FLIPPED: Pick<AppSettings, PatchOwned> = {
  theme: "dark",
  sidebarTabs: ["compare", "tags", "tasks"],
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
};

describe("the merged save and the Settings draft", () => {
  it("owns exactly the fourteen fields the optimistic writers write", () => {
    expect([...PATCH_OWNED_SETTINGS].sort()).toEqual(
      [
        "theme",
        "sidebarTabs",
        "sidebarCollapsed",
        "sidebarTabPosition",
        "sidebarTabNames",
        "commentComposerCollapsed",
        "zoom",
        "editHistoryOrder",
        "diffHideWhitespace",
        "fileListViewMode",
        "diffFileListCollapsed",
        "diffViewMode",
        "changesViewMode",
        "imageDiffView",
      ].sort(),
    );
  });

  it.each(PATCH_OWNED_SETTINGS)(
    "a merged save lands disk's %s and the caller's other fields",
    async (field) => {
      const save = realApi.saveSettingsMerged;
      if (save === undefined) throw new Error("real writer not captured");
      disk.state.settings = {
        ...structuredClone(DEFAULT_SETTINGS),
        ...DISK_FLIPPED,
      };
      expect(DISK_FLIPPED[field]).not.toEqual(DEFAULT_SETTINGS[field]);
      const snapshot = {
        ...structuredClone(DEFAULT_SETTINGS),
        [field]: otherThan(DISK_FLIPPED[field]),
        hideAi: true,
        createPrsAsDraft: true,
      } as AppSettings;
      expect(snapshot[field]).not.toEqual(DISK_FLIPPED[field]);
      await save(snapshot);
      for (const f of PATCH_OWNED_SETTINGS)
        expect(onDisk()[f], f).toEqual(DISK_FLIPPED[f]);
      expect(onDisk().hideAi).toBe(true);
      expect(onDisk().createPrsAsDraft).toBe(true);
    },
  );

  it.each(PATCH_OWNED_SETTINGS)("the Settings draft carries no %s", (field) => {
    expect(Object.hasOwn(toDraft(DEFAULT_SETTINGS), field)).toBe(false);
  });
});
