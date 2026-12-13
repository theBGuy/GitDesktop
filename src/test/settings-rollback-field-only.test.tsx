// A failed Theme or composer-collapse write restores ONLY its own field onto
// the cache's latest value, so a settings change made meanwhile (a sidebar-tab
// pick) survives; the restore is the settled value, never an older optimistic
// one; a newer change of the same field is never rolled back; and no settings
// read that was running before a write settled puts an older value on screen.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerCollapsed } from "@/features/conversations/useComposerCollapsed";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  loadSettings,
  type SettingsPatch,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import {
  settingsKeys,
  useApplyTheme,
  useSaveSettings,
  useSettings,
  useSettingsFieldWriter,
} from "@/lib/settings/queries";
import type { SidebarTabs } from "@/lib/sidebar-tabs";
import { commitTheme } from "@/lib/theme";

// A Settings Save lands through the real merged writer over an in-memory
// settings.json the test copies `stored` into.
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
    saveSettingsPatch: vi.fn(),
    saveSettingsMerged: vi.fn(),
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
    reloadToleratingEmptyStore: async () => undefined,
  };
});
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: (_store: unknown, fn: () => Promise<unknown>) => fn(),
}));

vi.mock("@/lib/theme", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/theme")>()),
  commitTheme: vi.fn(),
}));

/** What disk holds. */
let stored: AppSettings;
const PICK: SidebarTabs = ["compare", "tags", "tasks"];

beforeEach(() => {
  stored = { ...structuredClone(DEFAULT_SETTINGS) };
  vi.mocked(commitTheme).mockReset();
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...structuredClone(patch) };
    return structuredClone(stored);
  });
});

/** A save the test settles by hand: `resolve` lands the patch on disk. Each
 *  settler first waits for the save to have started. */
function held() {
  let settle: {
    resolve: () => void;
    reject: (e: Error) => void;
  } | null = null;
  vi.mocked(saveSettingsPatch).mockImplementationOnce(
    (patch: SettingsPatch) =>
      new Promise((resolve, reject) => {
        settle = {
          resolve: () => {
            stored = { ...stored, ...structuredClone(patch) };
            resolve(structuredClone(stored));
          },
          reject,
        };
      }),
  );
  const started = async () => {
    await waitFor(() => expect(settle).not.toBeNull());
    return settle as unknown as NonNullable<typeof settle>;
  };
  return {
    resolve: async () => {
      const s = await started();
      await act(async () => s.resolve());
    },
    reject: async (e: Error) => {
      const s = await started();
      await act(async () => s.reject(e));
    },
  };
}

/** An unrelated settings read (another view's invalidation) that fetches
 *  disk while a write is held, then a task for react-query's batched notify
 *  to render what it left. */
async function readLands(c: QueryClient) {
  const reads = vi.mocked(loadSettings).mock.calls.length;
  await act(async () => {
    await c.invalidateQueries({ queryKey: settingsKeys.settings });
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(vi.mocked(loadSettings).mock.calls.length).toBeGreaterThan(reads);
}

function client() {
  const c = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  c.setQueryData(settingsKeys.settings, structuredClone(stored));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={c}>{children}</QueryClientProvider>
  );
  const cached = () => c.getQueryData<AppSettings>(settingsKeys.settings);
  return { c, wrapper, cached };
}

/** A save that waits for the test to reject it; the rejecter first waits for
 *  the save to have started. */
function deferredReject() {
  let reject: ((e: Error) => void) | null = null;
  vi.mocked(saveSettingsPatch).mockImplementationOnce(
    () =>
      new Promise((_resolve, r) => {
        reject = r;
      }),
  );
  return async (e: Error) => {
    await waitFor(() => expect(reject).not.toBeNull());
    await act(async () => reject?.(e));
  };
}

/** A save that stages its patch on disk at once, as the store's `set` does
 *  before the forced save; a rejection rolls disk back. */
function staged() {
  let settle: {
    resolve: () => void;
    reject: (e: Error) => void;
  } | null = null;
  vi.mocked(saveSettingsPatch).mockImplementationOnce(
    (patch: SettingsPatch) =>
      new Promise((resolve, reject) => {
        const before = structuredClone(stored);
        stored = { ...stored, ...structuredClone(patch) };
        settle = {
          resolve: () => resolve(structuredClone(stored)),
          reject: (e) => {
            stored = before;
            reject(e);
          },
        };
      }),
  );
  return {
    reject: async (e: Error) => {
      await waitFor(() => expect(settle).not.toBeNull());
      await act(async () => settle?.reject(e));
    },
  };
}

/** The next settings read, held: it captures disk when it starts and lands
 *  that capture when the test delivers it. */
function heldRead() {
  let deliver: (() => void) | null = null;
  vi.mocked(loadSettings).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        const captured = structuredClone(stored);
        deliver = () => resolve(captured);
      }),
  );
  return {
    started: () => deliver !== null,
    deliver: async () => {
      await waitFor(() => expect(deliver).not.toBeNull());
      await act(async () => {
        deliver?.();
        await new Promise((r) => setTimeout(r, 0));
      });
    },
  };
}

