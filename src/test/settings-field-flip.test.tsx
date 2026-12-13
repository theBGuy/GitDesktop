// The field-only flip the FLIP_OWNED_FIELDS ride (useSettingsFieldFlip):
// per-field supersession, a rollback to the field's settled value only, the
// root theme follower, and the merged save's re-pin of every flip-owned field.
// Runs the REAL queries.ts hooks over an in-memory settings.json; each write is
// held until the test settles it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toDraft } from "@/features/settings/settings-form";
import {
  type AppSettings,
  FLIP_OWNED_FIELDS,
  type FlipOwnedField,
  loadSettings,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { useToggleFileListViewMode } from "@/lib/settings/file-list-view-mode";
import { DEFAULT_SETTINGS, healLoadedSettings } from "@/lib/settings/heal";
import {
  settingsKeys,
  useApplyTheme,
  useSettings,
  useSettingsFieldFlip,
  useThemeFollowsSettings,
} from "@/lib/settings/queries";
import { commitTheme } from "@/lib/theme";
import { toastError } from "@/lib/toast";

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
      theme: useSettingsFieldFlip("theme", { toastFailure: true }),
      tree: useSettingsFieldFlip("fileListViewMode"),
      applyTheme: useApplyTheme(),
      toggle: useToggleFileListViewMode(),
    }),
    { wrapper },
  );
  // An invalidate refetches only an observed query, so re-read counts need one.
  const observe = () => renderHook(() => useSettings(), { wrapper });
  // The app root's theme follower; it observes the settings query too.
  const follow = () => renderHook(() => useThemeFollowsSettings(), { wrapper });
  const cachedNow = () =>
    client.getQueryData<AppSettings>(settingsKeys.settings);
  // Structural sharing keeps the cached reference for an equal write, so the
  // entry's update count, not the data's identity, tells whether one happened.
  const writes = () =>
    client.getQueryState(settingsKeys.settings)?.dataUpdateCount;
  return { client, hook, observe, follow, cached: cachedNow, writes };
}

const onDisk = () => disk.state.settings as AppSettings;
const reads = () => vi.mocked(loadSettings).mock.calls.length;

beforeEach(() => {
  held = [];
  disk.state.settings = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    healLoadedSettings(disk.state.settings as AppSettings),
  );
  vi.mocked(toastError).mockClear();
  commitTheme("system");
  vi.mocked(saveSettingsMerged).mockReset();
  vi.mocked(saveSettingsPatch).mockReset();
});

afterEach(async () => {
  await act(async () => {
    for (const w of held.splice(0)) w.resolve();
  });
});

