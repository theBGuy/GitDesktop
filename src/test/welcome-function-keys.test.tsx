// The welcome screen puts the cursor in its filter from the start, so a function
// key pressed there always comes from a text field.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { WelcomeScreen } from "@/features/welcome/WelcomeScreen";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

// jsdom has no scrollIntoView, which the list calls for its marked row.
Element.prototype.scrollIntoView = vi.fn();

/** App's own registration of the guide's shortcut. */
function Host() {
  useHotkeysListener();
  const openHelp = useUiStore((s) => s.openHelp);
  useHotkeyAction("show-help", openHelp);
  return <WelcomeScreen />;
}

beforeEach(() => {
  useUiStore.setState({ view: "welcome", repoPath: null });
  vi.mocked(loadSettings).mockImplementation(
    async () =>
      ({
        ...structuredClone(DEFAULT_SETTINGS),
        seenGuideNudge: true,
        recentRepos: [
          { path: "/repos/one", name: "one", lastOpenedAt: "2026-01-01" },
        ],
      }) as AppSettings,
  );
});

it("F1 opens the guide while the cursor is in the filter", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  const filter = await screen.findByLabelText("Filter repositories");
  await waitFor(() => expect(filter).toHaveFocus());
  const user = userEvent.setup();
  await user.keyboard("on");
  expect(useUiStore.getState().view).toBe("welcome");
  await user.keyboard("{F1}");
  await waitFor(() => expect(useUiStore.getState().view).toBe("help"));
  expect(filter).toHaveValue("on");
});
