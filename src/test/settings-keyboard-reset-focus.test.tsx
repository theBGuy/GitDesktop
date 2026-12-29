import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import { formatBinding } from "@/lib/hotkeys/binding";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// A reset that returns the draft to clean unmounts the Save/Discard footer in
// the same commit, and the screen's footer-hide effect then sends lost focus to
// the rail. The Keyboard section's own landing has to claim focus first.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  // General, the panel Settings opens on, reads both.
  folderMenuStatus: vi.fn(async () => ({ state: "off", warning: null })),
  githubLinksStatus: vi.fn(async () => ({
    state: "off",
    handler: null,
    remedy: null,
    warning: null,
    note: null,
  })),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
vi.mock("@/lib/automations/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/automations/store")>();
  return {
    ...actual,
    loadAutomations: vi.fn(async () => actual.normalizeAutomations(undefined)),
  };
});

let stored: AppSettings;

/** Mirrors the app's view switch, so leaving Settings unmounts the screen. */
function Host() {
  const view = useUiStore((s) => s.view);
  return view === "settings" ? <SettingsScreen /> : null;
}

const UNSAVED = "You have unsaved changes";
const shortcut = (label: string) =>
  screen.getByRole("button", { name: new RegExp(`^Shortcut for ${label}:`) });
const reset = (label: string) =>
  screen.getByRole("button", { name: `Reset ${label} to default` });
const filterBox = () =>
  screen.getByRole("textbox", { name: "Filter shortcuts" });
const railKeyboard = () => screen.getByRole("button", { name: "Keyboard" });

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  stored = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  useUiStore.setState(useUiStore.getInitialState(), true);
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

/** Opens Settings → Keyboard and clears Go back, leaving the draft dirty. */
async function clearGoBack() {
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  act(() => useUiStore.getState().openSettings());
  await screen.findByText("Create pull requests as drafts");
  await user.click(railKeyboard());
  await user.click(shortcut("Go back"));
  await user.keyboard("{Backspace}");
  await screen.findByText(UNSAVED);
  return user;
}

describe("Settings → Keyboard reset focus under the footer", () => {
  it("a filtered-out row's reset lands in the filter, not on the rail", async () => {
    const user = await clearGoBack();
    await user.type(filterBox(), "unbound");
    await user.click(reset("Go back"));
    expect(screen.queryByText(UNSAVED)).toBeNull();
    expect(
      screen.queryByRole("button", { name: /^Shortcut for Go back:/ }),
    ).toBeNull();
    expect(document.activeElement).toBe(filterBox());
    expect(document.activeElement).not.toBe(railKeyboard());
  });

  it("a listed row's reset lands on its shortcut, showing the default", async () => {
    const user = await clearGoBack();
    await user.click(reset("Go back"));
    expect(screen.queryByText(UNSAVED)).toBeNull();
    expect(document.activeElement).toBe(shortcut("Go back"));
    expect(shortcut("Go back")).toHaveAccessibleName(
      `Shortcut for Go back: ${formatBinding("alt+left")}. Click to change.`,
    );
  });

  it("Reset all keeps focus on itself once the footer goes", async () => {
    const user = await clearGoBack();
    const btn = screen.getByRole("button", { name: "Reset all to defaults" });
    await user.click(btn);
    expect(screen.queryByText(UNSAVED)).toBeNull();
    expect(screen.getByRole("button", { name: "Reset all to defaults" })).toBe(
      btn,
    );
    expect(document.activeElement).toBe(btn);
    expect(btn).toHaveAttribute("aria-disabled", "true");
  });
});
