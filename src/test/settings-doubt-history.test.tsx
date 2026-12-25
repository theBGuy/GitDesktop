// The rows that say when hidden AI paused the automations. The defaults after a loss show AI,
// which is no flip of the user's.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { AutomationHistoryDialogHost } from "@/features/automations/AutomationHistoryDialog";
import { recordAutomationPauseMarker } from "@/lib/automations/history";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { DOUBTS, settingsIn } from "./fixtures/settings-doubt";

vi.mock("@/lib/automations/history", async (original) => ({
  ...(await original<object>()),
  recordAutomationPauseMarker: vi.fn(async () => undefined),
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

it.each(DOUBTS)("writes no row for settings in doubt: %s", async (doubt) => {
  const client = new QueryClient();
  const give = (settings: AppSettings) =>
    act(async () => {
      vi.mocked(loadSettings).mockResolvedValue(settings);
      client.setQueryData(settingsKeys.settings, settings);
      // react-query tells its readers in a later task.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  await give(settingsIn(null, { hideAi: true }));
  render(
    <QueryClientProvider client={client}>
      <AutomationHistoryDialogHost />
    </QueryClientProvider>,
  );
  await give(settingsIn(doubt));
  await give(settingsIn(null, { hideAi: true }));
  expect(rows()).toEqual([]);
  // Showing it, the user's own answer included, still counts.
  await give(settingsIn(doubt));
  await give(settingsIn(null));
  expect(rows()).toEqual([false]);
});