/** Another view's refresh: starts a read without waiting for it. */
function startRead(c: QueryClient) {
  act(() => {
    void c.invalidateQueries({ queryKey: settingsKeys.settings });
  });
}

/** A Settings Save through the real merged writer, its snapshot taken from
 *  the cache as the screen's is. */
async function settingsSave(
  save: (s: AppSettings) => Promise<AppSettings>,
  snapshot: AppSettings,
) {
  vi.mocked(saveSettingsMerged).mockImplementationOnce(async (next) => {
    const merged = realApi.saveSettingsMerged;
    if (merged === undefined)
      throw new Error("real merged writer not captured");
    disk.state.settings = structuredClone(stored);
    const committed = await merged(next);
    stored = structuredClone(disk.state.settings as AppSettings);
    return committed;
  });
  await act(async () => {
    await save({ ...snapshot, createPrsAsDraft: true });
    await new Promise((r) => setTimeout(r, 0));
  });
}

/** A sidebar-tab pick landing in the cache and on disk mid-write. */
function pickTabs(c: QueryClient) {
  stored = { ...stored, sidebarTabs: PICK };
  act(() => {
    c.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
      s === undefined ? s : { ...s, sidebarTabs: PICK },
    );
  });
}

describe("useApplyTheme's rollback", () => {
  it("restores only the theme, keeping a newer sidebar-tab pick", async () => {
    const { c, wrapper, cached } = client();
    const { result } = renderHook(() => useApplyTheme(), { wrapper });
    const reject = deferredReject();
    await act(async () => result.current(cached() as AppSettings, "dark"));
    expect(cached()?.theme).toBe("dark");
    pickTabs(c);
    await reject(new Error("disk"));
    await waitFor(() => expect(cached()?.theme).toBe("system"));
    expect(cached()?.sidebarTabs).toEqual(PICK);
    expect(vi.mocked(commitTheme).mock.lastCall).toEqual(["system"]);
  });

  it("keeps a newer theme when an older write rejects", async () => {
    const { wrapper, cached } = client();
    const { result } = renderHook(() => useApplyTheme(), { wrapper });
    const reject = deferredReject();
    await act(async () => result.current(cached() as AppSettings, "dark"));
    await act(async () => result.current(cached() as AppSettings, "light"));
    await waitFor(() => expect(stored.theme).toBe("light"));
    await reject(new Error("disk"));
    expect(cached()?.theme).toBe("light");
    expect(vi.mocked(commitTheme).mock.lastCall).toEqual(["light"]);
  });
});

describe("useComposerCollapsed's rollback", () => {
  it("restores only the collapse, keeping a newer sidebar-tab pick", async () => {
    const { c, wrapper, cached } = client();
    const onRollback = vi.fn();
    const { result } = renderHook(
      () => useComposerCollapsed(vi.fn(), vi.fn(), onRollback),
      { wrapper },
    );
    const reject = deferredReject();
    await act(async () => {
      result.current.setCollapsed(true);
    });
    expect(cached()?.commentComposerCollapsed).toBe(true);
    pickTabs(c);
    await reject(new Error("disk"));
    await waitFor(() => expect(cached()?.commentComposerCollapsed).toBe(false));
    expect(cached()?.sidebarTabs).toEqual(PICK);
    expect(onRollback).toHaveBeenCalledWith(false);
  });

  it("skips the restore once a newer collapse change started", async () => {
    const { c, wrapper, cached } = client();
    const onRollback = vi.fn();
    const { result } = renderHook(
      () => useComposerCollapsed(vi.fn(), vi.fn(), onRollback),
      { wrapper },
    );
    const reject = deferredReject();
    await act(async () => {
      result.current.setCollapsed(true);
    });
    // The hook reads the rendered settings, so the second call waits for them.
    await waitFor(() => expect(result.current.collapsed).toBe(true));
    await act(async () => {
      result.current.setCollapsed(false);
    });
    await waitFor(() => expect(stored.commentComposerCollapsed).toBe(false));
    // Only the first write is still pending, so no seed can land below.
    await waitFor(() => expect(c.isMutating()).toBe(1));
    const writes = vi.spyOn(c, "setQueryData");
    await reject(new Error("disk"));
    expect(onRollback).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(cached()?.commentComposerCollapsed).toBe(false);
  });
});

