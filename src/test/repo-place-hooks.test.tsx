import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remotesOptions } from "@/lib/git/queries";
import { useNavHistoryActions } from "@/lib/hotkeys/nav-history-actions";
import { lensKey } from "@/lib/repo-lens/queries";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  __resetNavHistoryForTests,
  navLensHooks,
} from "@/lib/stores/nav-history";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The lens hooks a tab's plain return applies with: registered by the app-wide
// Back/Forward hook while it is mounted, and the same two functions Back uses.
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/repo-tabs/store", () => ({
  tabForPath: () => null,
  onRepoTabsChange:
    (_listener: (tabs: readonly RepoTabEntry[]) => void) => () =>
      undefined,
}));

const REPO = "C:/repos/alpha";

function Host() {
  useNavHistoryActions();
  return null;
}

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
});
afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
});

describe("AC7: useNavHistoryActions registers the lens hooks", () => {
  it("registers while mounted and removes them on unmount", () => {
    expect(navLensHooks()).toBeNull();
    const client = new QueryClient();
    client.setQueryData(remotesOptions(REPO).queryKey, ["origin"]);
    const host = render(
      <QueryClientProvider client={client}>
        <Host />
      </QueryClientProvider>,
    );
    const hooks = navLensHooks();
    expect(hooks).not.toBeNull();
    expect(hooks?.gone(REPO, "upstream")).toBe(true);
    expect(hooks?.gone(REPO, "origin")).toBe(false);
    client.setQueryData(remotesOptions(REPO).queryKey, ["origin", "upstream"]);
    expect(hooks?.gone(REPO, "upstream")).toBe(false);
    const commands = unmockedCommands.length;
    hooks?.apply(REPO, "upstream");
    expect(client.getQueryData(lensKey(REPO))).toBe("upstream");
    expect(unmockedCommands.length).toBe(commands);
    host.unmount();
    expect(navLensHooks()).toBeNull();
  });
});
