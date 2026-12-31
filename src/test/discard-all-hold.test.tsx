import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import { ChangesPanel } from "@/features/repository/ChangesPanel";
import { discardAllHold } from "@/features/repository/discard-all-hold";
import {
  CommandPalette,
  type PaletteOpener,
  readPaletteOpener,
} from "@/features/shortcuts/CommandPalette";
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
import type { FileEntry, RepoOpState } from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import {
  dispatchAction,
  dispatchShortcut,
  useHotkeyAction,
} from "@/lib/hotkeys/hotkeys";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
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
const OTHER = "C:/repos/other";

const IDLE: RepoOpState = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
  editPaused: false,
  rebaseStop: null,
};
const MERGING: RepoOpState = { ...IDLE, merging: true };

const MERGE_REASON =
  "Can't discard all changes while a merge is in progress. Finish or abort it first.";
const REBASE_REASON =
  "Can't discard all changes while a rebase is in progress. Finish or abort it first.";
const REBASE_LABEL = "Discard all changes… (finish or abort the rebase first)";

/** Name, state, full sentence, and the label in both menus. */
const HELD: [string, RepoOpState, string, string][] = [
  [
    "a merge",
    MERGING,
    MERGE_REASON,
    "Discard all changes… (finish or abort the merge first)",
  ],
  ["a rebase", { ...IDLE, rebasing: true }, REBASE_REASON, REBASE_LABEL],
  [
    "a cherry-pick",
    { ...IDLE, cherryPicking: true },
    "Can't discard all changes while a cherry-pick is in progress. Finish or abort it first.",
    "Discard all changes… (finish or abort the cherry-pick first)",
  ],
  [
    "a revert",
    { ...IDLE, reverting: true },
    "Can't discard all changes while a revert is in progress. Finish or abort it first.",
    "Discard all changes… (finish or abort the revert first)",
  ],
  [
    "a rebase stopped at an edit",
    { ...IDLE, rebasing: true, editPaused: true, rebaseStop: "edit" },
    REBASE_REASON,
    REBASE_LABEL,
  ],
  [
    "a rebase stopped at its own merge step",
    { ...IDLE, merging: true, rebasing: true, rebaseStop: "merge" },
    REBASE_REASON,
    REBASE_LABEL,
  ],
  [
    "a stopped git am",
    { ...IDLE, rebasing: true, rebaseStop: "am" },
    "Can't discard all changes while git am is applying patches. Finish it, or run git am --abort in a terminal first.",
    "Discard all changes… (finish or abort git am in a terminal first)",
  ],
];

const MODIFIED: FileEntry = {
  path: "a.ts",
  staged: null,
  unstaged: "modified",
};
const UNMERGED: FileEntry = {
  path: "a.ts",
  staged: null,
  unstaged: "conflicted",
};

let entries: FileEntry[];
const info = vi.spyOn(toast, "info");

