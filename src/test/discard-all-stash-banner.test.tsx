// Discard all over a conflicted stash reapply: the backup can then be the only copy left,
// so nothing may offer to drop it. Both hosts are on the page, as in the app.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import { ChangesPanel } from "@/features/repository/ChangesPanel";
import { STASH_DROP_MOVED } from "@/features/repository/stash-drop-copy";
import { reportAutostashOutcome } from "@/features/repository/useStashReapplyRecovery";
import {
  forgeStatus,
  getSecret,
  gitBranchDivergence,
  gitBranches,
  gitDefaultBranch,
  gitDiscardAll,
  gitDropStashBySha,
  gitKeepLocalHookStatus,
  gitOpState,
  gitRemoteBranches,
  gitRemotes,
  gitStashCount,
  gitStatus,
  gitWorkingLineStats,
  readRepoBranchRules,
} from "@/lib/git/api";
import { repoKeys, stashCountOptions } from "@/lib/git/queries";
import type { FileEntry, RepoStatus } from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  discardsEndedIn,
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
  gitDropStashBySha: vi.fn(),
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
const info = vi.spyOn(toast, "info");
/** What a subscriber of the store saw against its rules, over a whole test. */
let broken: string[];
let unwatch: () => void;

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
  useStashReapplyMarker.setState({
    marker,
    held: null,
    discards: new Map(),
    ended: new Map(),
  });
  broken = [];
  unwatch = useStashReapplyMarker.subscribe(({ marker, held, discards }) => {
    if (marker && held) broken.push("marker and held are both set");
    if (marker && discards.has(marker.repoPath))
      broken.push("an offer shows while a discard runs");
    if (held && !discards.has(held.repoPath))
      broken.push("an offer is held though no discard runs");
  });
});

afterEach(() => {
  // A red check below would keep the library's own cleanup from running.
  cleanup();
  unwatch();
  expect(broken).toEqual([]);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

/** Follows the repository on screen, as the app does. */
function Page() {
  const repoPath = useUiStore((s) => s.repoPath) ?? REPO;
  return (
    <>
      <BranchSwitcher repoPath={repoPath} />
      <ChangesPanel repoPath={repoPath} active />
      <ConfirmDialogHost />
    </>
  );
}

/** Mounts both hosts and waits until the banner names the conflict. */
async function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Page />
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

const [MENU, SHORTCUT, LIST] = PLACES;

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
  expectRetired();
  expect(gitDiscardAll).toHaveBeenCalledTimes(1);
});

/** The conflict is marked resolved: the status and the stash count are read again. */
async function resolve({ client, clean }: Awaited<ReturnType<typeof mount>>) {
  entries = [];
  await act(async () => {
    await client.invalidateQueries({ queryKey: repoKeys.status(REPO) });
    await client.invalidateQueries({
      queryKey: stashCountOptions(REPO).queryKey,
    });
  });
  await clean();
}

const failing = (failures: [string, unknown][]) =>
  PLACES.flatMap(([place, ask]) =>
    failures.map(([name, failure]) => ({ place, ask, name, failure })),
  );
const HALF_WAY = {
  kind: "git",
  message: "unable to unlink old 'b.ts': Invalid argument",
  code: 128,
  stderr: "error: unable to unlink old 'b.ts': Invalid argument",
};
const refusal = (kind: string) => ({ kind, message: "Nothing was discarded." });

it.each(
  failing([
    ["invalidArgument", refusal("invalidArgument")],
    ["busy", { ...refusal("busy"), holder: "a rebase" }],
  ]),
)(
  "keeps the offer when a discard from $place is refused ($name)",
  async ({ ask, failure }) => {
    vi.mocked(gitDiscardAll).mockRejectedValue(failure);
    const page = await mount();
    await ask();
    await confirm();
    await waitFor(() => expect(error).toHaveBeenCalled());
    await settle();
    expect(screen.getByText(CONFLICTED)).toBeVisible();
    expect(success).not.toHaveBeenCalled();
    await resolve(page);
    expect(
      screen.getByRole("button", { name: "Drop backup stash…" }),
    ).toBeVisible();
    expect(useStashReapplyMarker.getState().marker).toEqual(marker);
  },
);

