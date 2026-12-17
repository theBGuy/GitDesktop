// The sidebarTabs, sidebarTabPosition and sidebarTabNames settings: outside the
// bulk settings form, and applied through a field-only patch whose failure
// restores only that field. The sidebarTabs suite also pins overlapping writes:
// an older write's failure leaves a newer pick in place, pending or landed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { settingsFormOpts, toDraft } from "@/features/settings/settings-form";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import {
  useApplySidebarTabNames,
  useApplySidebarTabPosition,
  useApplySidebarTabs,
  useSidebarTabNames,
  useSidebarTabPosition,
  useSidebarTabs,
  useToggleSidebarTabPosition,
} from "@/lib/settings/sidebar-tabs";
import { pickSidebarTab, type SidebarTabs } from "@/lib/sidebar-tabs";
import { toastError } from "@/lib/toast";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));

vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

/** What disk holds; the patch writer merges into it. */
let stored: AppSettings;

beforeEach(() => {
  vi.mocked(toastError).mockReset();
  stored = { ...structuredClone(DEFAULT_SETTINGS) };
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...patch };
    return structuredClone(stored);
  });
});

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => ({ apply: useApplySidebarTabs(), tabs: useSidebarTabs() }),
    { wrapper },
  );
  const cached = () => client.getQueryData<AppSettings>(settingsKeys.settings);
  return { client, cached, ...hook };
}

const TAGS: SidebarTabs = ["compare", "tags", "tasks"];
const ISSUES: SidebarTabs = ["issues", "history", "pulls"];