beforeEach(() => {
  vi.clearAllMocks();
  entries = [MODIFIED];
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
  vi.mocked(gitOpState).mockResolvedValue(IDLE);
  // Pending: no pull request chips and no forge-gated rows.
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(gitBranchDivergence).mockResolvedValue([]);
  vi.mocked(gitBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("feat");
  vi.mocked(gitDiscardAll).mockResolvedValue(undefined);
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
  vi.mocked(gitStashCount).mockResolvedValue(0);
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
});

afterEach(() => {
  // No test answers a confirm, so a discard that ran skipped one.
  expect(gitDiscardAll).not.toHaveBeenCalled();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

// ---- Harness.

/** The palette's open state and opener capture, as App.tsx wires them. */
function PaletteHost() {
  const [open, setOpen] = useState(false);
  const openerRef = useRef<PaletteOpener | null>(null);
  useHotkeyAction("command-palette", () => {
    openerRef.current = readPaletteOpener();
    setOpen(true);
  });
  return (
    <CommandPalette open={open} onOpenChange={setOpen} openerRef={openerRef} />
  );
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

/** Mounts one host of the action and waits for its first reads to settle. */
async function mount(host: "branch menu" | "changes list") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (repo: string) => (
    <QueryClientProvider client={client}>
      {host === "branch menu" ? (
        <>
          <BranchSwitcher repoPath={repo} />
          <PaletteHost />
        </>
      ) : (
        <ChangesPanel repoPath={repo} active />
      )}
    </QueryClientProvider>
  );
  const view = render(tree(REPO));
  await waitFor(() => {
    expect(client.getQueryData(repoKeys.status(REPO))).toBeDefined();
    expect(gitOpState).toHaveBeenCalled();
  });
  await settle();
  return {
    client,
    /** The app's own switch: the store's repository, then the panels' prop. */
    switchTo: (repo: string) => {
      act(() =>
        useUiStore.setState((s) => ({
          repoPath: repo,
          repoVisit: s.repoVisit + 1,
        })),
      );
      view.rerender(tree(repo));
    },
    /** What StatusLogSync does once the status entries change. */
    reread: () =>
      act(async () => {
        await client.invalidateQueries({ queryKey: repoKeys.opState(REPO) });
      }),
  };
}

/** Holds the next op-state reads open; the result answers the latest one. */
function heldRead() {
  let land: (s: RepoOpState) => void = () => undefined;
  const before = vi.mocked(gitOpState).mock.calls.length;
  vi.mocked(gitOpState).mockImplementation(
    () =>
      new Promise<RepoOpState>((resolve) => {
        land = resolve;
      }),
  );
  return {
    started: () =>
      waitFor(() =>
        expect(vi.mocked(gitOpState).mock.calls.length).toBeGreaterThan(before),
      ),
    land: (s: RepoOpState) => act(async () => land(s)),
  };
}

async function openChangesMenu() {
  fireEvent.contextMenu(await screen.findByRole("listbox"));
  await screen.findByRole("menu");
  return screen.getByRole("menuitem", { name: /^Discard all changes…/ });
}

async function openBranchMenu() {
  await userEvent.click(await screen.findByRole("button", { name: /^feat/ }));
  return findBranchRow();
}

const findBranchRow = () =>
  screen.findByRole("button", { name: /^Discard all changes…/ });

const press = () => act(() => void dispatchAction("discard-all"));

async function openPalette() {
  act(() => void dispatchShortcut("command-palette"));
  const search = await screen.findByRole("textbox", {
    name: "Search commands",
  });
  await waitFor(() => expect(document.activeElement).toBe(search));
  await userEvent.paste("Discard all changes");
}

/** Picks the palette's entry, which must be listed. */
async function pickFromPalette() {
  await openPalette();
  await screen.findByRole("button", { name: /Discard all changes/ });
  await userEvent.keyboard("{Enter}");
  await waitFor(() =>
    expect(
      screen.queryByRole("textbox", { name: "Search commands" }),
    ).toBeNull(),
  );
}

const confirmButton = () =>
  screen.queryByRole("button", { name: "Discard all" });
const expectConfirm = () =>
  waitFor(() => expect(confirmButton()).not.toBeNull());

async function expectNoConfirm() {
  await settle();
  expect(confirmButton()).toBeNull();
}

async function expectRefusal(reason: string) {
  await waitFor(() => expect(info).toHaveBeenCalledWith(reason));
  await expectNoConfirm();
  expect(info).toHaveBeenCalledTimes(1);
}

const expectHeld = (el: HTMLElement) =>
  expect(el).toHaveAttribute("aria-disabled", "true");
const expectFree = (el: HTMLElement) =>
  expect(el).not.toHaveAttribute("aria-disabled", "true");

// ---- The rule.

describe("discardAllHold", () => {
  it.each(HELD)("names %s", (_name, state, reason, label) => {
    expect(discardAllHold(state)).toEqual({
      reason,
      hint: label.replace("Discard all changes…", ""),
    });
  });

  it("names a merge begun by hand inside another rebase stop, as the banner does", () => {
    const state: RepoOpState = { ...MERGING, rebasing: true };
    for (const rebaseStop of ["other", "am"] as const)
      expect(discardAllHold({ ...state, rebaseStop })?.reason).toBe(
        MERGE_REASON,
      );
  });

  it("holds nothing while idle or unread", () => {
    expect(discardAllHold(IDLE)).toBeNull();
    expect(discardAllHold(undefined)).toBeNull();
  });
});

// ---- Each place, held and free again.

describe("the Changes list's menu", () => {
  it.each(HELD)("holds during %s and comes free after it", async (...held) => {
    const [, state, , label] = held;
    vi.mocked(gitOpState).mockResolvedValue(state);
    const { reread } = await mount("changes list");
    const item = await openChangesMenu();
    expect(item.textContent).toBe(label);
    expectHeld(item);
    fireEvent.click(item);
    await expectNoConfirm();

    vi.mocked(gitOpState).mockResolvedValue(IDLE);
    await reread();
    await waitFor(() => expect(item.textContent).toBe("Discard all changes…"));
    expectFree(item);
    fireEvent.click(item);
    await expectConfirm();
  });

  it("re-reads the state on open, so a stale hold comes free", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("changes list");
    const read = heldRead();
    const item = await openChangesMenu();
    expectHeld(item);
    await read.started();
    await read.land(IDLE);
    await waitFor(() => expectFree(item));
    expect(item.textContent).toBe("Discard all changes…");
  });
});

describe("the branch menu's row", () => {
  it.each(HELD)("holds during %s and comes free after it", async (...held) => {
    const [, state, reason, label] = held;
    vi.mocked(gitOpState).mockResolvedValue(state);
    const { reread } = await mount("branch menu");
    const row = await openBranchMenu();
    expect(row.textContent).toBe(label);
    expectHeld(row);
    expect(row).toHaveAccessibleDescription(reason);
    expect(row.parentElement).toHaveAttribute("title", reason);
    fireEvent.click(row);
    await expectNoConfirm();

    vi.mocked(gitOpState).mockResolvedValue(IDLE);
    await reread();
    await waitFor(() => expectFree(row));
    expect(row.textContent).toBe("Discard all changes…");
    expect(row).not.toHaveAccessibleDescription();
    fireEvent.click(row);
    await expectConfirm();
  });

  it.each([
    ["the button", () => openBranchMenu()],
    [
      "the show-branches shortcut",
      () => {
        act(() => void dispatchAction("show-branches"));
        return findBranchRow();
      },
    ],
  ])("re-reads the state when %s opens the menu", async (_name, open) => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("branch menu");
    const read = heldRead();
    const row = await open();
    expectHeld(row);
    await read.started();
    await read.land(IDLE);
    await waitFor(() => expectFree(row));
  });

  it("shows the plain label while nothing runs", async () => {
    await mount("branch menu");
    const row = await openBranchMenu();
    expect(row.textContent).toBe("Discard all changes…");
    expectFree(row);
  });

  it("keeps the no-changes label and reason while an operation runs", async () => {
    entries = [];
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("branch menu");
    const row = await openBranchMenu();
    expect(row.textContent).toBe("Discard all changes…");
    expect(row).toHaveAccessibleDescription(
      "There are no uncommitted changes.",
    );
  });
});

describe("the shortcut", () => {
  it.each(HELD)("says why during %s and asks after it", async (...held) => {
    const [, state, reason] = held;
    vi.mocked(gitOpState).mockResolvedValue(state);
    const { reread } = await mount("branch menu");
    press();
    await expectRefusal(reason);

    vi.mocked(gitOpState).mockResolvedValue(IDLE);
    await reread();
    press();
    await expectConfirm();
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("asks at once, with no extra read, while nothing runs", async () => {
    await mount("branch menu");
    const before = vi.mocked(gitOpState).mock.calls.length;
    press();
    expect(confirmButton()).not.toBeNull();
    expect(gitOpState).toHaveBeenCalledTimes(before);
  });

  it("re-reads a cached stop and asks once it is gone", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("branch menu");
    vi.mocked(gitOpState).mockResolvedValue(IDLE);
    press();
    await expectConfirm();
    expect(info).not.toHaveBeenCalled();
  });

  it("names the operation the re-read found, not the cached one", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("branch menu");
    vi.mocked(gitOpState).mockResolvedValue({ ...IDLE, rebasing: true });
    press();
    await expectRefusal(REBASE_REASON);
  });

  it("keeps the cached refusal when the re-read fails", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("branch menu");
    vi.mocked(gitOpState).mockRejectedValue(new Error("op boom"));
    press();
    await expectRefusal(MERGE_REASON);
  });

  it.each([
    ["an idle", IDLE],
    ["a still merging", MERGING],
  ])("opens no confirm after a switch, on %s answer", async (_, answer) => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    const { switchTo } = await mount("branch menu");
    const read = heldRead();
    press();
    await read.started();
    // The new repository's own first read is idle: nothing holds it there.
    vi.mocked(gitOpState).mockResolvedValue(IDLE);
    switchTo(OTHER);
    await read.land(answer);
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(
          /^You switched repositories before the discard started — nothing was discarded/,
        ),
      ),
    );
    await expectNoConfirm();
    expect(info).not.toHaveBeenCalledWith(MERGE_REASON);
  });

  it("drops a press left behind by a switch away and back", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    const { switchTo } = await mount("branch menu");
    const read = heldRead();
    press();
    await read.started();
    vi.mocked(gitOpState).mockResolvedValue(IDLE);
    switchTo(OTHER);
    switchTo(REPO);
    await read.land(IDLE);
    await expectNoConfirm();
    expect(info).toHaveBeenCalledWith(
      "You switched repositories before the discard started — nothing was discarded.",
    );
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("lets a new press after the way back answer alone", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    const { switchTo } = await mount("branch menu");
    const read = heldRead();
    press();
    await read.started();
    vi.mocked(gitOpState).mockResolvedValue(IDLE);
    switchTo(OTHER);
    switchTo(REPO);
    press();
    await read.land(IDLE);
    await expectConfirm();
    expect(info).not.toHaveBeenCalled();
  });

  it("leaves the screen to a dialog opened while it re-read", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("branch menu");
    const read = heldRead();
    press();
    await read.started();
    await openPalette();
    await read.land(IDLE);
    await expectNoConfirm();
    expect(
      screen.getByRole("textbox", { name: "Search commands" }),
    ).toHaveFocus();
    expect(info).not.toHaveBeenCalled();
  });

  it("leaves the screen to a question asked while it re-read", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("branch menu");
    const read = heldRead();
    press();
    await read.started();
    // No host is mounted, so only the store says that a question is up.
    const answer = useConfirm
      .getState()
      .ask({ title: "Other", body: "", confirmLabel: "Go" });
    try {
      await read.land(IDLE);
      await expectNoConfirm();
      expect(useConfirm.getState().request?.title).toBe("Other");
      expect(info).not.toHaveBeenCalled();
    } finally {
      useConfirm.getState().answer(false);
      await answer;
    }
  });
});

