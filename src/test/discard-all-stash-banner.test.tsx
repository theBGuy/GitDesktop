// Discard all over a conflicted stash reapply: the backup can then be the only copy left,
// so nothing may offer to drop it. Both hosts are on the page, as in the app.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import { ChangesPanel } from "@/features/repository/ChangesPanel";
import {
  forgeStatus,
  getSecret,
  gitBranchDivergence,
  gitBranches,
  gitDefaultBranch,
  gitDiscardAll,
  gitKeepLocalHookStatus,
  gitOpState,
  gitRemoteBranches,
  gitRemotes,
  gitStashCount,
  gitStatus,
  gitWorkingLineStats,
  readRepoBranchRules,
} from "@/lib/git/api";
import { repoKeys } from "@/lib/git/queries";
import type { FileEntry, RepoStatus } from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  type StashReapplyMarker,
  useStashReapplyMarker,
} from "@/lib/stores/stash-reapply-marker";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
  gitBranchDivergence: vi.fn(),
  gitBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitDiscardAll: vi.fn(),
  gitKeepLocalHookStatus: vi.fn(),
  gitOpState: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitRemotes: vi.fn(),
  gitStashCount: vi.fn(),
  gitStatus: vi.fn(),
  gitWorkingLineStats: vi.fn(),
  readRepoBranchRules: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => `${path}/.git`,
  repoIdentityStrict: (path: string) => Promise.resolve(`${path}/.git`),
}));

// jsdom lays nothing out, so it has no scrollIntoView for the list nav to call.
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repos/demo";
const CONFLICTED = /^Reapplying your stashed changes · 1 conflict/;
const RESOLVED = /all conflicts resolved/i;

let entries: FileEntry[];
let marker: StashReapplyMarker;
const success = vi.spyOn(toast, "success");
const error = vi.spyOn(toast, "error");

beforeEach(() => {
  vi.clearAllMocks();
  entries = [{ path: "a.ts", staged: null, unstaged: "conflicted" }];
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: {
      name: "feat",
      detached: false,
      oid: "a".repeat(40),
      upstream: null,
      ahead: 0,
      behind: 0,
      upstreamGone: false,
      upstreamRemote: null,
      upstreamBranch: null,
      pushNameMismatch: false,
      upstreamIsRemoteDefault: null,
      pushRemote: null,
      pushBranch: null,
    },
    entries,
  }));
  vi.mocked(gitOpState).mockResolvedValue({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  });
  // Pending: no pull request chips and no forge-gated rows.
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(gitBranchDivergence).mockResolvedValue([]);
  vi.mocked(gitBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("feat");
  vi.mocked(gitDiscardAll).mockImplementation(async () => {
    entries = [];
  });
  vi.mocked(gitKeepLocalHookStatus).mockResolvedValue({
    state: "absent",
    blocked: null,
    manager: null,
    managedHookPresent: false,
    hooksDirRedirected: false,
    hooksPath: `${REPO}/.git/hooks`,
    snippet: "exit 1",
  });
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitRemotes).mockResolvedValue([]);
  vi.mocked(gitStashCount).mockResolvedValue(1);
  vi.mocked(gitWorkingLineStats).mockResolvedValue({
    staged: [],
    unstaged: [],
  });
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(listUserWorktrees).mockResolvedValue([]);
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  // A laid-out viewport (what the virtualizer reads), so the list renders rows.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  // Set after the repository, whose change clears it; older than every read below.
  marker = {
    repoPath: REPO,
    stashSha: "b".repeat(40),
    holdsStaged: false,
    operationLabel: "switch",
    detail: "feat",
    detailPreposition: "to",
    recordedAt: Date.now() - 1000,
  };
  useStashReapplyMarker.setState({ marker });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

/** Mounts both hosts and waits until the banner names the conflict. */
async function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <BranchSwitcher repoPath={REPO} />
      <ChangesPanel repoPath={REPO} active />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(CONFLICTED)).toBeVisible();
  await waitFor(() => expect(gitStashCount).toHaveBeenCalled());
  await settle();
  return {
    client,
    /** Waits until the status answered clean and the page shows it. */
    clean: async () => {
      await waitFor(() =>
        expect(
          client.getQueryData<RepoStatus>(repoKeys.status(REPO))?.entries,
        ).toEqual([]),
      );
      await settle();
      expect(screen.queryByText(CONFLICTED)).toBeNull();
    },
  };
}

const PLACES: [string, () => Promise<void>][] = [
  [
    "the branch menu",
    async () => {
      await userEvent.click(
        await screen.findByRole("button", { name: /^feat/ }),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /^Discard all changes…/ }),
      );
    },
  ],
  // The palette dispatches this action too.
  ["the shortcut", async () => act(() => void dispatchAction("discard-all"))],
  [
    "the changes list",
    async () => {
      fireEvent.contextMenu(await screen.findByRole("listbox"));
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /^Discard all changes…/ }),
      );
    },
  ],
];

const confirm = async () =>
  fireEvent.click(await screen.findByRole("button", { name: "Discard all" }));

it.each(PLACES)("offers no drop after a discard from %s", async (_, ask) => {
  const { clean } = await mount();
  await ask();
  await confirm();
  await waitFor(() =>
    expect(success).toHaveBeenCalledWith("All changes discarded"),
  );
  await clean();
  // The strip's text and the live region's.
  expect(screen.queryAllByText(RESOLVED)).toHaveLength(0);
  expect(screen.queryByText("Drop backup stash…")).toBeNull();
  expect(useStashReapplyMarker.getState().marker).toBeNull();
  expect(gitDiscardAll).toHaveBeenCalledTimes(1);
});

it.each(PLACES)(
  "keeps the banner when a discard from %s fails",
  async (_, ask) => {
    vi.mocked(gitDiscardAll).mockRejectedValue(new Error("index.lock exists"));
    await mount();
    await ask();
    await confirm();
    await waitFor(() => expect(error).toHaveBeenCalled());
    await settle();
    expect(useStashReapplyMarker.getState().marker).toEqual(marker);
    expect(screen.getByText(CONFLICTED)).toBeVisible();
    expect(success).not.toHaveBeenCalled();
  },
);

it("still offers the drop once the resolved changes were committed", async () => {
  const { client, clean } = await mount();
  entries = [];
  await act(() =>
    client.invalidateQueries({ queryKey: repoKeys.status(REPO) }),
  );
  await clean();
  // The strip and its live region.
  expect(screen.getAllByText(RESOLVED)).toHaveLength(2);
  expect(
    screen.getByRole("button", { name: "Drop backup stash…" }),
  ).toBeVisible();
  expect(useStashReapplyMarker.getState().marker).toEqual(marker);
});