describe("useApplyTheme's pending value", () => {
  function themeHook() {
    const h = client();
    /** Every theme a render showed. */
    const seen: (string | undefined)[] = [];
    const hook = renderHook(
      () => {
        const theme = useSettings().data?.theme;
        seen.push(theme);
        return { apply: useApplyTheme(), theme };
      },
      { wrapper: h.wrapper },
    );
    return { ...h, ...hook, seen };
  }

  it("survives a read landing mid-write, then holds the written value", async () => {
    const { c, cached, result, seen } = themeHook();
    const write = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    await waitFor(() => expect(result.current.theme).toBe("dark"));
    await readLands(c);
    expect(cached()?.theme).toBe("dark");
    expect(result.current.theme).toBe("dark");
    await write.resolve();
    await waitFor(() => expect(stored.theme).toBe("dark"));
    expect(cached()?.theme).toBe("dark");
    expect(result.current.theme).toBe("dark");
    expect(seen.slice(seen.indexOf("dark"))).not.toContain("system");
  });

  it("restores disk's theme after two writes reject in start order", async () => {
    const { cached, result } = themeHook();
    const first = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    const second = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "light"),
    );
    await first.reject(new Error("disk"));
    expect(cached()?.theme).toBe("light");
    await second.reject(new Error("disk"));
    expect(cached()?.theme).toBe("system");
    expect(vi.mocked(commitTheme).mock.lastCall).toEqual(["system"]);
  });

  it("keeps a newer success when an older write rejects after it (an order only an unserialized save produces)", async () => {
    const { cached, result } = themeHook();
    const first = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    const second = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "slate"),
    );
    await second.resolve();
    await first.reject(new Error("disk"));
    expect(cached()?.theme).toBe("slate");
    expect(vi.mocked(commitTheme).mock.lastCall).toEqual(["slate"]);
  });

  it("restores the older success when the newer write rejects", async () => {
    const { cached, result } = themeHook();
    const first = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    const second = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "slate"),
    );
    await first.resolve();
    await second.reject(new Error("disk"));
    expect(stored.theme).toBe("dark");
    expect(cached()?.theme).toBe("dark");
    expect(vi.mocked(commitTheme).mock.lastCall).toEqual(["dark"]);
  });
});

describe("useComposerCollapsed's pending value", () => {
  function composerHook() {
    const h = client();
    const onRollback = vi.fn();
    /** Every collapse state a render showed. */
    const seen: boolean[] = [];
    const hook = renderHook(
      () => {
        const composer = useComposerCollapsed(vi.fn(), vi.fn(), onRollback);
        seen.push(composer.collapsed);
        return composer;
      },
      { wrapper: h.wrapper },
    );
    return { ...h, ...hook, onRollback, seen };
  }

  it("survives a read landing mid-write, then holds the written value", async () => {
    const { c, cached, result, seen } = composerHook();
    const write = held();
    await act(async () => {
      result.current.setCollapsed(true);
    });
    await waitFor(() => expect(result.current.collapsed).toBe(true));
    await readLands(c);
    expect(cached()?.commentComposerCollapsed).toBe(true);
    expect(result.current.collapsed).toBe(true);
    await write.resolve();
    await waitFor(() => expect(stored.commentComposerCollapsed).toBe(true));
    expect(cached()?.commentComposerCollapsed).toBe(true);
    expect(result.current.collapsed).toBe(true);
    expect(seen.slice(seen.indexOf(true))).not.toContain(false);
  });

  it("ends on disk's state with no rollback when a change and its undo both reject", async () => {
    const { cached, result, onRollback } = composerHook();
    const first = held();
    await act(async () => {
      result.current.setCollapsed(true);
    });
    const second = held();
    await act(async () => {
      result.current.setCollapsed(false);
    });
    await first.reject(new Error("disk"));
    expect(cached()?.commentComposerCollapsed).toBe(false);
    await second.reject(new Error("disk"));
    expect(cached()?.commentComposerCollapsed).toBe(false);
    expect(stored.commentComposerCollapsed).toBe(false);
    expect(onRollback).not.toHaveBeenCalled();
  });
});

