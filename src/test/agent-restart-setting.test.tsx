import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import {
  type AppSettings,
  loadSettings,
  saveSettingsMerged,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS, healLoadedSettings } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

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

/** What the file holds, healed on the way out as a load does. */
let stored: Record<string, unknown>;
const healed = (file: Record<string, unknown>) =>
  healLoadedSettings(file as Partial<AppSettings>);

beforeEach(() => {
  stored = { ...structuredClone(DEFAULT_SETTINGS) };
  delete stored.agentContinueAfterRestart;
  delete stored.agentTidyAfterDays;
  delete stored.agentFlaggedMessage;
  vi.mocked(loadSettings).mockImplementation(async () => healed(stored));
  vi.mocked(saveSettingsMerged)
    .mockReset()
    .mockImplementation(async (next) => {
      stored = { ...next };
      return healed(stored);
    });
  Element.prototype.scrollIntoView ??= () => undefined;
  useUiStore.setState(useUiStore.getInitialState(), true);
});

function openAiSettings() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <SettingsScreen />
    </QueryClientProvider>,
  );
  act(() => useUiStore.getState().openSettings("ai"));
}

const NAME = "Continue sessions after a restart";
const ON =
  "A session that was in the middle of a turn when GitDesktop closed can go on by itself at the next start, if that turn began in the last 24 hours and the agent had saved the conversation.";
const OFF =
  "A session that was in the middle of a turn when GitDesktop closed waits until you press Continue.";

it("Let agents ask other agents is on with nothing stored, and saves", async () => {
  const user = userEvent.setup();
  delete stored.letAgentsAskAgents;
  openAiSettings();
  const toggle = await screen.findByRole("switch", {
    name: "Let agents ask other agents",
  });
  await waitFor(() => expect(loadSettings).toHaveBeenCalled());
  expect(toggle).toBeChecked();
  expect(toggle).toHaveAccessibleDescription(
    "An agent can ask another one you have installed for a second opinion. The other one reads files, and its provider sees what it reads. You allow each start; at Edit with Auto or Never asks an agent can start one by itself.",
  );
  await user.click(toggle);
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(stored.letAgentsAskAgents).toBe(false));
});

describe("Continue sessions after a restart", () => {
  it("is on with nothing stored, and saves what the keyboard sets", async () => {
    const user = userEvent.setup();
    openAiSettings();
    const toggle = await screen.findByRole("switch", { name: NAME });
    await waitFor(() => expect(loadSettings).toHaveBeenCalled());
    expect(toggle).toBeChecked();
    expect(toggle).toHaveAccessibleDescription(ON);

    act(() => toggle.focus());
    await user.keyboard(" ");
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription(OFF);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(stored.agentContinueAfterRestart).toBe(false));
    await waitFor(() =>
      expect(screen.queryByText("You have unsaved changes")).toBeNull(),
    );

    await user.click(toggle);
    expect(toggle).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(stored.agentContinueAfterRestart).toBe(true));
  });

  it("is absent with AI hidden", async () => {
    stored.hideAi = true;
    openAiSettings();
    await screen.findByText("Create pull requests as drafts");
    expect(screen.queryByRole("switch", { name: NAME })).toBeNull();
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ["no key", {}, true],
    ["undefined", { agentContinueAfterRestart: undefined }, true],
    ["null", { agentContinueAfterRestart: null }, true],
    ["true", { agentContinueAfterRestart: true }, true],
    ["false", { agentContinueAfterRestart: false }, false],
    ["a string", { agentContinueAfterRestart: "yes" }, false],
    ["a number", { agentContinueAfterRestart: 1 }, false],
    ["an object", { agentContinueAfterRestart: {} }, false],
  ])("reads %s as the backend does", (_, file, on) => {
    expect(healed(file).agentContinueAfterRestart).toBe(on);
  });
});

