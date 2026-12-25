// The image diffs' shared comparison view: heal, and the read, set and step
// hooks over the field-only settings writer. The merged save's re-pin and the
// bulk form's omission are pinned in settings-patch-owned-fields.test.tsx.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AppSettings,
  IMAGE_DIFF_VIEWS,
  loadSettings,
  type SettingsPatch,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS, healLoadedSettings } from "@/lib/settings/heal";
import {
  useImageDiffView,
  useSetImageDiffView,
  useStepImageDiffView,
} from "@/lib/settings/image-diff-view";
import { settingsKeys } from "@/lib/settings/queries";
import { toastError } from "@/lib/toast";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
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
let stored: AppSettings;

/** Holds every settings write until the test settles it. */
function holdWrites() {
  vi.mocked(saveSettingsPatch).mockImplementation(
    (patch) =>
      new Promise((res, rej) => {
        held.push({
          patch,
          resolve: () => {
            stored = { ...stored, ...patch } as AppSettings;
            res(healLoadedSettings(stored));
          },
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
      view: useImageDiffView(),
      other: useImageDiffView(),
      set: useSetImageDiffView(),
      step: useStepImageDiffView(),
    }),
    { wrapper },
  );
  const cachedSettings = () =>
    client.getQueryData<AppSettings>(settingsKeys.settings);
  return { client, hook, cachedSettings };
}

beforeEach(() => {
  held = [];
  stored = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockImplementation(async () =>
    healLoadedSettings(stored),
  );
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(toastError).mockClear();
});

// Every held write settles here.
afterEach(async () => {
  await act(async () => {
    for (const w of held.splice(0)) w.resolve();
  });
});

describe("imageDiffView heal", () => {
  it.each([["overlay"], [7], [null], [["swipe"]]])(
    "heals a stored %j to side by side",
    (junk) => {
      const healed = healLoadedSettings({
        ...DEFAULT_SETTINGS,
        imageDiffView: junk as unknown as AppSettings["imageDiffView"],
      });
      expect(healed.imageDiffView).toBe("side-by-side");
    },
  );

  it("heals an absent field to side by side", () => {
    const { imageDiffView: _, ...absent } = DEFAULT_SETTINGS;
    expect(healLoadedSettings(absent).imageDiffView).toBe("side-by-side");
    expect(DEFAULT_SETTINGS.imageDiffView).toBe("side-by-side");
  });

  it.each(IMAGE_DIFF_VIEWS)("keeps a stored %s", (view) => {
    expect(
      healLoadedSettings({ ...DEFAULT_SETTINGS, imageDiffView: view })
        .imageDiffView,
    ).toBe(view);
  });
});

describe("the image diff view hooks", () => {
  it("answer nothing and write nothing until the settings load", async () => {
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    const { hook, cachedSettings } = setup(undefined);
    expect(hook.result.current.view).toBeNull();
    let stepped: unknown = "unset";
    let wrote: unknown = "unset";
    act(() => {
      stepped = hook.result.current.step();
      wrote = hook.result.current.set("swipe");
    });
    expect(stepped).toBeNull();
    expect(wrote).toBe(false);
    expect(cachedSettings()).toBeUndefined();
    // A mutation calls its writer only after awaiting onMutate.
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("read the stored view once the settings load", async () => {
    stored = { ...stored, imageDiffView: "difference" };
    const { hook } = setup(undefined);
    await waitFor(() => expect(hook.result.current.view).toBe("difference"));
  });

  it("set writes only the field, and every reader follows", async () => {
    holdWrites();
    const { hook } = setup(DEFAULT_SETTINGS);
    let wrote: unknown;
    act(() => {
      wrote = hook.result.current.set("onion-skin");
    });
    expect(wrote).toBe(true);
    await waitFor(() => expect(hook.result.current.view).toBe("onion-skin"));
    expect(hook.result.current.other).toBe("onion-skin");
    await waitFor(() => expect(held).toHaveLength(1));
    expect(held[0].patch).toEqual({ imageDiffView: "onion-skin" });
  });

  it("set writes nothing for the view already stored", async () => {
    const { hook } = setup(DEFAULT_SETTINGS);
    let wrote: unknown;
    act(() => {
      wrote = hook.result.current.set("side-by-side");
    });
    expect(wrote).toBe(false);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("two steps before a re-render step twice", async () => {
    holdWrites();
    const { hook, cachedSettings } = setup(DEFAULT_SETTINGS);
    const stepped: unknown[] = [];
    act(() => {
      stepped.push(hook.result.current.step());
      stepped.push(hook.result.current.step());
    });
    expect(stepped).toEqual(["swipe", "onion-skin"]);
    expect(cachedSettings()?.imageDiffView).toBe("onion-skin");
    await waitFor(() => expect(held).toHaveLength(2));
    expect(held.map((w) => w.patch)).toEqual([
      { imageDiffView: "swipe" },
      { imageDiffView: "onion-skin" },
    ]);
  });

  it("steps back too, wrapping both ways", async () => {
    holdWrites();
    const { hook, cachedSettings } = setup(DEFAULT_SETTINGS);
    const stepped: unknown[] = [];
    act(() => {
      for (const by of [-1, -1, 1, 1] as const)
        stepped.push(hook.result.current.step(by));
    });
    expect(stepped).toEqual([
      "difference",
      "onion-skin",
      "difference",
      "side-by-side",
    ]);
    expect(cachedSettings()?.imageDiffView).toBe("side-by-side");
    await waitFor(() => expect(held).toHaveLength(4));
  });

  it("a step from an earlier render reads the current view, and wraps", async () => {
    holdWrites();
    const { hook } = setup(DEFAULT_SETTINGS);
    const first = hook.result.current.step;
    act(() => {
      hook.result.current.set("difference");
    });
    await waitFor(() => expect(hook.result.current.view).toBe("difference"));
    let stepped: unknown;
    act(() => {
      stepped = first();
    });
    expect(stepped).toBe("side-by-side");
    await waitFor(() => expect(held).toHaveLength(2));
  });

  it("a failed write restores only the view onto the latest settings", async () => {
    holdWrites();
    const { hook, client, cachedSettings } = setup(DEFAULT_SETTINGS);
    act(() => {
      hook.result.current.set("swipe");
    });
    await waitFor(() => expect(held).toHaveLength(1));
    // A concurrent settings change the restore must keep.
    act(() => {
      client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
        s === undefined ? s : { ...s, diffFileListCollapsed: true },
      );
    });
    await act(async () => {
      held.shift()?.reject(new Error("disk full"));
    });
    expect(cachedSettings()?.imageDiffView).toBe("side-by-side");
    expect(cachedSettings()?.diffFileListCollapsed).toBe(true);
    await waitFor(() => expect(hook.result.current.view).toBe("side-by-side"));
    expect(hook.result.current.other).toBe("side-by-side");
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});