describe("three outstanding flips of one field", () => {
  it.each([
    [[true, false, false], "light", 1],
    [[false, false, false], "system", 1],
    [[false, true, false], "dark", 1],
    [[false, false, true], "slate", 0],
    [[true, true, false], "dark", 1],
  ] as const)("settled %j land %s", async (outcomes, landed, rollbacks) => {
    holdWrites();
    const { hook, cached } = setup(DEFAULT_SETTINGS);
    const onRollback = vi.fn();
    for (const next of ["light", "dark", "slate"] as const)
      act(() => {
        hook.result.current.theme(next, { onRollback });
      });
    await waitFor(() => expect(held).toHaveLength(3));
    expect(held.map((w) => w.patch)).toEqual([
      { theme: "light" },
      { theme: "dark" },
      { theme: "slate" },
    ]);
    for (const ok of outcomes) await settleNext(ok);
    expect(cached()?.theme).toBe(landed);
    expect(onDisk().theme).toBe(landed);
    expect(onRollback).toHaveBeenCalledTimes(rollbacks);
  });

  // Kills: the sequence guard.
  it("a superseded failure while a newer flip is pending restores nothing", async () => {
    holdWrites();
    const { hook, cached } = setup(DEFAULT_SETTINGS);
    const onRollback = vi.fn();
    const onFailed = vi.fn();
    for (const next of ["light", "dark", "slate"] as const)
      act(() => {
        hook.result.current.theme(next, { onRollback, onFailed });
      });
    await waitFor(() => expect(held).toHaveLength(3));
    await settleNext(true);
    await settleNext(false);
    expect(cached()?.theme).toBe("slate");
    expect(toastError).not.toHaveBeenCalled();
    expect(onRollback).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
    await settleNext(true);
    expect(cached()?.theme).toBe("slate");
  });

  // Kills: a toast ahead of the sequence guard.
  it("only the latest flip's failure toasts, once", async () => {
    holdWrites();
    const { hook } = setup(DEFAULT_SETTINGS);
    for (const next of ["light", "dark"] as const)
      act(() => {
        hook.result.current.theme(next);
      });
    await waitFor(() => expect(held).toHaveLength(2));
    await settleNext(false);
    expect(toastError).not.toHaveBeenCalled();
    await settleNext(false);
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});

describe("two fields in flight at once", () => {
  // Kills: a rollback that restores a whole snapshot.
  it("each failure restores its own field only", async () => {
    holdWrites();
    const { hook, cached } = setup(DEFAULT_SETTINGS);
    act(() => {
      hook.result.current.theme("dark");
    });
    act(() => {
      hook.result.current.tree("tree");
    });
    await waitFor(() => expect(held).toHaveLength(2));
    await settleNext(false);
    expect(cached()?.theme).toBe("system");
    expect(cached()?.fileListViewMode).toBe("tree");
    await settleNext(false);
    expect(cached()?.theme).toBe("system");
    expect(cached()?.fileListViewMode).toBe("list");
  });

  it.each([
    ["the tree write fails first", [0, 1]],
    ["the theme write fails first", [1, 0]],
  ] as const)(
    "a theme change and a tree flip both refused: %s",
    async (_, order) => {
      holdWrites();
      const { client, hook, observe, follow, cached } = setup(DEFAULT_SETTINGS);
      observe();
      follow();
      const before = reads();
      act(() => {
        hook.result.current.toggle();
      });
      act(() => {
        hook.result.current.applyTheme(
          client.getQueryData<AppSettings>(
            settingsKeys.settings,
          ) as AppSettings,
          "dark",
        );
      });
      await waitFor(() => expect(held).toHaveLength(2));
      expect(docTheme()).toBe("dark");
      const writes = [...held];
      held = [];
      await settle(writes[order[0]], false);
      // Kills: a re-read while the other flip is in flight, which would land
      // disk's value over that flip's patch.
      expect(reads()).toBe(before);
      expect(cached()?.theme).toBe(order[0] === 0 ? "dark" : "system");
      expect(cached()?.fileListViewMode).toBe(order[0] === 0 ? "list" : "tree");
      await settle(writes[order[1]], false);
      expect(cached()?.theme).toBe("system");
      expect(cached()?.fileListViewMode).toBe("list");
      expect(onDisk().theme).toBe("system");
      expect(onDisk().fileListViewMode).toBe("list");
      expect(docTheme()).toBe("not dark");
      await waitFor(() => expect(reads()).toBe(before + 1));
    },
  );

  it("a theme failure that finds the settled theme cached leaves the document on it", async () => {
    holdWrites();
    const { client, hook, follow } = setup(DEFAULT_SETTINGS);
    follow();
    act(() => {
      hook.result.current.applyTheme(
        client.getQueryData<AppSettings>(settingsKeys.settings) as AppSettings,
        "dark",
      );
    });
    await waitFor(() => expect(held).toHaveLength(1));
    expect(docTheme()).toBe("dark");
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, theme: "system" },
      );
    });
    await waitFor(() => expect(docTheme()).toBe("not dark"));
    await settleNext(false);
    expect(docTheme()).toBe("not dark");
  });
});

