// The way out after the settings were lost: the notice, and a saved Settings form.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type AppSettings, DEFAULT_SETTINGS } from "@/lib/settings/api";
import { disk, putSettings, resetDisk, step } from "./fixtures/settings-disk";

vi.setConfig({ testTimeout: 60_000 });

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "9.9.9" }));
vi.mock("@/lib/automations/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/automations/store")>();
  return {
    ...actual,
    loadAutomations: async () => actual.normalizeAutomations(undefined),
  };
});

const TITLE = "Your settings were reset";
const TEXT =
  "The settings file was empty or damaged, so GitDesktop is using its defaults. Automations, agent schedules, usage data, link previews and AI features are paused until you've checked them. Agent sessions you start and the AI setup in Settings still work.";
const KEPT = "C:\\data\\settings.json.damaged";
const NOT_MARKED = /^Couldn't mark your settings as checked: /;
const put = (settings: Partial<AppSettings>, mark: object = {}) =>
  putSettings(
    JSON.stringify({ ...mark, settings: { ...DEFAULT_SETTINGS, ...settings } }),
  );
const onDisk = () => JSON.parse(disk.text ?? "null");
const saved = (): AppSettings => onDisk().settings;
const keeps = () => disk.writes.filter((one) => one === "delete unchecked");
const wait = (ms: number) =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
/** Waits as the app would. `act` holds back React's updates until it ends, and with them
 *  what sonner does after a toast's exit. */
const elapse = (ms: number) => {
  const end = performance.now() + ms;
  return waitFor(() => expect(performance.now()).toBeGreaterThan(end), {
    timeout: ms + 5000,
  });
};

/** Saves fail; with `keep`, only the one that takes the mark off. */
function failSaves(which: "all" | "keep" | "none") {
  Object.defineProperty(disk, "isSaveFailing", {
    configurable: true,
    get: () =>
      which === "all" ||
      (which === "keep" && disk.writes.at(-2) === "delete keptAt"),
    set: () => undefined,
  });
}

let client: QueryClient;
let leave = () => undefined as void;

/** One window of the app: the notice, the toasts and the Settings screen, laid out as in
 *  main.tsx, where the error screen replaces the app but not the toasts. */
async function launch(isStrict = false) {
  vi.resetModules();
  const { SettingsResetNotice } = await import(
    "@/features/settings/SettingsResetNotice"
  );
  const { SettingsScreen } = await import("@/features/settings/SettingsScreen");
  const { ErrorBoundary } = await import("@/components/ErrorBoundary");
  const { Toaster } = await import("@/components/ui/sonner");
  const { useUiStore } = await import("@/lib/stores/ui");
  const queries = await import("@/lib/settings/queries");
  const api = await import("@/lib/settings/api");
  const { settingsDoubt } = await import("@/lib/settings/trust");
  const { useSettingsFile } = await import("@/lib/settings/file-state");
  const { dispatchShortcut } = await import("@/lib/hotkeys/dispatch-shortcut");
  const { getAvailableSnapshot } = await import(
    "@/lib/hotkeys/handler-registry"
  );
  useUiStore.setState({ view: "welcome" });
  const recent: { add?: ReturnType<typeof queries.useAddRecentRepo> } = {};
  let crash = () => undefined as void;
  function Host() {
    const [isBroken, setIsBroken] = useState(false);
    crash = () => setIsBroken(true);
    if (isBroken) throw new Error("broken view");
    queries.useSettings();
    const add = queries.useAddRecentRepo();
    recent.add = add;
    return useUiStore((s) => s.view) === "settings" ? <SettingsScreen /> : null;
  }
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <ErrorBoundary>
        <Host />
        <SettingsResetNotice />
      </ErrorBoundary>
      <Toaster closeButton />
    </QueryClientProvider>,
    { reactStrictMode: isStrict },
  );
  leave = unmount;
  const cached = () => client.getQueryData<AppSettings>(["settings"]);
  await waitFor(() => expect(cached()).toBeDefined());
  const goTo = (view: "settings" | "welcome") =>
    act(async () => useUiStore.setState({ view }));
  return {
    api,
    recent,
    settingsDoubt,
    /** What the palette does with a row that was picked, and whether it lists it. */
    keepFromPalette: () => dispatchShortcut("keep-default-settings"),
    isInPalette: () => getAvailableSnapshot().has("keep-default-settings"),
    user: userEvent.setup(),
    cached,
    doubt: () => settingsDoubt(cached()),
    file: useSettingsFile.getState,
    view: () => useUiStore.getState().view,
    async breakDown() {
      // React reports the error a boundary caught.
      const report = vi.spyOn(console, "error").mockReturnValue();
      act(() => crash());
      report.mockRestore();
      await screen.findByText("broken view");
    },
    goTo,
    async openForm() {
      await goTo("settings");
      return screen.findByRole("checkbox", {
        name: /^Create pull requests as drafts/,
      });
    },
  };
}

