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
  "The settings file was empty or damaged, so GitDesktop is using its defaults. Automations, agent schedules, usage data, link previews and all AI features except agent sessions are paused until you've checked them.";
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

/** One window of the app: the notice, the toasts and the Settings screen. */
async function launch() {
  vi.resetModules();
  const { SettingsResetNotice } = await import(
    "@/features/settings/SettingsResetNotice"
  );
  const { SettingsScreen } = await import("@/features/settings/SettingsScreen");
  const { Toaster } = await import("@/components/ui/sonner");
  const { useUiStore } = await import("@/lib/stores/ui");
  const queries = await import("@/lib/settings/queries");
  const api = await import("@/lib/settings/api");
  const { settingsDoubt } = await import("@/lib/settings/trust");
  const { useSettingsFile } = await import("@/lib/settings/file-state");
  useUiStore.setState({ view: "welcome" });
  const recent: { add?: ReturnType<typeof queries.useAddRecentRepo> } = {};
  function Host() {
    queries.useSettings();
    const add = queries.useAddRecentRepo();
    recent.add = add;
    return useUiStore((s) => s.view) === "settings" ? <SettingsScreen /> : null;
  }
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <Host />
      <SettingsResetNotice />
      <Toaster closeButton />
    </QueryClientProvider>,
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
    user: userEvent.setup(),
    cached,
    doubt: () => settingsDoubt(cached()),
    file: useSettingsFile.getState,
    view: () => useUiStore.getState().view,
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
const press = async (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(within(await notice()).getByRole("button", { name }));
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
    await wait(700);
    expect(notices()).toHaveLength(1);
    await press(user, "Close toast");
    await gone();
    await goTo("welcome");
    await wait(400);
    expect(notices()).toHaveLength(0);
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
    await wait(600);
    expect(notices()).toHaveLength(1);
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
      await wait(700);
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
      failSaves("none");
      await press(user, "Keep defaults");
      await gone();
    },
  );

  it("names no button when another window took the mark away before the answer failed", async () => {
    put({}, { unchecked: true });
    const { user, api, doubt, openForm } = await launch();
    await user.click(await openForm());
    failSaves("keep");
    const stop = api.subscribeSettingsWritten(() => {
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
