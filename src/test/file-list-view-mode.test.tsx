// The file rails' shared list/tree setting: heal, the bulk form's omission,
// and the field-only toggle with its scoped rollback. The whole-snapshot case
// runs the REAL `saveSettingsMerged` over an in-memory settings.json.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toDraft } from "@/features/settings/settings-form";
import {
  type AppSettings,
  loadSettings,
  type SettingsPatch,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import {
  useFileListViewMode,
  useToggleFileListViewMode,
} from "@/lib/settings/file-list-view-mode";
import { DEFAULT_SETTINGS, healLoadedSettings } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { toastError } from "@/lib/toast";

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
  patch: SettingsPatch;
  resolve: () => void;
  reject: (e: Error) => void;
};
let held: Held[] = [];

function holdWrites() {
  vi.mocked(saveSettingsPatch).mockImplementation(
    (patch) =>
      new Promise((res, rej) => {
        held.push({
          patch,
          resolve: () =>
            res(
              healLoadedSettings({
                ...(disk.state.settings as AppSettings),
                ...patch,
              }),
            ),
          reject: rej,
        });
      }),
  );
}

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
      mode: useFileListViewMode(),
      toggle: useToggleFileListViewMode(),
    }),
    { wrapper },
  );
  const cachedMode = () =>
    client.getQueryData<AppSettings>(settingsKeys.settings)?.fileListViewMode;
  return { client, hook, cachedMode };
}

beforeEach(() => {
  held = [];
  disk.state.settings = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockImplementation(async () =>
    healLoadedSettings(disk.state.settings as AppSettings),
  );
  vi.mocked(toastError).mockClear();
  vi.mocked(saveSettingsMerged).mockClear();
  vi.mocked(saveSettingsPatch).mockReset();
});

// Every held write settles here.
afterEach(async () => {
  await act(async () => {
    for (const w of held.splice(0)) w.resolve();
  });
});

describe("fileListViewMode heal", () => {
  it.each([["grid"], [7], [null]])("heals a stored %j to list", (junk) => {
    const healed = healLoadedSettings({
      ...DEFAULT_SETTINGS,
      fileListViewMode: junk as unknown as AppSettings["fileListViewMode"],
    });
    expect(healed.fileListViewMode).toBe("list");
  });

  it("heals an absent field to list, and keeps tree", () => {
    const { fileListViewMode: _, ...absent } = DEFAULT_SETTINGS;
    expect(healLoadedSettings(absent).fileListViewMode).toBe("list");
    expect(DEFAULT_SETTINGS.fileListViewMode).toBe("list");
    expect(
      healLoadedSettings({ ...DEFAULT_SETTINGS, fileListViewMode: "tree" })
        .fileListViewMode,
    ).toBe("tree");
  });
});

describe("the bulk Settings form", () => {
  it("never carries the field, so Save never writes it", () => {
    const draft = toDraft({ ...DEFAULT_SETTINGS, fileListViewMode: "tree" });
    expect(Object.hasOwn(draft, "fileListViewMode")).toBe(false);
  });
});