describe("the sidebarTabs setting", () => {
  it("stays out of the bulk settings form", () => {
    expect("sidebarTabs" in toDraft(DEFAULT_SETTINGS)).toBe(false);
    expect("sidebarTabs" in settingsFormOpts.defaultValues).toBe(false);
  });

  it("reads the default until settings load", async () => {
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise<never>(() => undefined),
    );
    const { client, result } = setup();
    expect(result.current.tabs).toEqual(["changes", "history", "pulls"]);
    act(() => result.current.apply(TAGS));
    // A started mutation reaches its write only after its async start-up.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(client.isMutating()).toBe(0);
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("writes only the field, and nothing for an equal triple", async () => {
    const { client, result, cached } = setup();
    await waitFor(() => expect(cached()).toBeDefined());
    act(() => result.current.apply(["changes", "history", "pulls"]));
    expect(saveSettingsPatch).not.toHaveBeenCalled();
    // No cancel: a read already running may be another view's refresh; the
    // writer's hold puts the field back over whatever it lands.
    const cancel = vi.spyOn(client, "cancelQueries");
    act(() => result.current.apply(TAGS));
    expect(cancel).not.toHaveBeenCalled();
    expect(cached()?.sidebarTabs).toEqual(TAGS);
    await waitFor(() => expect(result.current.tabs).toEqual(TAGS));
    await waitFor(() =>
      expect(vi.mocked(saveSettingsPatch).mock.calls).toEqual([
        [{ sidebarTabs: TAGS }],
      ]),
    );
    await waitFor(() => expect(stored.sidebarTabs).toEqual(TAGS));
  });

  it("restores only its field on a rejected write", async () => {
    const { client, result, cached } = setup();
    await waitFor(() => expect(cached()).toBeDefined());
    vi.mocked(saveSettingsPatch).mockRejectedValueOnce(new Error("disk"));
    act(() => result.current.apply(TAGS));
    // Another field written between the pick and the rejection survives.
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, theme: "dark" },
      );
    });
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    await waitFor(() =>
      expect(cached()?.sidebarTabs).toEqual(["changes", "history", "pulls"]),
    );
    expect(cached()?.theme).toBe("dark");
  });

  it("keeps a newer pick when an older write rejects after it landed", async () => {
    const { result, cached } = setup();
    await waitFor(() => expect(cached()).toBeDefined());
    let rejectFirst: (e: Error) => void = () => undefined;
    vi.mocked(saveSettingsPatch).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    act(() => result.current.apply(TAGS));
    await waitFor(() => expect(saveSettingsPatch).toHaveBeenCalledTimes(1));
    act(() => result.current.apply(ISSUES));
    await waitFor(() => expect(stored.sidebarTabs).toEqual(ISSUES));
    act(() => rejectFirst(new Error("disk")));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(cached()?.sidebarTabs).toEqual(ISSUES);
  });

  it("keeps a newer pick when an older write rejects while the newer one is pending", async () => {
    const { result, cached } = setup();
    await waitFor(() => expect(cached()).toBeDefined());
    let rejectFirst: (e: Error) => void = () => undefined;
    let resolveSecond: () => void = () => undefined;
    vi.mocked(saveSettingsPatch)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        (patch) =>
          new Promise((resolve) => {
            resolveSecond = () => {
              stored = { ...stored, ...patch };
              resolve(structuredClone(stored));
            };
          }),
      );
    act(() => result.current.apply(TAGS));
    await waitFor(() => expect(saveSettingsPatch).toHaveBeenCalledTimes(1));
    act(() => result.current.apply(ISSUES));
    act(() => rejectFirst(new Error("disk")));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(cached()?.sidebarTabs).toEqual(ISSUES);
    await waitFor(() => expect(saveSettingsPatch).toHaveBeenCalledTimes(2));
    act(() => resolveSecond());
    await waitFor(() => expect(stored.sidebarTabs).toEqual(ISSUES));
    expect(cached()?.sidebarTabs).toEqual(ISSUES);
    expect(result.current.tabs).toEqual(ISSUES);
  });

  it("derives the next pick from a held write, not a read landing meanwhile", async () => {
    const { client, result, cached } = setup();
    await waitFor(() => expect(cached()).toBeDefined());
    // Held saves, landed in start order as the serialized settings chain does.
    const lands: (() => void)[] = [];
    const holding = (patch: Parameters<typeof saveSettingsPatch>[0]) =>
      new Promise<AppSettings>((resolve) => {
        lands.push(() => {
          stored = { ...stored, ...patch };
          resolve(structuredClone(stored));
        });
      });
    vi.mocked(saveSettingsPatch)
      .mockImplementationOnce(holding)
      .mockImplementationOnce(holding);
    const first = pickSidebarTab(result.current.tabs, 0, "issues");
    act(() => result.current.apply(first?.next as SidebarTabs));
    await waitFor(() => expect(saveSettingsPatch).toHaveBeenCalledTimes(1));
    // An unrelated invalidation reads disk's old triple while the write is held.
    const reads = vi.mocked(loadSettings).mock.calls.length;
    await act(async () => {
      await client.invalidateQueries({ queryKey: settingsKeys.settings });
      // A task for react-query's batched notify to render what the read left.
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(vi.mocked(loadSettings).mock.calls.length).toBeGreaterThan(reads);
    expect(result.current.tabs).toEqual(["issues", "history", "pulls"]);
    const second = pickSidebarTab(result.current.tabs, 1, "tasks");
    act(() => result.current.apply(second?.next as SidebarTabs));
    await waitFor(() => expect(lands).toHaveLength(2));
    await act(async () => lands[0]());
    await act(async () => lands[1]());
    await waitFor(() =>
      expect(stored.sidebarTabs).toEqual(["issues", "tasks", "pulls"]),
    );
    await waitFor(() =>
      expect(cached()?.sidebarTabs).toEqual(["issues", "tasks", "pulls"]),
    );
    expect(result.current.tabs).toEqual(["issues", "tasks", "pulls"]);
  });

  it("holds the saved triple, Agent included, while AI features are off", async () => {
    const SAVED: SidebarTabs = ["agent", "history", "pulls"];
    stored = { ...stored, hideAi: true, sidebarTabs: SAVED };
    const { client, result, cached } = setup();
    await waitFor(() => expect(result.current.tabs).toEqual(SAVED));
    vi.mocked(saveSettingsPatch).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    const pick = pickSidebarTab(result.current.tabs, 1, "tasks");
    act(() => result.current.apply(pick?.next as SidebarTabs));
    const reads = vi.mocked(loadSettings).mock.calls.length;
    await act(async () => {
      await client.invalidateQueries({ queryKey: settingsKeys.settings });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(vi.mocked(loadSettings).mock.calls.length).toBeGreaterThan(reads);
    expect(cached()?.sidebarTabs).toEqual(["agent", "tasks", "pulls"]);
    expect(result.current.tabs).toEqual(["agent", "tasks", "pulls"]);
  });

  it("restores disk's triple after two writes reject in order", async () => {
    const { result, cached } = setup();
    await waitFor(() => expect(cached()).toBeDefined());
    const rejects: ((e: Error) => void)[] = [];
    const rejecting = () =>
      new Promise<AppSettings>((_resolve, reject) => {
        rejects.push(reject);
      });
    vi.mocked(saveSettingsPatch)
      .mockImplementationOnce(rejecting)
      .mockImplementationOnce(rejecting);
    act(() => result.current.apply(TAGS));
    act(() => result.current.apply(ISSUES));
    await waitFor(() => expect(rejects).toHaveLength(2));
    await act(async () => rejects[0](new Error("disk")));
    expect(cached()?.sidebarTabs).toEqual(ISSUES);
    await act(async () => rejects[1](new Error("disk")));
    expect(cached()?.sidebarTabs).toEqual(["changes", "history", "pulls"]);
  });
});

function setupPlacement() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => ({
      position: useSidebarTabPosition(),
      names: useSidebarTabNames(),
      applyPosition: useApplySidebarTabPosition(),
      togglePosition: useToggleSidebarTabPosition(),
      applyNames: useApplySidebarTabNames(),
    }),
    { wrapper },
  );
  const cached = () => client.getQueryData<AppSettings>(settingsKeys.settings);
  return { client, cached, ...hook };
}