describe("the palette's entry", () => {
  it.each(HELD)(
    "stays listed and says why during %s, and asks after it",
    async (...held) => {
      const [, state, reason] = held;
      vi.mocked(gitOpState).mockResolvedValue(state);
      const { reread } = await mount("branch menu");
      await pickFromPalette();
      await expectRefusal(reason);

      vi.mocked(gitOpState).mockResolvedValue(IDLE);
      await reread();
      await pickFromPalette();
      await expectConfirm();
    },
  );

  it("asks when its re-read finds the operation gone", async () => {
    vi.mocked(gitOpState).mockResolvedValue(MERGING);
    await mount("branch menu");
    vi.mocked(gitOpState).mockResolvedValue(IDLE);
    await pickFromPalette();
    await expectConfirm();
    expect(info).not.toHaveBeenCalled();
  });
});

// ---- States that hold nothing.

const FREE: [string, () => void][] = [
  [
    "an unmerged file with no operation behind it",
    () => {
      entries = [UNMERGED];
    },
  ],
  [
    "a state still being read",
    () =>
      void vi
        .mocked(gitOpState)
        .mockImplementation(() => new Promise(() => undefined)),
  ],
  [
    "a state that can't be read",
    () => void vi.mocked(gitOpState).mockRejectedValue(new Error("op boom")),
  ],
];

describe.each(FREE)("%s holds nothing", (_name, arrange) => {
  beforeEach(arrange);

  it("in the Changes list's menu", async () => {
    await mount("changes list");
    const item = await openChangesMenu();
    expect(item.textContent).toBe("Discard all changes…");
    expectFree(item);
    fireEvent.click(item);
    await expectConfirm();
  });

  it("in the branch menu", async () => {
    await mount("branch menu");
    const row = await openBranchMenu();
    expect(row.textContent).toBe("Discard all changes…");
    expectFree(row);
    fireEvent.click(row);
    await expectConfirm();
  });

  it("from the shortcut", async () => {
    await mount("branch menu");
    press();
    await expectConfirm();
    expect(info).not.toHaveBeenCalled();
  });

  it("from the palette", async () => {
    await mount("branch menu");
    await pickFromPalette();
    await expectConfirm();
    expect(info).not.toHaveBeenCalled();
  });
});
