// Settings read while another program held the file are defaults that stand in for the user's
// own, and no save puts them in the file.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AppSettings, DEFAULT_SETTINGS } from "@/lib/settings/api";
import { overStored } from "@/lib/settings/stand-in";
import { disk, putSettings } from "./fixtures/settings-disk";

vi.setConfig({ testTimeout: 60_000 });

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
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

const server = (id: string) => ({
  id,
  name: id,
  transport: "stdio",
  command: "npx",
});
/** What the user has set. */
const OWN = {
  ...DEFAULT_SETTINGS,
  agentIsolation: "container",
  aiIgnorePatterns: "secrets/**",
  mcpServers: [server("mine")],
  syntaxMap: { foo: "rust" },
  lastSeenVersion: "0.1.0",
} as unknown as AppSettings;
const saved = (): AppSettings => JSON.parse(disk.text ?? "").settings;

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const cached = () => client.getQueryData<AppSettings>(["settings"]);

/** The app right after its start, while something else has the file. */
async function launchHeld(own = OWN) {
  vi.resetModules();
  putSettings(own);
  disk.isLocked = true;
  const queries = await import("@/lib/settings/queries");
  const { isStandIn } = await import("@/lib/settings/stand-in");
  const { result } = renderHook(
    () => ({
      settings: queries.useSettings(),
      save: queries.useSaveSettings(),
    }),
    { wrapper },
  );
  await waitFor(() => expect(cached()).toBeDefined());
  expect(isStandIn(cached())).toBe(true);
  return { ...queries, isStandIn, result };
}
const letGo = () => {
  disk.isLocked = false;
};
/** So that no re-read of the page's own comes before the save. */
const letGoAtSave = () => {
  disk.isFreeForWrites = true;
};
const FIELDS = [
  "agentIsolation",
  "aiIgnorePatterns",
  "mcpServers",
  "syntaxMap",
  "lastSeenVersion",
  "createPrsAsDraft",
] as const;
/** The file has everything the user set, and the one change. */
const expectSaved = (change: Partial<AppSettings>) => {
  const now = saved();
  expect(FIELDS.map((name) => [name, now[name]])).toEqual(
    FIELDS.map((name) => [name, { ...OWN, ...change }[name]]),
  );
};

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  Object.assign(disk, {
    wait: null,
    isOpen: false,
    reads: 0,
    isFreeForWrites: false,
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => client.clear());

describe("a save built on them leaves the user's settings alone", () => {
  it("What's new, by itself", async () => {
    await launchHeld();
    letGoAtSave();
    const { WhatsNew } = await import("@/features/updates/WhatsNew");
    render(<WhatsNew />, { wrapper });
    await waitFor(() => expectSaved({ lastSeenVersion: "9.9.9" }));
  });

  it("a whole snapshot with one changed field", async () => {
    const { isStandIn, result } = await launchHeld();
    letGoAtSave();
    await act(() =>
      result.current.save.mutateAsync({
        ...(result.current.settings.data as AppSettings),
        createPrsAsDraft: true,
      }),
    );
    expectSaved({ createPrsAsDraft: true });
    expect(isStandIn(cached())).toBe(false);
    expect(cached()?.agentIsolation).toBe("container");
    // The default the snapshot brought along was no choice of a place.
    const { useSettingsFile } = await import("@/lib/settings/file-state");
    expect(useSettingsFile.getState().isLost).toBe(false);
  });

  it("what was added to an empty list or map joins the user's own", async () => {
    const { result } = await launchHeld();
    letGoAtSave();
    const added = server("new") as unknown as AppSettings["mcpServers"][number];
    await act(() =>
      result.current.save.mutateAsync({
        ...(result.current.settings.data as AppSettings),
        mcpServers: [added],
        syntaxMap: { bar: "go" },
      }),
    );
    expectSaved({
      mcpServers: [...OWN.mcpServers, added],
      syntaxMap: { foo: "rust", bar: "go" },
    });
  });

  it("refuses while the file is still held, and keeps it as it is", async () => {
    const { result } = await launchHeld();
    const before = disk.text;
    await act(async () => {
      await expect(
        result.current.save.mutateAsync({
          ...(result.current.settings.data as AppSettings),
          createPrsAsDraft: true,
        }),
      ).rejects.toMatch("os error 32");
    });
    expect(disk.text).toBe(before);
  });
});

describe("the Settings screen", () => {
  async function open() {
    const { SettingsScreen } = await import(
      "@/features/settings/SettingsScreen"
    );
    const { useUiStore } = await import("@/lib/stores/ui");
    act(() => useUiStore.setState({ view: "settings" }));
    const user = userEvent.setup();
    render(<SettingsScreen />, { wrapper });
    const drafts = await screen.findByRole("checkbox", {
      name: /^Create pull requests as drafts/,
    });
    return { user, drafts };
  }
  const isClean = () =>
    waitFor(() =>
      expect(screen.queryByText("You have unsaved changes")).toBeNull(),
    );

  it("saves only what was changed on them, then shows the user's own", async () => {
    await launchHeld();
    letGoAtSave();
    const { user, drafts } = await open();
    await user.click(drafts);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expectSaved({ createPrsAsDraft: true }));
    await isClean();
    expect(drafts).toBeChecked();
  });

  it("closes after a save that was asked for on the way out", async () => {
    await launchHeld();
    letGoAtSave();
    const { user, drafts } = await open();
    await user.click(drafts);
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(
      await screen.findByRole("button", { name: "Save and close" }),
    );
    const { useUiStore } = await import("@/lib/stores/ui");
    await waitFor(() =>
      expect(useUiStore.getState().view).not.toBe("settings"),
    );
    expectSaved({ createPrsAsDraft: true });
  });

  it("keeps an open change when the file can be read at last", async () => {
    const { isStandIn } = await launchHeld();
    const { user, drafts } = await open();
    await user.click(drafts);
    letGo();
    await waitFor(() => expect(isStandIn(cached())).toBe(false), {
      timeout: 8000,
    });
    expect(drafts).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expectSaved({ createPrsAsDraft: true }));
    await isClean();
  });

  const { sources } = DEFAULT_SETTINGS.notifications;
  const off = { inApp: false, os: false };
  /** Settings whose fields hold values of their own. */
  const NESTED = {
    ...OWN,
    notifications: {
      ...DEFAULT_SETTINGS.notifications,
      sources: { ...sources, prChecks: off },
      automationKinds: "failures",
    },
    ai: {
      ...DEFAULT_SETTINGS.ai,
      provider: "claude-cli",
      model: "opus",
      cliPath: "C:/claude.exe",
      ollamaBaseUrl: "http://box:11434",
    },
  } as AppSettings;
  const RECOVERIES: ["before" | "during"][] = [["before"], ["during"]];
  /** Changes something on the stand-in, then saves over the file that can be read again. */
  async function changeAndSave(
    when: "before" | "during",
    panel: string,
    change: (user: ReturnType<typeof userEvent.setup>) => Promise<void>,
  ) {
    const { isStandIn } = await launchHeld(NESTED);
    if (when === "during") letGoAtSave();
    const { user } = await open();
    await user.click(screen.getByRole("button", { name: panel }));
    await change(user);
    if (when === "before") {
      letGo();
      await waitFor(() => expect(isStandIn(cached())).toBe(false), {
        timeout: 8000,
      });
    }
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await isClean();
  }

  it.each(RECOVERIES)(
    "keeps the notifications that weren't touched: read again %s the save",
    async (when) => {
      await changeAndSave(when, "Notifications", async (user) => {
        for (const box of screen.getAllByRole("checkbox", {
          name: /^Agent tasks finish/,
        }))
          await user.click(box);
      });
      expect(saved().notifications).toEqual({
        ...NESTED.notifications,
        sources: { ...sources, prChecks: off, agents: off },
      });
    },
  );

  it.each(RECOVERIES)(
    "keeps a changed model with the provider it was picked for: read again %s the save",
    async (when) => {
      await changeAndSave(when, "AI", async (user) => {
        const model = document.getElementById("ai-model") as HTMLElement;
        await user.clear(model);
        await user.type(model, "claude-new{Escape}");
      });
      const { cliPath, ...ai } = NESTED.ai;
      expect(cliPath).toBeDefined();
      expect(saved().ai).toEqual({
        ...ai,
        provider: "anthropic",
        model: "claude-new",
      });
    },
  );

  it("has nothing to save when nothing was changed", async () => {
    const { isStandIn } = await launchHeld();
    await open();
    letGo();
    await waitFor(() => expect(isStandIn(cached())).toBe(false), {
      timeout: 8000,
    });
    await isClean();
  });
});

