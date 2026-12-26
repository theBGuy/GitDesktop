// The rows that say when hidden AI paused the automations. The defaults after a loss show AI,
// which is no flip of the user's. The history itself says why nothing runs.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AutomationHistoryDialogHost,
  useAutomationHistoryDialog,
} from "@/features/automations/AutomationHistoryDialog";
import { recordAutomationPauseMarker } from "@/lib/automations/history";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import type { SettingsDoubt } from "@/lib/settings/trust";
import { DOUBTS, settingsIn } from "./fixtures/settings-doubt";

vi.mock("@/lib/automations/history", async (original) => ({
  ...(await original<object>()),
  recordAutomationPauseMarker: vi.fn(async () => undefined),
  listAutomationHistory: async () => [],
}));
vi.mock("@/lib/automations/queries", async (original) => ({
  ...(await original<object>()),
  useAutomations: () => ({ data: undefined }),
}));
vi.mock("@/lib/git/queries", async (original) => ({
  ...(await original<object>()),
  useRepoIdentity: () => ({ data: "C:/shop" }),
}));
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<object>()),
  repoIdentity: async (path: string) => path,
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<object>()),
  loadSettings: vi.fn(),
}));

const rows = () =>
  vi
    .mocked(recordAutomationPauseMarker)
    .mock.calls.map(([isHidden]) => isHidden);

beforeEach(() => vi.clearAllMocks());
afterEach(() => act(() => useAutomationHistoryDialog.getState().close()));

async function draw(first: AppSettings) {
  const client = new QueryClient();
  const give = (settings: AppSettings) =>
    act(async () => {
      vi.mocked(loadSettings).mockResolvedValue(settings);
      client.setQueryData(settingsKeys.settings, settings);
      // react-query tells its readers in a later task.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  await give(first);
  render(
    <QueryClientProvider client={client}>
      <AutomationHistoryDialogHost />
    </QueryClientProvider>,
  );
  return give;
}

it.each(DOUBTS)("writes no row for settings in doubt: %s", async (doubt) => {
  const give = await draw(settingsIn(null, { hideAi: true }));
  await give(settingsIn(doubt));
  await give(settingsIn(null, { hideAi: true }));
  expect(rows()).toEqual([]);
  // Showing it, the user's own answer included, still counts.
  await give(settingsIn(doubt));
  await give(settingsIn(null));
  expect(rows()).toEqual([false]);
});

const PAUSED: Record<SettingsDoubt, string> = {
  unchecked: "Automations are paused until you've checked your settings.",
  unreadable: "Automations are paused until GitDesktop can read settings.json.",
};
const HIDDEN = "Automations are paused while AI features are hidden.";

it.each(DOUBTS)("says in the history why nothing runs: %s", async (doubt) => {
  const give = await draw(settingsIn(doubt));
  await act(async () => useAutomationHistoryDialog.getState().open("C:/shop"));
  const banners = () =>
    screen.queryAllByText(/^Automations are/).map((one) => one.textContent);
  expect(banners()).toEqual([PAUSED[doubt]]);
  await give(settingsIn(doubt, { hideAi: true }));
  expect(banners()).toEqual([HIDDEN]);
  await give(settingsIn(null, { hideAi: true }));
  expect(banners()).toEqual([HIDDEN]);
  await give(settingsIn(null));
  expect(banners()).toEqual([]);
});