describe("the field writer against the rest of the settings traffic", () => {
  /** Theme and composer-collapse writers over one client, plus a Settings
   *  Save, with every theme and collapse state a render showed. */
  function twoFields() {
    const h = client();
    const seen: (string | undefined)[] = [];
    const seenCollapsed: boolean[] = [];
    const hook = renderHook(
      () => {
        const theme = useSettings().data?.theme;
        seen.push(theme);
        const composer = useComposerCollapsed(vi.fn(), vi.fn(), vi.fn());
        seenCollapsed.push(composer.collapsed);
        return {
          apply: useApplyTheme(),
          composer,
          save: useSaveSettings().mutateAsync,
          theme,
        };
      },
      { wrapper: h.wrapper },
    );
    const lastTheme = () => vi.mocked(commitTheme).mock.lastCall?.[0];
    return { ...h, ...hook, seen, seenCollapsed, lastTheme };
  }

  it("keeps a failed theme off disk when a Settings Save lands while it is pending", async () => {
    const { cached, result, seen, lastTheme } = twoFields();
    const write = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    await waitFor(() => expect(result.current.theme).toBe("dark"));
    const beforeSave = seen.length;
    await settingsSave(result.current.save, cached() as AppSettings);
    expect(seen.length).toBeGreaterThan(beforeSave);
    expect(seen.slice(beforeSave)).not.toContain("system");
    expect(stored.createPrsAsDraft).toBe(true);
    expect(stored.theme).toBe("system");
    expect(cached()?.theme).toBe("dark");
    await write.reject(new Error("disk"));
    expect(stored.theme).toBe("system");
    expect(cached()?.theme).toBe("system");
    expect(cached()?.createPrsAsDraft).toBe(true);
    await waitFor(() => expect(result.current.theme).toBe("system"));
    expect(lastTheme()).toBe("system");
  });

  it("holds a success over a read that started before it while another field is pending", async () => {
    const { c, cached, result, seen, seenCollapsed, lastTheme } = twoFields();
    const dark = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    const collapse = held();
    await act(async () => {
      result.current.composer.setCollapsed(true);
    });
    // Captures System and an expanded composer.
    const read = heldRead();
    startRead(c);
    await waitFor(() => expect(read.started()).toBe(true));
    await dark.resolve();
    expect(stored.theme).toBe("dark");
    const beforeRead = seen.length;
    await read.deliver();
    expect(seen.slice(beforeRead)).not.toContain("system");
    expect(seenCollapsed.slice(beforeRead)).not.toContain(false);
    expect(cached()?.theme).toBe("dark");
    expect(cached()?.commentComposerCollapsed).toBe(true);
    expect(result.current.theme).toBe("dark");
    // The next write's rollback baseline is the success, not the old read.
    const light = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "light"),
    );
    await light.reject(new Error("disk"));
    await collapse.reject(new Error("disk"));
    expect(stored.theme).toBe("dark");
    expect(cached()?.theme).toBe("dark");
    expect(cached()?.commentComposerCollapsed).toBe(false);
    expect(result.current.theme).toBe("dark");
    expect(lastTheme()).toBe("dark");
  });

  it("keeps a rolled-back write off screen when a read captured it staged", async () => {
    const { c, cached, result, seen, lastTheme } = twoFields();
    // A superseded success in an earlier test can leave the seed's re-read
    // owed (module state), and paying it here would replace the held read.
    // A plain latest success clears that debt.
    await act(async () => {
      result.current.composer.setCollapsed(true);
    });
    await waitFor(() => expect(c.isMutating()).toBe(0));
    await waitFor(() => expect(c.isFetching()).toBe(0));
    const write = staged();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    await waitFor(() => expect(stored.theme).toBe("dark"));
    // Captures the staged Dark.
    const read = heldRead();
    startRead(c);
    await waitFor(() => expect(read.started()).toBe(true));
    const reads = vi.mocked(loadSettings).mock.calls.length;
    await write.reject(new Error("disk"));
    expect(stored.theme).toBe("system");
    expect(cached()?.theme).toBe("system");
    // The captured read is still the one in flight.
    expect(vi.mocked(loadSettings).mock.calls.length).toBe(reads);
    await waitFor(() => expect(result.current.theme).toBe("system"));
    const beforeRead = seen.length;
    // A read equal to the screen may render nothing; a stale one renders Dark.
    await read.deliver();
    expect(seen.slice(beforeRead)).not.toContain("dark");
    expect(cached()?.theme).toBe("system");
    expect(result.current.theme).toBe("system");
    expect(lastTheme()).toBe("system");
  });

  it("lands an unrelated refresh started before the write, even when the write fails", async () => {
    const { c, cached, result, seen, lastTheme } = twoFields();
    // A raw writer (a visibility probe) changed disk and started its refresh.
    stored = { ...stored, createPrsAsDraft: true };
    const read = heldRead();
    startRead(c);
    await waitFor(() => expect(read.started()).toBe(true));
    const write = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    await waitFor(() => expect(result.current.theme).toBe("dark"));
    const beforeRead = seen.length;
    await read.deliver();
    expect(seen.length).toBeGreaterThan(beforeRead);
    expect(seen.slice(beforeRead)).not.toContain("system");
    expect(cached()?.createPrsAsDraft).toBe(true);
    expect(cached()?.theme).toBe("dark");
    await write.reject(new Error("disk"));
    expect(cached()?.createPrsAsDraft).toBe(true);
    expect(cached()?.theme).toBe("system");
    expect(lastTheme()).toBe("system");
  });

  it("never puts an older pending write over a newer success when a read lands", async () => {
    const { c, cached, result, seen, lastTheme } = twoFields();
    const first = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    const second = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "slate"),
    );
    await second.resolve();
    await waitFor(() => expect(result.current.theme).toBe("slate"));
    const beforeRead = seen.length;
    await readLands(c);
    expect(seen.slice(beforeRead)).not.toContain("dark");
    expect(cached()?.theme).toBe("slate");
    expect(result.current.theme).toBe("slate");
    await first.reject(new Error("disk"));
    expect(cached()?.theme).toBe("slate");
    expect(lastTheme()).toBe("slate");
  });

  it("restores the theme's side effects when the settings query was removed", async () => {
    const { c, cached, result, unmount, lastTheme } = twoFields();
    const write = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    expect(lastTheme()).toBe("dark");
    unmount();
    act(() => c.removeQueries({ queryKey: settingsKeys.settings }));
    await write.reject(new Error("disk"));
    expect(lastTheme()).toBe("system");
    expect(
      c.getQueryCache().find({ queryKey: settingsKeys.settings }),
    ).toBeUndefined();
  });

  it("restores the theme's side effects when the settings query was reset", async () => {
    const { c, cached, result, lastTheme } = twoFields();
    const write = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    const read = heldRead();
    act(() => {
      void c.resetQueries({ queryKey: settingsKeys.settings });
    });
    await waitFor(() => expect(read.started()).toBe(true));
    expect(cached()).toBeUndefined();
    await write.reject(new Error("disk"));
    expect(lastTheme()).toBe("system");
    await read.deliver();
    expect(cached()?.theme).toBe("system");
    expect(result.current.theme).toBe("system");
  });
});