it.each(
  failing([
    ["git", HALF_WAY],
    ["a plain error", new Error("the page lost its backend")],
  ]),
)(
  "offers no drop after a discard from $place that failed half way ($name)",
  async ({ ask, failure }) => {
    vi.mocked(gitDiscardAll).mockRejectedValue(failure);
    const page = await mount();
    await ask();
    await confirm();
    await waitFor(() => expect(error).toHaveBeenCalled());
    await settle();
    await resolve(page);
    expectRetired();
    expect(success).not.toHaveBeenCalled();
  },
);

/** Confirms a discard from `ask`'s place that runs until the test settles it. */
async function startDiscard(ask: () => Promise<void>) {
  const run: { done?: () => void; fail?: (failure: unknown) => void } = {};
  vi.mocked(gitDiscardAll).mockImplementationOnce(
    () =>
      new Promise<void>((done, fail) => {
        Object.assign(run, { done, fail });
      }),
  );
  await ask();
  await confirm();
  await waitFor(() => expect(run.done).toBeDefined());
  await settle();
  expect(useStashReapplyMarker.getState().marker).toBeNull();
  return {
    done: async () => {
      act(() => run.done?.());
      await settle();
    },
    fail: async (failure: unknown) => {
      error.mockClear();
      act(() => run.fail?.(failure));
      await waitFor(() => expect(error).toHaveBeenCalled());
      await settle();
    },
  };
}

async function discarding(ask: () => Promise<void>) {
  const page = await mount();
  return { page, ...(await startDiscard(ask)) };
}

function expectNoOffer() {
  // The strip's text and the live region's.
  expect(screen.queryAllByText(RESOLVED)).toHaveLength(0);
  expect(screen.queryByText("Drop backup stash…")).toBeNull();
  expect(useStashReapplyMarker.getState().marker).toBeNull();
}

/** Nothing shows, and nothing is kept that could show later. */
function expectRetired() {
  expectNoOffer();
  expect(useStashReapplyMarker.getState().held).toBeNull();
}

function expectOffer(offered: StashReapplyMarker) {
  expect(
    screen.getByRole("button", { name: "Drop backup stash…" }),
  ).toBeVisible();
  expect(useStashReapplyMarker.getState().marker).toEqual(offered);
}

/** A reapply that conflicts now, recorded as the app does. */
async function recordNewer() {
  const newer = {
    ...marker,
    stashSha: "c".repeat(40),
    recordedAt: Date.now(),
  };
  act(() =>
    useStashReapplyMarker.getState().record(newer, discardsEndedIn(REPO)),
  );
  // Only reads later than the record count for it.
  await settle();
  return newer;
}

/** A pull that put the changes back with conflicts says so. `endedBefore` is from its start. */
async function reportPull(endedBefore: number) {
  const stashSha = "d".repeat(40);
  act(() =>
    reportAutostashOutcome(
      {
        kind: "reapplyConflicted",
        stderr: "CONFLICT (content): Merge conflict in a.ts",
        conflicted: true,
        stashSha,
        holdsStaged: false,
        unidentified: false,
      },
      { operation: "Pull", reapplied: "Pulled.", plain: "Pulled." },
      { repoPath: REPO, operationLabel: "pull", endedBefore },
    ),
  );
  await settle();
  return stashSha;
}

const goTo = async (repoPath: string) => {
  act(() => useUiStore.setState({ repoPath }));
  await settle();
};

it.each(PLACES)(
  "offers no drop while a discard from %s runs, nor after it",
  async (_, ask) => {
    const { page, done } = await discarding(ask);
    await resolve(page);
    expectNoOffer();
    await done();
    expect(success).toHaveBeenCalledWith("All changes discarded");
    expectRetired();
  },
);

it.each(PLACES)(
  "offers the drop again once a discard from %s was refused",
  async (_, ask) => {
    const { page, fail } = await discarding(ask);
    await resolve(page);
    expectNoOffer();
    await fail(refusal("busy"));
    expectOffer(marker);
  },
);

it.each(PLACES)(
  "brings no offer back to another repository after a discard from %s",
  async (_, ask) => {
    const { fail } = await discarding(ask);
    await goTo("C:/repos/other");
    await fail(refusal("busy"));
    expectRetired();
  },
);