const toasts = () => [
  ...document.querySelectorAll<HTMLElement>("[data-sonner-toast]"),
];
const notices = () =>
  toasts().filter((one) => one.textContent?.includes(TITLE));
const notice = async () => {
  await waitFor(() => expect(notices()).toHaveLength(1));
  return notices()[0];
};
const gone = () => waitFor(() => expect(notices()).toHaveLength(0));
/** One notice is there after `ms`, and sonner isn't taking it down. */
const oneStays = async (ms: number) => {
  await elapse(ms);
  await waitFor(() => expect(removals()).toEqual(["false"]));
};
const press = async (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(within(await notice()).getByRole("button", { name }));
/** Whether sonner is taking each notice down. Its element stays 200 ms longer. */
const removals = () => notices().map((one) => one.dataset.removed);
/** Frames of a busy machine: sonner takes two after a toast's exit to be done with its id. */
function slowFrames(ms: number) {
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) =>
    window.setTimeout(() => run(performance.now()), ms),
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) =>
    window.clearTimeout(id),
  );
}
const save = () => screen.getByRole("button", { name: "Save changes" });
const isClean = () =>
  waitFor(() =>
    expect(screen.queryByText("You have unsaved changes")).toBeNull(),
  );

// The first import of the Settings screen transforms most of the app.
beforeAll(async () => {
  await import("@/features/settings/SettingsScreen");
}, 180_000);
beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  // sonner captures the pointer that presses a toast.
  Element.prototype.setPointerCapture ??= () => undefined;
  resetDisk();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  // sonner outlives the window, with the toasts that were up.
  toast.dismiss();
  await wait(300);
  leave();
  client.clear();
  Object.defineProperty(disk, "isSaveFailing", {
    configurable: true,
    writable: true,
    value: false,
  });
});