describe("the theme writer's settled value across settlements", () => {
  /** Through the serialized chain a write's patch lands before the next one
   *  starts, but its promise also waits for the re-read its seed started, so a
   *  newer write whose seed replaced that read can resolve first. */
  async function twoSuccessesThenAFailure(between?: (c: QueryClient) => void) {
    const h = client();
    const hook = renderHook(
      () => ({
        apply: useApplyTheme(),
        composer: useComposerCollapsed(vi.fn(), vi.fn(), vi.fn()),
        theme: useSettings().data?.theme,
      }),
      { wrapper: h.wrapper },
    );
    const { cached } = h;
    const { result } = hook;
    const first = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    const firstReread = heldRead();
    await first.resolve();
    await waitFor(() => expect(firstReread.started()).toBe(true));
    const second = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "light"),
    );
    const secondReread = heldRead();
    await second.resolve();
    await waitFor(() => expect(secondReread.started()).toBe(true));
    const third = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "slate"),
    );
    await secondReread.deliver();
    // Both successes resolved; the third write is still pending.
    await waitFor(() => expect(h.c.isMutating()).toBe(1));
    expect(cached()?.theme).toBe("slate");
    expect(result.current.theme).toBe("slate");
    between?.(h.c);
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(cached()?.theme).toBe("slate");
    expect(result.current.theme).toBe("slate");
    await third.reject(new Error("disk"));
    expect(stored.theme).toBe("light");
    expect(cached()?.theme).toBe("light");
    await waitFor(() => expect(result.current.theme).toBe("light"));
    expect(vi.mocked(commitTheme).mock.lastCall).toEqual(["light"]);
    return { ...h, result };
  }

  it("restores the newest success after two successes and a failure", async () => {
    await twoSuccessesThenAFailure();
  });

  it("does the same with a settings read between the settlements", async () => {
    await twoSuccessesThenAFailure((c) => {
      void c.invalidateQueries({ queryKey: settingsKeys.settings });
    });
  });

  it("does the same with another writer's seed between the settlements", async () => {
    await twoSuccessesThenAFailure((c) => {
      stored = { ...stored, commentComposerCollapsed: true };
      c.setQueryData(settingsKeys.settings, structuredClone(stored));
    });
  });
});