describe("the root theme follower", () => {
  // Kills: a follower that applies nothing (or isn't mounted).
  it("applies a theme a re-read lands in the cache", async () => {
    const { client, follow } = setup(DEFAULT_SETTINGS);
    follow();
    expect(docTheme()).toBe("not dark");
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, theme: "slate" },
      );
    });
    await waitFor(() => expect(docTheme()).toBe("slate"));
  });

  it("applies a flip before its write settles", async () => {
    holdWrites();
    const { client, hook, follow } = setup(DEFAULT_SETTINGS);
    follow();
    act(() => {
      hook.result.current.applyTheme(
        client.getQueryData<AppSettings>(settingsKeys.settings) as AppSettings,
        "dark",
      );
    });
    await waitFor(() => expect(docTheme()).toBe("dark"));
    expect(held).toHaveLength(1);
  });

  // Kills: a flip that leaves the document to the follower, which waits for
  // react-query's batched notification, so a frame can paint the old theme.
  it("a flip applies the theme before its call returns, ahead of the batched re-render", () => {
    holdWrites();
    const { client, hook } = setup(DEFAULT_SETTINGS);
    let seen: string | undefined;
    act(() => {
      hook.result.current.applyTheme(
        client.getQueryData<AppSettings>(settingsKeys.settings) as AppSettings,
        "dark",
      );
      seen = docTheme();
    });
    expect(seen).toBe("dark");
  });

  it("applies a failed flip's restore", async () => {
    holdWrites();
    disk.state.settings = { ...onDisk(), theme: "slate" };
    const { hook, follow } = setup({ ...DEFAULT_SETTINGS, theme: "slate" });
    follow();
    await waitFor(() => expect(docTheme()).toBe("slate"));
    act(() => {
      hook.result.current.theme("dark");
    });
    await waitFor(() => expect(docTheme()).toBe("dark"));
    // The failure's re-read never lands, so slate comes back by the restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await settleNext(false);
    await waitFor(() => expect(docTheme()).toBe("slate"));
  });
});

describe("a failure after an older success", () => {
  it("restores disk's value, then one owed re-read lands the healed disk", async () => {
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
    // The owed re-read is held, so the restore is seen on its own first.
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
});

describe("a failed latest flip re-reads settings", () => {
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

  // Kills: a failure that restores the settled value and stops there.
  it("lands disk's tree after a read confirmed the failed flip's value", async () => {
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
    await waitFor(() => expect(reads()).toBe(before + 1));
    await waitFor(() => expect(cached()?.fileListViewMode).toBe("tree"));
    expect(onDisk().fileListViewMode).toBe("tree");
  });

  it("lands disk's slate after two overlapping flips both fail", async () => {
    holdWrites();
    const { client, hook, observe, follow, cached } = setup(DEFAULT_SETTINGS);
    observe();
    follow();
    act(() => {
      hook.result.current.theme("light");
    });
    await waitFor(() => expect(held).toHaveLength(1));
    await otherWindowWrites(client, { theme: "slate" });
    expect(cached()?.theme).toBe("slate");
    act(() => {
      hook.result.current.theme("dark");
    });
    await waitFor(() => expect(held).toHaveLength(2));
    await settleNext(false);
    await settleNext(false);
    await waitFor(() => expect(cached()?.theme).toBe("slate"));
    await waitFor(() => expect(docTheme()).toBe("slate"));
    expect(onDisk().theme).toBe("slate");
  });
});

describe("the failure callbacks", () => {
  it("a failure that finds the settled value cached restores nothing and still reports", async () => {
    holdWrites();
    const { client, hook, cached, writes } = setup(DEFAULT_SETTINGS);
    const onRollback = vi.fn();
    const onFailed = vi.fn();
    act(() => {
      hook.result.current.theme("light", { onRollback, onFailed });
    });
    await waitFor(() => expect(held).toHaveLength(1));
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, theme: "system" },
      );
    });
    const before = cached();
    const written = writes();
    await settleNext(false);
    expect(onRollback).not.toHaveBeenCalled();
    expect(writes()).toBe(written);
    expect(cached()).toBe(before);
    expect(onFailed).toHaveBeenCalledWith("system");
  });

  // Kills: a restore ahead of onRollback.
  it("onRollback runs with the restored value while the failed one is still cached", async () => {
    holdWrites();
    const { hook, cached } = setup(DEFAULT_SETTINGS);
    const seen: unknown[] = [];
    act(() => {
      hook.result.current.theme("light", {
        onRollback: (restored) => seen.push([restored, cached()?.theme]),
      });
    });
    await waitFor(() => expect(held).toHaveLength(1));
    await settleNext(false);
    expect(seen).toEqual([["system", "light"]]);
    expect(cached()?.theme).toBe("system");
  });

  // Kills: a restore guarded only on the cache differing from the settled value.
  it("a value a re-read landed stays through the failure", async () => {
    holdWrites();
    const { client, hook, cached } = setup({
      ...DEFAULT_SETTINGS,
      theme: "light",
    });
    const onRollback = vi.fn();
    const onFailed = vi.fn();
    act(() => {
      hook.result.current.theme("slate", { onRollback, onFailed });
    });
    await waitFor(() => expect(held).toHaveLength(1));
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, theme: "dark" },
      );
    });
    await settleNext(false);
    expect(cached()?.theme).toBe("dark");
    expect(onRollback).not.toHaveBeenCalled();
    expect(onFailed).toHaveBeenCalledWith("dark");
  });

  it("an A-B-A burst whose latest flip fails over the settled value restores nothing", async () => {
    holdWrites();
    const { hook, cached, writes } = setup(DEFAULT_SETTINGS);
    const onRollback = vi.fn();
    const onFailed = vi.fn();
    for (const next of ["light", "system"] as const)
      act(() => {
        hook.result.current.theme(next, { onRollback, onFailed });
      });
    await waitFor(() => expect(held).toHaveLength(2));
    const before = cached();
    const written = writes();
    await settleNext(false);
    await settleNext(false);
    expect(writes()).toBe(written);
    expect(cached()).toBe(before);
    expect(cached()?.theme).toBe("system");
    expect(onRollback).not.toHaveBeenCalled();
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onFailed).toHaveBeenCalledWith("system");
  });
});