const ENDS: [string, unknown][] = [
  ["worked", undefined],
  ["failed half way", HALF_WAY],
];

it.each(
  failing([
    ["worked", undefined],
    ["was refused", refusal("busy")],
  ]),
)(
  "brings no offer back to a repository left and opened again while a discard from $place ran that $name",
  async ({ ask, failure }) => {
    const { page, done, fail } = await discarding(ask);
    await goTo("C:/repos/other");
    await goTo(REPO);
    await resolve(page);
    expectRetired();
    await (failure ? fail(failure) : done());
    expectRetired();
  },
);

it.each(PLACES)(
  "holds an offer recorded back in the repository while its discard from %s still runs",
  async (_, ask) => {
    const { page, fail } = await discarding(ask);
    await goTo("C:/repos/other");
    await goTo(REPO);
    const newer = await recordNewer();
    await resolve(page);
    expectNoOffer();
    await fail(refusal("busy"));
    expectOffer(newer);
  },
);

it.each(failing(ENDS))(
  "never shows an offer recorded while a discard from $place ran that $name",
  async ({ ask, failure }) => {
    const { page, done, fail } = await discarding(ask);
    await recordNewer();
    await resolve(page);
    expectNoOffer();
    await (failure ? fail(failure) : done());
    expectRetired();
  },
);

it.each(failing(ENDS))(
  "offers the drop of a later reapply once a discard from $place $name",
  async ({ ask, failure }) => {
    const { page, done, fail } = await discarding(ask);
    await (failure ? fail(failure) : done());
    const newer = await recordNewer();
    await resolve(page);
    expectOffer(newer);
  },
);

it.each(failing(ENDS))(
  "never shows the offer of a reapply that started before a discard from $place $name and reports after it",
  async ({ ask, failure }) => {
    const endedBefore = discardsEndedIn(REPO);
    const { page, done, fail } = await discarding(ask);
    await (failure ? fail(failure) : done());
    await reportPull(endedBefore);
    expectRetired();
    await resolve(page);
    expectRetired();
  },
);

it.each(PLACES)(
  "shows the offer of a reapply that started before a discard from %s was refused and reports after it",
  async (_, ask) => {
    const endedBefore = discardsEndedIn(REPO);
    const { page, fail } = await discarding(ask);
    await fail(refusal("busy"));
    const stashSha = await reportPull(endedBefore);
    await resolve(page);
    expect(
      screen.getByRole("button", { name: "Drop backup stash…" }),
    ).toBeVisible();
    expect(useStashReapplyMarker.getState().marker?.stashSha).toBe(stashSha);
  },
);

it("retires an earlier offer when a reapply from before a discard reports", async () => {
  const endedBefore = discardsEndedIn(REPO);
  const { page, done } = await discarding(LIST[1]);
  await done();
  await recordNewer();
  await reportPull(endedBefore);
  await resolve(page);
  expectRetired();
});

it("retires an offer held by a second discard when a reapply from before the first reports", async () => {
  const endedBefore = discardsEndedIn(REPO);
  const { page, done } = await discarding(LIST[1]);
  await done();
  await recordNewer();
  const second = await startDiscard(MENU[1]);
  await reportPull(endedBefore);
  expectRetired();
  await second.fail(refusal("busy"));
  await resolve(page);
  expectRetired();
});

it.each(PLACES)(
  "shows an offer recorded while a discard from %s ran once that was refused",
  async (_, ask) => {
    const { page, fail } = await discarding(ask);
    const newer = await recordNewer();
    await resolve(page);
    expectNoOffer();
    await fail(refusal("busy"));
    expectOffer(newer);
  },
);

// The branch menu and the shortcut share one mutation, whose question can't confirm twice.
const PAIRS = [
  [MENU, LIST],
  [SHORTCUT, LIST],
  [LIST, MENU],
  [LIST, SHORTCUT],
].map(([[first, askFirst], [second, askSecond]]) => ({
  first,
  askFirst,
  second,
  askSecond,
}));