describe("useToggleFileListViewMode", () => {
  it("reads list until the settings load, and does nothing on an empty cache", async () => {
    const { hook, client } = setup(undefined);
    expect(hook.result.current.mode).toBe("list");
    let wrote: unknown = "unset";
    act(() => {
      wrote = hook.result.current.toggle();
    });
    expect(wrote).toBeNull();
    // Before the mounted read fills the cache.
    expect(client.getQueryData(settingsKeys.settings)).toBeUndefined();
    // A mutation calls its writer only after awaiting onMutate.
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("patches the cache in the same task and writes only the field", async () => {
    holdWrites();
    const { hook, cachedMode } = setup(DEFAULT_SETTINGS);
    let wrote: unknown;
    act(() => {
      wrote = hook.result.current.toggle();
      // Same task: no await between the call and this read.
      expect(cachedMode()).toBe("tree");
    });
    expect(wrote).toBe("tree");
    // The re-render rides react-query's batched notify.
    await waitFor(() => expect(hook.result.current.mode).toBe("tree"));
    await waitFor(() => expect(held).toHaveLength(1));
    expect(held[0].patch).toEqual({ fileListViewMode: "tree" });
    expect(saveSettingsMerged).not.toHaveBeenCalled();
  });

  it("restores only its field on a rejection, and toasts", async () => {
    holdWrites();
    const { hook, client, cachedMode } = setup(DEFAULT_SETTINGS);
    act(() => {
      hook.result.current.toggle();
    });
    await waitFor(() => expect(held).toHaveLength(1));
    // A concurrent settings change the rollback must keep; it is on disk too,
    // so the failure's re-read keeps it as well.
    disk.state.settings = {
      ...(disk.state.settings as AppSettings),
      diffFileListCollapsed: true,
    };
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, diffFileListCollapsed: true },
      );
    });
    // The failure's re-read is held, so the cache read next is the restore's
    // own: a whole-snapshot restore would drop the concurrent change here.
    let landRead: (() => void) | undefined;
    vi.mocked(loadSettings).mockImplementation(
      () =>
        new Promise((res) => {
          landRead = () =>
            res(healLoadedSettings(disk.state.settings as AppSettings));
        }),
    );
    const reads = vi.mocked(loadSettings).mock.calls.length;
    const collapsed = () =>
      client.getQueryData<AppSettings>(settingsKeys.settings)
        ?.diffFileListCollapsed;
    await act(async () => {
      held.shift()?.reject(new Error("disk full"));
    });
    expect(vi.mocked(loadSettings).mock.calls.length).toBe(reads + 1);
    expect(cachedMode()).toBe("list");
    expect(collapsed()).toBe(true);
    expect(toastError).toHaveBeenCalledTimes(1);
    await act(async () => {
      landRead?.();
    });
    expect(cachedMode()).toBe("list");
    expect(collapsed()).toBe(true);
  });

  it("older flips' rejections after a newer flip change nothing", async () => {
    holdWrites();
    const { hook, cachedMode } = setup(DEFAULT_SETTINGS);
    for (let i = 0; i < 3; i++)
      act(() => {
        hook.result.current.toggle();
      });
    // Presses before a re-render each flip.
    expect(cachedMode()).toBe("tree");
    await waitFor(() => expect(held).toHaveLength(3));
    expect(held.map((w) => w.patch)).toEqual([
      { fileListViewMode: "tree" },
      { fileListViewMode: "list" },
      { fileListViewMode: "tree" },
    ]);
    // A superseded rejection neither toasts nor re-reads the settings.
    const reads = vi.mocked(loadSettings).mock.calls.length;
    await act(async () => {
      held.shift()?.reject(new Error("first"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(toastError).not.toHaveBeenCalled();
    expect(vi.mocked(loadSettings).mock.calls.length).toBe(reads);
    expect(cachedMode()).toBe("tree");
    await act(async () => {
      held.shift()?.reject(new Error("second"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(toastError).not.toHaveBeenCalled();
    expect(vi.mocked(loadSettings).mock.calls.length).toBe(reads);
    expect(cachedMode()).toBe("tree");
    await act(async () => {
      const last = held.shift();
      // The write lands on disk, where the success's re-read finds it.
      disk.state.settings = {
        ...(disk.state.settings as AppSettings),
        ...last?.patch,
      };
      last?.resolve();
    });
    expect(cachedMode()).toBe("tree");
  });

  it("a whole-snapshot save never persists a flip's optimistic value", async () => {
    holdWrites();
    const { hook, client, cachedMode } = setup(DEFAULT_SETTINGS);
    act(() => {
      hook.result.current.toggle();
    });
    await waitFor(() => expect(held).toHaveLength(1));
    const cached = client.getQueryData<AppSettings>(
      settingsKeys.settings,
    ) as AppSettings;
    expect(cached.fileListViewMode).toBe("tree");
    // The Settings Save bar is this shape of save.
    const save = realApi.saveSettingsMerged;
    if (save === undefined) throw new Error("real writer not captured");
    await act(async () => {
      await save({ ...cached, hideAi: true });
    });
    const landed = disk.state.settings as AppSettings;
    expect(landed.fileListViewMode).toBe("list");
    expect(landed.hideAi).toBe(true);
    // The failure's re-read never lands, so list comes back by the restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await act(async () => {
      held.shift()?.reject(new Error("patch failed"));
    });
    await waitFor(() => expect(cachedMode()).toBe("list"));
    expect((disk.state.settings as AppSettings).fileListViewMode).toBe("list");
  });
});