describe("the sidebarTabPosition and sidebarTabNames settings", () => {
  it.each(["sidebarTabPosition", "sidebarTabNames"])(
    "%s stays out of the bulk settings form",
    (field) => {
      expect(field in toDraft(DEFAULT_SETTINGS)).toBe(false);
      expect(field in settingsFormOpts.defaultValues).toBe(false);
    },
  );

  it("reads top with names until settings load", () => {
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise<never>(() => undefined),
    );
    const { result } = setupPlacement();
    expect(result.current.position).toBe("top");
    expect(result.current.names).toBe(true);
    expect(result.current.togglePosition()).toBeNull();
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("an older settings file with neither field reads top with names", async () => {
    const {
      sidebarTabPosition: _p,
      sidebarTabNames: _n,
      ...older
    } = DEFAULT_SETTINGS;
    stored = structuredClone(older) as AppSettings;
    const { result, cached } = setupPlacement();
    await waitFor(() => expect(cached()).toBeDefined());
    expect(result.current.position).toBe("top");
    expect(result.current.names).toBe(true);
  });

  it("each writes only its field, and nothing for an equal value", async () => {
    const { result, cached } = setupPlacement();
    await waitFor(() => expect(cached()).toBeDefined());
    act(() => result.current.applyPosition("top"));
    act(() => result.current.applyNames(true));
    expect(saveSettingsPatch).not.toHaveBeenCalled();
    act(() => result.current.applyPosition("side"));
    await waitFor(() => expect(result.current.position).toBe("side"));
    // A re-press of the selected position writes nothing.
    act(() => result.current.applyPosition("side"));
    act(() => result.current.applyNames(false));
    await waitFor(() => expect(result.current.names).toBe(false));
    await waitFor(() =>
      expect(vi.mocked(saveSettingsPatch).mock.calls).toEqual([
        [{ sidebarTabPosition: "side" }],
        [{ sidebarTabNames: false }],
      ]),
    );
    await waitFor(() => expect(stored.sidebarTabPosition).toBe("side"));
    expect(stored.sidebarTabNames).toBe(false);
  });

  it("the toggle flips the cached position through the same writer", async () => {
    const { result, cached } = setupPlacement();
    await waitFor(() => expect(cached()).toBeDefined());
    let written: string | null = null;
    act(() => {
      written = result.current.togglePosition();
    });
    expect(written).toBe("side");
    expect(cached()?.sidebarTabPosition).toBe("side");
    // Read from the cache at call time, so a second press flips back.
    act(() => {
      written = result.current.togglePosition();
    });
    expect(written).toBe("top");
    await waitFor(() =>
      expect(vi.mocked(saveSettingsPatch).mock.calls).toEqual([
        [{ sidebarTabPosition: "side" }],
        [{ sidebarTabPosition: "top" }],
      ]),
    );
    await waitFor(() => expect(stored.sidebarTabPosition).toBe("top"));
  });

  it("a rejected position write restores only the position", async () => {
    const { client, result, cached } = setupPlacement();
    await waitFor(() => expect(cached()).toBeDefined());
    vi.mocked(saveSettingsPatch).mockRejectedValueOnce(new Error("disk"));
    act(() => result.current.applyPosition("side"));
    expect(cached()?.sidebarTabPosition).toBe("side");
    // Another field written between the pick and the rejection survives.
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, theme: "dark", sidebarTabNames: false },
      );
    });
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    await waitFor(() => expect(cached()?.sidebarTabPosition).toBe("top"));
    expect(cached()?.theme).toBe("dark");
    expect(cached()?.sidebarTabNames).toBe(false);
    expect(result.current.position).toBe("top");
  });

  it("a rejected names write restores only the names option", async () => {
    const { client, result, cached } = setupPlacement();
    await waitFor(() => expect(cached()).toBeDefined());
    vi.mocked(saveSettingsPatch).mockRejectedValueOnce(new Error("disk"));
    act(() => result.current.applyNames(false));
    expect(cached()?.sidebarTabNames).toBe(false);
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined
          ? s
          : { ...s, theme: "dark", sidebarTabPosition: "side" },
      );
    });
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    await waitFor(() => expect(cached()?.sidebarTabNames).toBe(true));
    expect(cached()?.theme).toBe("dark");
    expect(cached()?.sidebarTabPosition).toBe("side");
    expect(result.current.names).toBe(true);
  });
});