describe("the field hold's own bookkeeping", () => {
  it("puts back every field a landing read carried stale, three at once", async () => {
    const h = client();
    const { c, cached } = h;
    const { result } = renderHook(
      () => ({
        theme: useApplyTheme(),
        collapse: useSettingsFieldWriter("sidebarCollapsed"),
        composer: useComposerCollapsed(vi.fn(), vi.fn(), vi.fn()),
        tabs: useSettingsFieldWriter("sidebarTabs"),
      }),
      { wrapper: h.wrapper },
    );
    const theme = held();
    await act(async () =>
      result.current.theme(cached() as AppSettings, "dark"),
    );
    const collapse = held();
    await act(async () => {
      result.current.collapse(true);
    });
    const composer = held();
    await act(async () => {
      result.current.composer.setCollapsed(true);
    });
    // A newer write still pending keeps the seed's re-read from replacing the
    // read below when the three succeed.
    const tabs = held();
    await act(async () => {
      result.current.tabs(PICK);
    });
    const read = heldRead();
    startRead(c);
    await waitFor(() => expect(read.started()).toBe(true));
    await theme.resolve();
    await collapse.resolve();
    await composer.resolve();
    await waitFor(() => expect(c.isMutating()).toBe(1));
    // Carries the old value of all three.
    await read.deliver();
    expect(cached()?.theme).toBe("dark");
    expect(cached()?.sidebarCollapsed).toBe(true);
    expect(cached()?.commentComposerCollapsed).toBe(true);
    await tabs.resolve();
    expect(cached()?.sidebarTabs).toEqual(PICK);
  });

  it("stops listening when the settings query is removed under a held read", async () => {
    const { c, cached, result, unmount } = (() => {
      const h = client();
      const hook = renderHook(
        () => ({
          apply: useApplyTheme(),
          composer: useComposerCollapsed(vi.fn(), vi.fn(), vi.fn()),
        }),
        { wrapper: h.wrapper },
      );
      return { ...h, ...hook };
    })();
    // Clears a re-read an earlier test may have left owed (heal.ts module
    // state), which a failure would pay by replacing the held read.
    await act(async () => {
      result.current.composer.setCollapsed(true);
    });
    await waitFor(() => expect(c.isMutating()).toBe(0));
    await waitFor(() => expect(c.isFetching()).toBe(0));
    const write = held();
    await act(async () =>
      result.current.apply(cached() as AppSettings, "dark"),
    );
    const read = heldRead();
    startRead(c);
    await waitFor(() => expect(read.started()).toBe(true));
    // The failure settles with the read still running: the field stays held.
    await write.reject(new Error("disk"));
    expect(c.getQueryCache().hasListeners()).toBe(true);
    unmount();
    act(() => c.removeQueries({ queryKey: settingsKeys.settings }));
    expect(c.getQueryCache().hasListeners()).toBe(false);
    await read.deliver();
  });
});
