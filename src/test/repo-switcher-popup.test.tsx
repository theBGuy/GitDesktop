import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { RepoSwitcher } from "@/features/repository/RepoSwitcher";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useUserWorktrees: () => ({ data: [] }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const REPO = "C:/repos/harbor";
const SETTINGS = {
  ...DEFAULT_SETTINGS,
  recentRepos: [
    {
      path: REPO,
      name: "harbor",
      lastOpenedAt: "2026-12-01T00:00:00.000Z",
      owner: "octo",
      host: "github.com",
      provider: "github" as const,
      repoName: "harbor",
      visibility: "private" as const,
      isFork: false,
    },
  ],
};

Element.prototype.scrollIntoView ??= () => undefined;

const initialUi = useUiStore.getState();
beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(SETTINGS),
  );
  useUiStore.setState({ repoPath: REPO, repoName: "harbor" });
});
afterEach(() => useUiStore.setState(initialUi, true));
afterAll(() => expect(unmockedCommands).toEqual([]));

// The popup sizes its list through these slot names, so a list that stopped
// rendering them would lose its height cap with every class still in place.
it("the repository list renders both slots the popup sizes", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, SETTINGS);
  // Equal to the record, so the list backfills nothing.
  client.setQueryData(
    ["repo-owners", [REPO]],
    [
      {
        path: REPO,
        owner: "octo",
        host: "github.com",
        provider: "github",
        repoName: "harbor",
      },
    ],
  );
  render(
    <QueryClientProvider client={client}>
      <RepoSwitcher />
    </QueryClientProvider>,
  );
  fireEvent.click(
    document.querySelector("[data-repo-picker-trigger]") as HTMLElement,
  );
  const popup = await screen.findByRole("dialog");
  for (const slot of ["scroll-area", "scroll-area-viewport"]) {
    expect(popup.querySelector(`[data-slot=${slot}]`)).not.toBeNull();
    expect(popup.className).toContain(`**:data-[slot=${slot}]:`);
  }
});
