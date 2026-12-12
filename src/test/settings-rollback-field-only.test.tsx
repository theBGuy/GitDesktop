// A failed Theme or composer-collapse write restores ONLY its own field onto
// the cache's latest value, so a settings change made meanwhile (a sidebar-tab
// pick) survives; and the latest-write guard still skips the restore once a
// newer change of the same field has started.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerCollapsed } from "@/features/conversations/useComposerCollapsed";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettingsMerged,
} from "@/lib/settings/api";
import { settingsKeys, useApplyTheme } from "@/lib/settings/queries";
import type { SidebarTabs } from "@/lib/sidebar-tabs";
import { commitTheme } from "@/lib/theme";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
  saveSettingsMerged: vi.fn(),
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
  vi.mocked(saveSettingsMerged).mockReset();
  vi.mocked(saveSettingsMerged).mockImplementation(async (s) => {
    stored = structuredClone(s);
    return structuredClone(s);
  });
});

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
  vi.mocked(saveSettingsMerged).mockImplementationOnce(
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
