// The sidebarTabs setting: outside the bulk settings form, and applied through
// a field-only patch whose failure restores only that field, and only while no
// newer apply has started.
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
  useApplySidebarTabs,
  useSidebarTabs,
} from "@/lib/settings/sidebar-tabs";
import type { SidebarTabs } from "@/lib/sidebar-tabs";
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

  it("reads the default until settings load", () => {
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise<never>(() => undefined),
    );
    const { result } = setup();
    expect(result.current.tabs).toEqual(["changes", "history", "pulls"]);
    act(() => result.current.apply(TAGS));
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("writes only the field, and nothing for an equal triple", async () => {
    const { client, result, cached } = setup();
    await waitFor(() => expect(cached()).toBeDefined());
    act(() => result.current.apply(["changes", "history", "pulls"]));
    expect(saveSettingsPatch).not.toHaveBeenCalled();
    const cancel = vi.spyOn(client, "cancelQueries");
    act(() => result.current.apply(TAGS));
    expect(cancel).toHaveBeenCalledWith({
      queryKey: settingsKeys.settings,
      exact: true,
    });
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
});