describe("the notice", () => {
  it.each([
    [
      "a damaged file",
      "{",
      " The damaged file was kept as settings.json.damaged.",
    ],
    ["an empty file", "", ""],
    [
      "a file kept at a POSIX path",
      JSON.stringify({
        unchecked: true,
        keptAt: "/home/u/settings.json.damaged-2",
      }),
      " The damaged file was kept as settings.json.damaged-2.",
    ],
  ])("says what happened: %s", async (_, text, kept) => {
    putSettings(text);
    await launch();
    const shown = await notice();
    expect(shown.querySelector("[data-description]")?.textContent).toBe(
      `${TEXT}${kept}`,
    );
    expect(
      within(shown)
        .getAllByRole("button")
        .map((one) => one.textContent || one.ariaLabel),
    ).toEqual(["Close toast", "Keep defaults", "Check settings"]);
    expect(shown.closest("section")).toHaveAttribute("aria-live", "polite");
    expect(document.body).toHaveFocus();
  });

  it("isn't there for settings that couldn't be read, or are the user's", async () => {
    put({});
    disk.isLocked = true;
    const { doubt } = await launch();
    expect(doubt()).toBe("unreadable");
    expect(toasts()).toEqual([]);
    disk.isLocked = false;
    await waitFor(() => expect(doubt()).toBeNull(), { timeout: 8000 });
    expect(toasts()).toEqual([]);
  });

  it("stays while Settings is opened from it", async () => {
    put({}, { unchecked: true });
    const { user, view } = await launch();
    await press(user, "Check settings");
    await waitFor(() => expect(view()).toBe("settings"));
    expect(notices()).toHaveLength(1);
  });

  it("comes back on entering Settings only", async () => {
    put({}, { unchecked: true });
    const { user, goTo, api } = await launch();
    await press(user, "Close toast");
    await gone();
    await act(async () => void (await api.saveSettingsPatch({ zoom: 1.5 })));
    await act(() => client.refetchQueries());
    expect(notices()).toHaveLength(0);
    await goTo("settings");
    await press(user, "Close toast");
    // At once, while sonner still removes the first one.
    await goTo("welcome");
    await goTo("settings");
    await oneStays(700);
    await press(user, "Close toast");
    await gone();
    await goTo("welcome");
    await wait(400);
    expect(notices()).toHaveLength(0);
  });

  it.each(["entering Settings", "a save whose answer failed"])(
    "stays when %s brings it back while the closed one goes slowly",
    async (how) => {
      put({}, { unchecked: true });
      const { user, goTo, openForm } = await launch();
      const isSaved = how !== "entering Settings";
      let write = () => undefined as void;
      if (isSaved) {
        await user.click(await openForm());
        failSaves("keep");
        disk.wait = new Promise<void>((resolve) => {
          write = resolve;
        });
        fireEvent.click(save());
      }
      // Even a notice raised 300 ms after the close then comes between sonner's two frames.
      // Frames from 100 ms on hide the fault: raised before the first, it cancels the removal.
      slowFrames(75);
      await press(user, "Close toast");
      if (isSaved) {
        disk.wait = null;
        write();
        await screen.findByText(NOT_MARKED);
      } else await goTo("settings");
      await oneStays(1200);
    },
  );

  it("is still one after the closed one was closed again", async () => {
    put({}, { unchecked: true });
    const { goTo } = await launch();
    const close = within(await notice()).getByRole("button", {
      name: "Close toast",
    });
    fireEvent.click(close);
    await goTo("settings");
    fireEvent.click(close);
    await goTo("welcome");
    await goTo("settings");
    await oneStays(700);
  });

  it("comes with a loss right after an answer, and stays one", async () => {
    put({}, { unchecked: true });
    const { api, goTo } = await launch();
    await notice();
    const reread = () => act(async () => void (await api.readAgentIsolation()));
    slowFrames(200);
    put({});
    await reread();
    // Between the two frames of the answered one.
    await elapse(250);
    disk.memory = {};
    putSettings("[");
    await reread();
    await oneStays(1200);
    await goTo("settings");
    await oneStays(100);
  });

  it("closes no other toast when the answer comes while it goes", async () => {
    put({}, { unchecked: true });
    const { user, api, doubt } = await launch();
    await press(user, "Close toast");
    toast("Another one", { duration: Number.POSITIVE_INFINITY });
    put({});
    await act(async () => void (await api.readAgentIsolation()));
    await waitFor(() => expect(doubt()).toBeNull());
    await gone();
    await elapse(700);
    expect(toasts().map((one) => one.textContent)).toEqual(["Another one"]);
  });

  it.each(["is up", "was closed"])(
    "is there once after the error screen when it %s, and goes with the answer",
    async (when) => {
      put({}, { unchecked: true });
      const { user, api, breakDown } = await launch();
      await notice();
      if (when === "was closed") {
        await press(user, "Close toast");
        await gone();
      }
      await breakDown();
      expect(notices()).toHaveLength(when === "is up" ? 1 : 0);
      await user.click(screen.getByRole("button", { name: "Try again" }));
      await oneStays(700);
      put({});
      await act(async () => void (await api.readAgentIsolation()));
      await gone();
    },
  );

  it("goes after the error screen when it was answered there", async () => {
    put({}, { unchecked: true });
    const { user, doubt, breakDown } = await launch();
    await notice();
    await breakDown();
    await press(user, "Keep defaults");
    await waitFor(() => expect(doubt()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await gone();
    expect(keeps()).toHaveLength(1);
  });

  it("goes once the defaults are kept, and comes with another loss", async () => {
    putSettings("{");
    const { api, doubt, file } = await launch();
    expect(onDisk()).toMatchObject({ unchecked: true, keptAt: KEPT });
    const button = within(await notice()).getByRole("button", {
      name: "Keep defaults",
    });
    fireEvent.click(button);
    fireEvent.click(button);
    await gone();
    await waitFor(() => expect(doubt()).toBeNull());
    expect(file().isUnchecked).toBe(false);
    expect(keeps()).toHaveLength(1);
    expect(onDisk().unchecked).toBeUndefined();
    // Another window took the values out of memory, and the file is damaged again.
    disk.memory = {};
    putSettings("[");
    await act(async () => void (await api.readAgentIsolation()));
    await notice();
    expect(step.kept).toHaveProperty([`${KEPT}-2`]);
    await waitFor(() => expect(doubt()).toBe("unchecked"));
  });

  it("stays beside the error when the mark can't be taken off", async () => {
    put({}, { unchecked: true });
    const { user, doubt } = await launch();
    failSaves("keep");
    await press(user, "Keep defaults");
    expect(await screen.findByText(NOT_MARKED)).toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    expect(doubt()).toBe("unchecked");
    failSaves("none");
    await press(user, "Keep defaults");
    await gone();
    await waitFor(() => expect(doubt()).toBeNull());
  });

  it("has its answer in the palette for as long as it is owed, and gives it once", async () => {
    put({}, { unchecked: true });
    const { user, doubt, openForm, keepFromPalette, isInPalette } =
      await launch();
    // Closed, it still leaves the palette's way out, also over unsaved changes in Settings.
    await press(user, "Close toast");
    await gone();
    const box = await openForm();
    await user.click(box);
    expect(isInPalette()).toBe(true);
    act(() => {
      expect(keepFromPalette()).toBe(true);
      keepFromPalette();
    });
    await waitFor(() => expect(doubt()).toBeNull());
    await gone();
    expect(keeps()).toHaveLength(1);
    expect(isInPalette()).toBe(false);
    expect(keepFromPalette()).toBe(false);
    expect(box).toBeChecked();
    expect(screen.getByText("You have unsaved changes")).toBeInTheDocument();
  });

  it("isn't in the palette for settings that are the user's", async () => {
    put({});
    const { isInPalette, keepFromPalette } = await launch();
    expect(isInPalette()).toBe(false);
    expect(keepFromPalette()).toBe(false);
    expect(keeps()).toEqual([]);
  });

  it("goes with another window's answer", async () => {
    put({}, { unchecked: true });
    const { api, cached, doubt } = await launch();
    await notice();
    put({ zoom: 1.5 });
    await act(async () => void (await api.readAgentIsolation()));
    await gone();
    await waitFor(() => expect(doubt()).toBeNull());
    expect(cached()?.zoom).toBe(1.5);
  });
});

describe("a saved Settings form", () => {
  it("answers it once, and reads the settings again", async () => {
    put({}, { unchecked: true, keptAt: KEPT });
    const { user, doubt, openForm } = await launch();
    await notice();
    await user.click(await openForm());
    expect(keeps()).toEqual([]);
    await user.click(save());
    await gone();
    await waitFor(() => expect(doubt()).toBeNull());
    expect(keeps()).toHaveLength(1);
    expect(onDisk()).not.toHaveProperty("keptAt");
    expect(saved().createPrsAsDraft).toBe(true);
    // In the same visit, back to its default: the draft has lost its stamp too.
    await isClean();
    await user.click(await openForm());
    await user.click(save());
    await waitFor(() => expect(saved().createPrsAsDraft).toBe(false));
    expect(keeps()).toHaveLength(1);
  });

  it("answers nothing when the save fails, nor does a Discard", async () => {
    put({}, { unchecked: true });
    const { user, doubt, openForm } = await launch();
    await user.click(await openForm());
    failSaves("all");
    await user.click(save());
    expect(
      await screen.findByText(/^Couldn't save settings: /),
    ).toBeInTheDocument();
    failSaves("none");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    const { useConfirm } = await import("@/lib/stores/confirm");
    act(() => useConfirm.getState().request?.resolve(true, false));
    await isClean();
    expect(keeps()).toEqual([]);
    expect(doubt()).toBe("unchecked");
    expect(notices()).toHaveLength(1);
  });

  it("still counts as saved when the mark can't be taken off", async () => {
    put({}, { unchecked: true });
    const { user, doubt, openForm } = await launch();
    await user.click(await openForm());
    failSaves("keep");
    await user.click(save());
    expect(await screen.findByText(NOT_MARKED)).toBeInTheDocument();
    expect(
      screen.getByText(
        "Your settings were saved. Choose Keep defaults to try again.",
      ),
    ).toBeInTheDocument();
    expect(saved().createPrsAsDraft).toBe(true);
    expect(notices()).toHaveLength(1);
    expect(doubt()).toBe("unchecked");
    await isClean();
  });

  it.each([false, true])(
    "never has usage data on after it was turned off in it, a newer write pending: %s",
    async (isPending) => {
      put({ analyticsEnabled: true }, { unchecked: true });
      const { user, doubt, cached, openForm, recent, settingsDoubt } =
        await launch();
      await openForm();
      await user.click(
        screen.getByRole("checkbox", { name: /^Send anonymous usage data/ }),
      );
      const wasOn: unknown[] = [];
      const stop = client.getQueryCache().subscribe(() => {
        const now = cached();
        if (!settingsDoubt(now) && now?.analyticsEnabled) wasOn.push(now);
      });
      fireEvent.click(save());
      if (isPending)
        await act(async () => {
          await Promise.resolve();
          void recent.add?.mutateAsync({ path: "C:/repos/shop", name: "shop" });
        });
      await waitFor(() => expect(doubt()).toBeNull());
      await screen.findByText("Settings saved");
      stop();
      expect(wasOn).toEqual([]);
      expect(cached()?.analyticsEnabled).toBe(false);
      expect(saved().analyticsEnabled).toBe(false);
      if (isPending)
        await waitFor(() => expect(saved().recentRepos).toHaveLength(1));
    },
  );

  it("leaves a loss that only the save found for the user to answer", async () => {
    putSettings('{"settings":{"hideAi":true,"aiIgnorePatterns":"secr');
    disk.isLocked = true;
    const { user, doubt, openForm } = await launch();
    expect(doubt()).toBe("unreadable");
    const box = await openForm();
    await user.click(box);
    disk.isFreeForWrites = true;
    fireEvent.click(save());
    await screen.findByText("Settings saved");
    await oneStays(600);
    expect(doubt()).toBe("unchecked");
    expect(keeps()).toEqual([]);
    expect(onDisk()).toMatchObject({ unchecked: true, keptAt: KEPT });
    expect(saved().createPrsAsDraft).toBe(true);
    await isClean();
    expect(box).toBeChecked();
    // It is up now, so the next one answers it.
    await user.click(box);
    await user.click(save());
    await gone();
    await waitFor(() => expect(doubt()).toBeNull());
    expect(saved().createPrsAsDraft).toBe(false);
  });

  it.each(["is still up", "was closed long ago", "is just closing"])(
    "shows the error of a save whose mark stayed in front of a notice that %s",
    async (when) => {
      put({}, { unchecked: true });
      const { user, openForm } = await launch();
      await user.click(await openForm());
      const close = async () => press(user, "Close toast");
      if (when === "was closed long ago") {
        await close();
        await gone();
      }
      failSaves("keep");
      let write = () => undefined as void;
      disk.wait = new Promise<void>((resolve) => {
        write = resolve;
      });
      fireEvent.click(save());
      if (when === "is just closing") await close();
      const seen = new Set<string>();
      const watch = new MutationObserver(() => {
        for (const one of toasts()) seen.add(one.textContent ?? "");
      });
      watch.observe(document.body, { childList: true, subtree: true });
      disk.wait = null;
      write();
      await screen.findByText(
        "Your settings were saved. Choose Keep defaults to try again.",
      );
      await elapse(700);
      // A notice that was closed is out of the way by then.
      await waitFor(() => expect(toasts()).toHaveLength(2));
      watch.disconnect();
      expect([...seen].join()).not.toContain("Settings saved");
      const fromFront = toasts().sort(
        (a, b) => Number(a.dataset.index) - Number(b.dataset.index),
      );
      expect(fromFront.map((one) => one.dataset.front)).toEqual([
        "true",
        "false",
      ]);
      expect(fromFront[0]).toHaveTextContent(
        "Couldn't mark your settings as checked: ",
      );
      expect(fromFront[1]).toHaveTextContent(TITLE);
      expect(fromFront.map((one) => one.dataset.removed)).toEqual([
        "false",
        "false",
      ]);
      failSaves("none");
      await press(user, "Keep defaults");
      await gone();
    },
  );

  it.each([
    ["before", false],
    ["before", true],
    ["during", false],
    ["during", true],
  ] as const)(
    "tells an answer that failed %s the error screen once, in StrictMode: %s",
    async (when, isStrict) => {
      put({}, { unchecked: true });
      const { user, openForm, breakDown } = await launch(isStrict);
      const again = async () => {
        await user.click(screen.getByRole("button", { name: "Try again" }));
        await elapse(700);
      };
      await user.click(await openForm());
      failSaves("keep");
      let write = () => undefined as void;
      disk.wait = new Promise<void>((resolve) => {
        write = resolve;
      });
      fireEvent.click(save());
      if (when === "during") await breakDown();
      disk.wait = null;
      write();
      if (when === "during") {
        await waitFor(() => expect(saved().createPrsAsDraft).toBe(true));
        await elapse(700);
        expect(screen.queryByText(NOT_MARKED)).toBeNull();
        await again();
      }
      await screen.findByText(NOT_MARKED);
      await waitFor(() => expect(toasts()).toHaveLength(2));
      const fromFront = toasts().sort(
        (a, b) => Number(a.dataset.index) - Number(b.dataset.index),
      );
      expect(fromFront[0]).toHaveTextContent(
        "Couldn't mark your settings as checked: ",
      );
      expect(fromFront[1]).toHaveTextContent(TITLE);
      await user.click(
        within(fromFront[0]).getByRole("button", { name: "Close toast" }),
      );
      await waitFor(() => expect(screen.queryByText(NOT_MARKED)).toBeNull());
      await breakDown();
      await again();
      expect(screen.queryByText(NOT_MARKED)).toBeNull();
      await oneStays(0);
    },
  );

  it("tells no failure that the notice's own button made good on the error screen", async () => {
    put({}, { unchecked: true });
    const { user, doubt, openForm, breakDown } = await launch();
    await user.click(await openForm());
    failSaves("keep");
    let write = () => undefined as void;
    disk.wait = new Promise<void>((resolve) => {
      write = resolve;
    });
    fireEvent.click(save());
    await breakDown();
    disk.wait = null;
    write();
    await waitFor(() => expect(saved().createPrsAsDraft).toBe(true));
    await elapse(300);
    failSaves("none");
    await press(user, "Keep defaults");
    await waitFor(() => expect(doubt()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await elapse(700);
    expect(screen.queryByText(NOT_MARKED)).toBeNull();
    await gone();
  });

  it.each([
    "its button",
    "its button on the error screen",
    "the palette",
    "another save",
    "another window",
  ])("takes every error of an owed answer along with %s", async (how) => {
    put({}, { unchecked: true });
    const { user, api, doubt, openForm, breakDown, keepFromPalette } =
      await launch();
    const box = await openForm();
    await user.click(box);
    failSaves("keep");
    await user.click(save());
    await screen.findByText(NOT_MARKED);
    await isClean();
    await press(user, "Keep defaults");
    await waitFor(() =>
      expect(screen.getAllByText(NOT_MARKED)).toHaveLength(2),
    );
    // Only the form saved something.
    expect(screen.getAllByText(/^Your settings were saved/)).toHaveLength(1);
    toast("Another one", { duration: Number.POSITIVE_INFINITY });
    failSaves("none");
    if (how === "another save") {
      await user.click(box);
      await user.click(save());
    } else if (how === "the palette") act(() => void keepFromPalette());
    else if (how === "another window") {
      put({});
      await act(async () => void (await api.readAgentIsolation()));
    } else {
      if (how !== "its button") await breakDown();
      // The fourth toast from the front, which sonner lets no pointer reach.
      fireEvent.click(
        within(await notice()).getByRole("button", { name: "Keep defaults" }),
      );
    }
    // By themselves they go after eight seconds.
    await waitFor(() => expect(screen.queryByText(NOT_MARKED)).toBeNull(), {
      timeout: 4000,
    });
    await waitFor(() => expect(doubt()).toBeNull());
    expect(screen.getByText("Another one")).toBeInTheDocument();
  });

  it("answers nothing when another window did right after it wrote", async () => {
    put({}, { unchecked: true });
    const { user, api, doubt, openForm } = await launch();
    await user.click(await openForm());
    failSaves("keep");
    const stop = api.subscribeSettingsWritten(() => {
      stop();
      put({ createPrsAsDraft: true });
    });
    await user.click(save());
    await screen.findByText("Settings saved");
    await gone();
    expect(keeps()).toEqual([]);
    expect(screen.queryByText(NOT_MARKED)).toBeNull();
    expect(doubt()).toBeNull();
    await isClean();
  });

  it("names no button when another window took the mark away before the answer failed", async () => {
    put({}, { unchecked: true });
    const { user, doubt, openForm } = await launch();
    await user.click(await openForm());
    failSaves("keep");
    // The read after the save still finds the mark, and the answer's own doesn't.
    const stop = client.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      if (event.action.manual || !saved().createPrsAsDraft) return;
      stop();
      put({ createPrsAsDraft: true });
    });
    await user.click(save());
    expect(
      await screen.findByText("Your settings were saved."),
    ).toBeInTheDocument();
    expect(screen.getByText(NOT_MARKED)).toBeInTheDocument();
    await gone();
    await wait(400);
    expect(notices()).toHaveLength(0);
    expect(toasts()).toHaveLength(1);
    expect(doubt()).toBeNull();
    await isClean();
  });

  it("keeps a change back to the default after a Discard while the save wrote and a mark that stayed", async () => {
    put({}, { unchecked: true });
    const { user, doubt, openForm } = await launch();
    const box = await openForm();
    await user.click(box);
    failSaves("keep");
    let write = () => undefined as void;
    disk.wait = new Promise<void>((resolve) => {
      write = resolve;
    });
    fireEvent.click(save());
    await user.click(screen.getByRole("button", { name: "Discard" }));
    const { useConfirm } = await import("@/lib/stores/confirm");
    await act(async () => useConfirm.getState().request?.resolve(true, false));
    expect(box).not.toBeChecked();
    disk.wait = null;
    write();
    await screen.findByText(NOT_MARKED);
    await waitFor(() => expect(box).toBeChecked());
    failSaves("none");
    await user.click(box);
    await press(user, "Keep defaults");
    await waitFor(() => expect(doubt()).toBeNull());
    await wait(100);
    expect(box).not.toBeChecked();
    expect(screen.getByText("You have unsaved changes")).toBeInTheDocument();
  });

  it("keeps an open change back to the default when the notice is answered", async () => {
    // The file already holds a value of its own beside the mark.
    put({ createPrsAsDraft: true }, { unchecked: true });
    const { user, doubt, openForm } = await launch();
    const drafts = await openForm();
    expect(drafts).toBeChecked();
    await user.click(drafts);
    await press(user, "Keep defaults");
    await waitFor(() => expect(doubt()).toBeNull());
    expect(drafts).not.toBeChecked();
    expect(screen.getByText("You have unsaved changes")).toBeInTheDocument();
    await user.click(save());
    await waitFor(() => expect(saved().createPrsAsDraft).toBe(false));
  });

  it.each([
    [/^Create pull requests as drafts/, "createPrsAsDraft"],
    [/session/i, "recordReplay"],
  ] as const)(
    "keeps a change back to the default after a save whose mark stayed: %s",
    async (name, field) => {
      put({}, { unchecked: true });
      const { user, doubt, openForm } = await launch();
      await openForm();
      const box = screen.getByRole("checkbox", { name });
      await user.click(box);
      failSaves("keep");
      await user.click(save());
      await screen.findByText(NOT_MARKED);
      await isClean();
      expect(saved()[field]).toBe(true);
      failSaves("none");
      await user.click(box);
      await press(user, "Keep defaults");
      await waitFor(() => expect(doubt()).toBeNull());
      await wait(100);
      expect(box).not.toBeChecked();
      expect(screen.getByText("You have unsaved changes")).toBeInTheDocument();
      await user.click(save());
      await waitFor(() => expect(saved()[field]).toBe(false));
    },
  );

  it("leaves what it doesn't show as another window gave it, after a save whose mark stayed", async () => {
    put({}, { unchecked: true });
    const { user, openForm } = await launch();
    const box = await openForm();
    await user.click(box);
    failSaves("keep");
    await user.click(save());
    await screen.findByText(NOT_MARKED);
    await isClean();
    failSaves("none");
    await user.click(box);
    put({ createPrsAsDraft: true, defaultBranch: "trunk" });
    fireEvent.click(save());
    await waitFor(() => expect(saved().createPrsAsDraft).toBe(false));
    expect(saved().defaultBranch).toBe("trunk");
  });

  it.each([
    ["the lost settings", null, false],
    ["another window's settings", { aiIgnorePatterns: "secrets/**" }, false],
    // The page then draws the new settings before the save goes on.
    ["another window's, read slowly", { aiIgnorePatterns: "secrets/**" }, true],
    ["settings that couldn't be read", "locked", true],
  ] as const)(
    "keeps a change back to the default made while the save writes, over %s",
    async (_, now, isSlow) => {
      put({}, now === "locked" ? {} : { unchecked: true });
      disk.isLocked = now === "locked";
      const { user, doubt, openForm } = await launch();
      const box = await openForm();
      await user.click(box);
      if (now === "locked") put({ aiIgnorePatterns: "secrets/**" });
      else if (now) put(now);
      let write = () => undefined as void;
      disk.wait = new Promise<void>((resolve) => {
        write = resolve;
      });
      fireEvent.click(save());
      await wait(50);
      await user.click(box);
      disk.wait = null;
      if (isSlow)
        disk.onGet = () => new Promise((resolve) => setTimeout(resolve, 20));
      write();
      await screen.findByText("Settings saved");
      await waitFor(() => expect(doubt()).toBeNull());
      await wait(100);
      expect(saved().createPrsAsDraft).toBe(true);
      expect(box).not.toBeChecked();
      expect(screen.getByText("You have unsaved changes")).toBeInTheDocument();
      // That is the only difference: the rest of the form is what is stored.
      await user.click(box);
      await isClean();
      await user.click(box);
      await user.click(save());
      await waitFor(() => expect(saved().createPrsAsDraft).toBe(false));
      expect(saved().aiIgnorePatterns).toBe(now ? "secrets/**" : "");
      await isClean();
    },
  );

  it.each(["before", "during"])(
    "leaves what another window gave, read %s the save",
    async (when) => {
      put({}, { unchecked: true });
      const { user, api, doubt, openForm } = await launch();
      await user.click(await openForm());
      put({ aiIgnorePatterns: "secrets/**" });
      if (when === "before") {
        await act(async () => void (await api.readAgentIsolation()));
        await waitFor(() => expect(doubt()).toBeNull());
      }
      await user.click(save());
      await waitFor(() => expect(saved().createPrsAsDraft).toBe(true));
      expect(saved().aiIgnorePatterns).toBe("secrets/**");
      await waitFor(() => expect(doubt()).toBeNull());
      await isClean();
    },
  );
});