/** Cancel closes a running discard's question, and the other place asks its own. */
async function twoDiscards(
  askFirst: () => Promise<void>,
  askSecond: () => Promise<void>,
  firstWorks = false,
) {
  const { page, ...first } = await discarding(askFirst);
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Discard all" })).toBeNull(),
  );
  const second = await startDiscard(askSecond);
  expect(gitDiscardAll).toHaveBeenCalledTimes(2);
  await (firstWorks ? first.done() : first.fail(refusal("busy")));
  await resolve(page);
  expectNoOffer();
  return second;
}

it.each(PAIRS)(
  "offers no drop when a discard from $first is refused while one from $second runs and works",
  async ({ askFirst, askSecond }) => {
    const second = await twoDiscards(askFirst, askSecond);
    await second.done();
    expect(success).toHaveBeenCalledWith("All changes discarded");
    expectRetired();
  },
);

it.each(PAIRS)(
  "offers the drop again once discards from $first and $second were both refused",
  async ({ askFirst, askSecond }) => {
    const second = await twoDiscards(askFirst, askSecond);
    await second.fail(refusal("busy"));
    expectOffer(marker);
  },
);

it.each(PAIRS)(
  "offers no drop once a discard from $first worked, though one from $second was then refused",
  async ({ askFirst, askSecond }) => {
    const second = await twoDiscards(askFirst, askSecond, true);
    expect(success).toHaveBeenCalledWith("All changes discarded");
    await second.fail(refusal("busy"));
    expectRetired();
  },
);

it.each(PLACES)(
  "offers no drop of a backup buried by a stash made while a discard from %s ran",
  async (_, ask) => {
    const { page, fail } = await discarding(ask);
    act(() => useStashReapplyMarker.getState().clearFor(REPO));
    await fail(refusal("busy"));
    await resolve(page);
    expectRetired();
  },
);

it.each(PLACES)(
  "offers no drop of a backup dropped from the list while a discard from %s ran",
  async (_, ask) => {
    const { page, fail } = await discarding(ask);
    const { clearStash } = useStashReapplyMarker.getState();
    act(() => clearStash(REPO, marker.stashSha));
    await fail(refusal("busy"));
    await resolve(page);
    expectRetired();
  },
);

it("keeps the offer when another stash or another repository's was dropped", async () => {
  const { page, fail } = await discarding(SHORTCUT[1]);
  const { clearStash } = useStashReapplyMarker.getState();
  const dropOthers = () =>
    act(() => {
      clearStash(REPO, "c".repeat(40));
      clearStash("C:/repos/other", marker.stashSha);
    });
  dropOthers();
  await fail(refusal("busy"));
  dropOthers();
  await resolve(page);
  expectOffer(marker);
  act(() => clearStash(REPO, marker.stashSha));
  expectRetired();
});

it.each(PLACES)(
  "drops nothing when the drop question is answered while a discard from %s runs",
  async (_, ask) => {
    const page = await mount();
    // One file still differs, so there is something to discard.
    entries = [{ path: "b.ts", staged: null, unstaged: "modified" }];
    await act(() =>
      page.client.invalidateQueries({ queryKey: repoKeys.status(REPO) }),
    );
    await screen.findByRole("button", { name: "Drop backup stash…" });
    await ask();
    await screen.findByRole("button", { name: "Discard all" });
    act(() => void dispatchAction("drop-backup-stash"));
    await screen.findByRole("button", { name: "Drop stash" });
    // Its question lies under the drop's, so it is out of the accessibility tree.
    vi.mocked(gitDiscardAll).mockImplementation(
      () => new Promise(() => undefined),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Discard all", hidden: true }),
    );
    await waitFor(() => expect(gitDiscardAll).toHaveBeenCalledTimes(1));
    fireEvent.click(
      screen.getByRole("button", { name: "Drop stash", hidden: true }),
    );
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(STASH_DROP_MOVED, expect.anything()),
    );
    await settle();
    expect(gitDropStashBySha).not.toHaveBeenCalled();
    expectNoOffer();
  },
);

it("still offers the drop once the resolved changes were committed", async () => {
  await resolve(await mount());
  // The strip and its live region.
  expect(screen.getAllByText(RESOLVED)).toHaveLength(2);
  expect(
    screen.getByRole("button", { name: "Drop backup stash…" }),
  ).toBeVisible();
  expect(useStashReapplyMarker.getState().marker).toEqual(marker);
});