describe("When Claude flags a message", () => {
  const FLAGGED = "When Claude flags a message";

  it("is Claude Code's own with nothing stored, and saves what the keyboard picks", async () => {
    const user = userEvent.setup();
    openAiSettings();
    const picker = await screen.findByRole("combobox", { name: FLAGGED });
    await waitFor(() => expect(loadSettings).toHaveBeenCalled());
    expect(picker).toHaveTextContent("Same as in Claude Code");
    expect(picker).toHaveAccessibleDescription(
      "Claude's safety check can stop a message. Claude then switches to another model, or asks you first. Your choice here counts in GitDesktop only and doesn't change Claude Code's own setting.",
    );
    const follows = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(
      follows(
        screen.getByRole("switch", { name: "Let agents ask other agents" }),
        picker,
      ),
    ).toBe(true);
    expect(
      follows(
        picker,
        screen.getByRole("combobox", {
          name: "Move finished sessions to Earlier",
        }),
      ),
    ).toBe(true);

    act(() => picker.focus());
    await user.keyboard("{Enter}");
    const options = await screen.findAllByRole("option");
    expect(options.map((one) => one.textContent)).toEqual([
      "Same as in Claude Code",
      "Ask each time",
      "Switch automatically",
    ]);
    await waitFor(() => expect(options[0]).toHaveFocus());
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(picker).toHaveTextContent("Ask each time"));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(stored.agentFlaggedMessage).toBe("ask"));
  });

  it("shows the stored choice, and the section's intro names the row", async () => {
    stored.agentFlaggedMessage = "switch";
    openAiSettings();
    const picker = await screen.findByRole("combobox", { name: FLAGGED });
    await waitFor(() =>
      expect(picker).toHaveTextContent("Switch automatically"),
    );
    expect(
      screen.getByText(
        "The agent and isolation new sessions start with, whether sessions continue after a restart, whether agents may ask each other, what happens when Claude flags a message, and when finished sessions move to Earlier.",
      ),
    ).toBeInTheDocument();
  });

  it("is absent with AI hidden", async () => {
    stored.hideAi = true;
    openAiSettings();
    await screen.findByText("Create pull requests as drafts");
    expect(screen.queryByRole("combobox", { name: FLAGGED })).toBeNull();
  });

  // The backend's reader (live/mcp_resolve.rs) is tested over the same values.
  it.each<[unknown, string]>([
    [undefined, "claude"],
    [null, "claude"],
    ["", "claude"],
    ["Ask", "claude"],
    [1, "claude"],
    [true, "claude"],
    ["other", "claude"],
    ["claude", "claude"],
    ["ask", "ask"],
    ["switch", "switch"],
  ])("reads %j as %s", (agentFlaggedMessage, choice) => {
    expect(healed({ agentFlaggedMessage }).agentFlaggedMessage).toBe(choice);
  });

  it("reads a file without the key as claude", () => {
    expect(healed({}).agentFlaggedMessage).toBe("claude");
  });
});

describe("Move finished sessions to Earlier", () => {
  const TIDY = "Move finished sessions to Earlier";
  const field = () => screen.findByRole("combobox", { name: TIDY });
  const save = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByRole("button", { name: "Save changes" }));

  it("is 7 days with nothing stored, and saves what the keyboard picks", async () => {
    const user = userEvent.setup();
    openAiSettings();
    const picker = await field();
    await waitFor(() => expect(loadSettings).toHaveBeenCalled());
    expect(picker).toHaveTextContent("After 7 days");
    expect(picker).toHaveAccessibleDescription(
      "A session you have read moves to Earlier when nothing has happened in it for this long. Pinned and unread sessions stay. Nothing is kept, discarded or deleted, and it comes back when something happens in it.",
    );
    const before = screen.getByRole("switch", { name: NAME });
    expect(
      before.compareDocumentPosition(picker) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    act(() => picker.focus());
    await user.keyboard("{Enter}");
    const options = await screen.findAllByRole("option");
    expect(options.map((one) => one.textContent)).toEqual([
      "After 1 day",
      "After 3 days",
      "After 7 days",
      "After 14 days",
      "After 30 days",
      "Never",
    ]);
    await waitFor(() => expect(options[2]).toHaveFocus());
    await user.keyboard("{End}{Enter}");
    await waitFor(() => expect(picker).toHaveTextContent("Never"));
    await save(user);
    await waitFor(() => expect(stored.agentTidyAfterDays).toBe(0));
  });

  it("is absent with AI hidden", async () => {
    stored.hideAi = true;
    openAiSettings();
    await screen.findByText("Create pull requests as drafts");
    expect(screen.queryByRole("combobox", { name: TIDY })).toBeNull();
  });

  it.each<[unknown, number]>([
    [undefined, 7],
    [null, 7],
    [2, 7],
    [-1, 7],
    [Number.NaN, 7],
    ["3", 7],
    [false, 7],
    ...[0, 1, 3, 7, 14, 30].map((days): [number, number] => [days, days]),
  ])("reads %s as %s", (agentTidyAfterDays, days) => {
    expect(healed({ agentTidyAfterDays }).agentTidyAfterDays).toBe(days);
  });
});