describe("guards", () => {
  it("an empty cache or an equal value writes nothing", async () => {
    const empty = setup(undefined);
    let wrote: boolean | undefined;
    act(() => {
      wrote = empty.hook.result.current.theme("dark");
    });
    expect(wrote).toBe(false);
    expect(empty.cached()).toBeUndefined();
    const loaded = setup(DEFAULT_SETTINGS);
    const before = loaded.cached();
    const written = loaded.writes();
    act(() => {
      wrote = loaded.hook.result.current.theme("system");
    });
    expect(wrote).toBe(false);
    expect(loaded.writes()).toBe(written);
    expect(loaded.cached()).toBe(before);
    await drain();
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  // Kills: a flip that leaves a settings read in flight to land over its patch.
  it("cancels a settings read in flight before patching", async () => {
    holdWrites();
    const { client, hook, observe, cached } = setup(DEFAULT_SETTINGS);
    observe();
    let releaseRead: () => void = () => undefined;
    vi.mocked(loadSettings).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          const old = healLoadedSettings(onDisk());
          releaseRead = () => resolve(old);
        }),
    );
    act(() => {
      void client.refetchQueries({ queryKey: settingsKeys.settings });
    });
    await waitFor(() =>
      expect(client.isFetching({ queryKey: settingsKeys.settings })).toBe(1),
    );
    let wrote: boolean | undefined;
    act(() => {
      wrote = hook.result.current.theme("dark");
    });
    expect(wrote).toBe(true);
    await act(async () => {
      releaseRead();
    });
    await drain();
    expect(cached()?.theme).toBe("dark");
    await waitFor(() => expect(held).toHaveLength(1));
  });

  it("a flip pending on one client leaves another client's settled value alone", async () => {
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
const otherThan = (value: unknown) =>
  typeof value === "boolean" ? !value : `${String(value)}-optimistic`;

/** Disk's flip-owned fields, each off its default, so a re-pin from anything
 *  but disk lands a different value. */
const DISK_FLIPPED: Pick<AppSettings, FlipOwnedField> = {
  diffHideWhitespace: true,
  fileListViewMode: "tree",
  theme: "dark",
  commentComposerCollapsed: true,
  sidebarCollapsed: true,
  diffFileListCollapsed: true,
  diffViewMode: "split",
  changesViewMode: "tree",
};

describe("the merged save and the Settings draft", () => {
  it.each(FLIP_OWNED_FIELDS)(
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
        editHistoryOrder: "oldest-first",
      } as AppSettings;
      expect(snapshot[field]).not.toEqual(DISK_FLIPPED[field]);
      await save(snapshot);
      for (const f of FLIP_OWNED_FIELDS)
        expect(onDisk()[f]).toEqual(DISK_FLIPPED[f]);
      expect(onDisk().hideAi).toBe(true);
      expect(onDisk().editHistoryOrder).toBe("oldest-first");
    },
  );

  it.each(FLIP_OWNED_FIELDS)("the Settings draft carries no %s", (field) => {
    expect(Object.hasOwn(toDraft(DEFAULT_SETTINGS), field)).toBe(false);
  });
});
