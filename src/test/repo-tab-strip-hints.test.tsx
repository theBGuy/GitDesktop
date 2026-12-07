import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RepoTabStrip } from "@/features/repo-tabs/RepoTabStrip";
import { opensInWorktreeLabel } from "@/features/repo-tabs/strings";
import { validateRepo } from "@/lib/git/api";
import { listUserWorktrees } from "@/lib/git/worktree";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// AC-O6: the strip's render costs no git for a tab without a last-checkout
// record, over the REAL hint hook and worktree-list peek; a tab whose record
// names a worktree makes the picker row's one non-pruning read.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  current: null as RepoTabEntry | null,
  records: [] as {
    identity: string;
    path: string;
    mainPath: string;
    at: number;
  }[],
}));

vi.mock("@/lib/last-checkout/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/last-checkout/store")>()),
  getLastCheckoutSnapshot: () => h.records,
  subscribeLastCheckout: () => () => undefined,
  lastCheckoutReady: async () => undefined,
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  getRepoTabs: () => h.tabs,
  tabInstanceListed: (id: string) => {
    const t = h.tabs.find((x) => x.identity === id);
    return () => t !== undefined && h.tabs.includes(t);
  },
  tabForPath: () => null,
}));
vi.mock("@/lib/repo-tabs/hooks", () => ({
  useRepoTabs: () => h.tabs,
  useRepoTabsLoaded: () => true,
  useCurrentTab: () => h.current,
  useCurrentTabSettled: () => true,
}));
// Unmeasured (jsdom lays nothing out): all 15 tabs render, none folds.
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, null],
}));
vi.mock("@/features/repository/RepoList", () => ({ RepoList: () => null }));
vi.mock("@/features/repository/RepoDialogs", () => ({
  RepoAliasDialog: () => null,
  RemoveRepoDialog: () => null,
}));

const tabAt = (i: number): RepoTabEntry => ({
  identity: `id-${i}`,
  path: `C:\\work\\repo-${i}`,
  name: `repo-${i}`,
});

beforeEach(() => {
  h.tabs = Array.from({ length: 15 }, (_, i) => tabAt(i));
  h.current = null;
  h.records = [];
  vi.mocked(listUserWorktrees).mockClear();
  vi.mocked(validateRepo).mockClear();
  useUiStore.setState({ repoPath: null, repoName: null, view: "welcome" });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function renderStrip() {
  const stored: AppSettings = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, stored);
  return render(
    <QueryClientProvider client={client}>
      <RepoTabStrip />
    </QueryClientProvider>,
  );
}

describe("worktree hints at render (AC-O6)", () => {
  it("fifteen recordless tabs on Welcome spawn no worktree read and no validation", async () => {
    renderStrip();
    expect(
      screen.getAllByRole("button", { name: /^Close tab: / }),
    ).toHaveLength(15);
    await new Promise((r) => setTimeout(r, 20));
    expect(listUserWorktrees).not.toHaveBeenCalled();
    expect(validateRepo).not.toHaveBeenCalled();
  });

  it("a tab whose record names a worktree makes one non-pruning read and shows the glyph", async () => {
    const tab = h.tabs[3] as RepoTabEntry;
    h.records = [
      {
        identity: tab.identity,
        path: "C:\\work\\repo-3-feat",
        mainPath: tab.path,
        at: Date.now() - 1000,
      },
    ];
    renderStrip();
    expect(
      screen.getByRole("img", { name: opensInWorktreeLabel("repo-3-feat") }),
    ).toBeVisible();
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalledTimes(1));
    expect(listUserWorktrees).toHaveBeenCalledWith(tab.path, { prune: false });
    expect(validateRepo).not.toHaveBeenCalled();
  });

  it("the open repository's tab asks about no worktree, even one its record names", async () => {
    const tab = h.tabs[3] as RepoTabEntry;
    h.current = tab;
    // Open in another checkout than the one the record remembers, so only the
    // current-tab rule keeps the row read away.
    useUiStore.setState({
      repoPath: "C:\\work\\repo-3-other",
      repoName: "repo-3",
      view: "repo",
    });
    h.records = [
      {
        identity: tab.identity,
        path: "C:\\work\\repo-3-feat",
        mainPath: tab.path,
        at: Date.now() - 1000,
      },
    ];
    renderStrip();
    await new Promise((r) => setTimeout(r, 20));
    // The strip's own label reads the open checkout's worktrees; no read is the
    // tab's folder's, in any arity.
    expect(
      vi.mocked(listUserWorktrees).mock.calls.map(([path]) => path),
    ).not.toContain(tab.path);
    expect(
      screen.queryByRole("img", { name: opensInWorktreeLabel("repo-3-feat") }),
    ).toBeNull();
  });
});