describe("values that belong together", () => {
  const theirs = {
    ...DEFAULT_SETTINGS,
    externalEditor: "C:/zed.exe",
    externalEditorName: "Zed",
    terminal: "custom",
    terminalPath: "C:/term.exe",
    terminalCommand: "tmux {path}",
    reviewAi: {
      ...DEFAULT_SETTINGS.reviewAi,
      cliRepoAware: true,
      ollamaBaseUrl: "http://box:11434",
      openaiCompatibleBaseUrl: "https://ai.example/v1",
    },
  } as AppSettings;
  const { reviewAi } = DEFAULT_SETTINGS;

  it.each<[string, Partial<AppSettings>, Partial<AppSettings>]>([
    [
      "a terminal without a path",
      { terminal: "wt", terminalPath: "" },
      { terminal: "wt", terminalPath: "", terminalCommand: "tmux {path}" },
    ],
    [
      "an editor and its name",
      { externalEditor: "C:/code.exe", externalEditorName: "" },
      { externalEditor: "C:/code.exe", externalEditorName: "" },
    ],
    [
      "a provider and the address it is on",
      { reviewAi: { ...reviewAi, provider: "openai-compatible", model: "m" } },
      {
        reviewAi: {
          ...theirs.reviewAi,
          provider: "openai-compatible",
          model: "m",
          openaiCompatibleBaseUrl: reviewAi.openaiCompatibleBaseUrl,
        },
      },
    ],
  ])("are taken together: %s", (_, changed, expected) => {
    expect(overStored(changed, theirs)).toEqual({ ...theirs, ...expected });
  });
});

describe("the page", () => {
  it.each([
    ["the user's own", OWN],
    ["ones that equal the defaults", DEFAULT_SETTINGS],
  ])("reads them again by itself, %s, and then no more", async (_, content) => {
    const { isStandIn, STAND_IN_REREAD_MS } = await launchHeld();
    putSettings(content);
    await waitFor(() => expect(isStandIn(cached())).toBe(false), {
      timeout: 8000,
    });
    expect(cached()?.agentIsolation).toBe(content.agentIsolation);
    const { reads } = disk;
    await act(
      () => new Promise((r) => setTimeout(r, STAND_IN_REREAD_MS + 500)),
    );
    expect(disk.reads).toBe(reads);
  });

  it("keeps the mark while a field is patched over it", async () => {
    const { isStandIn } = await launchHeld();
    act(() => {
      client.setQueryData(["settings"], { ...cached(), zoom: 1.5 });
    });
    expect(isStandIn(cached())).toBe(true);
    await act(() => client.refetchQueries({ queryKey: ["settings"] }));
    expect(isStandIn(cached())).toBe(true);
  });
});
