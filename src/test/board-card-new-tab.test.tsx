import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardOpenContext } from "@/features/projects/card-destination";
import { ProjectsBoardPanel } from "@/features/projects/ProjectsBoardPanel";
import {
  type CardOpenInput,
  useCardOpen,
} from "@/features/projects/use-card-open";
import {
  OPEN_IN_NEW_TAB,
  OPEN_IN_NEW_TAB_HELD,
} from "@/features/repo-tabs/strings";
import { NEW_TAB_DEPARTURE } from "@/features/repo-tabs/use-tab-open";
import {
  forgeStatus,
  ghProjectFields,
  ghProjectItems,
  ghProjectStatusUpdates,
  ghProjectsAvailable,
  ghProjectViews,
  ghTokenScopes,
  gitRemotes,
  gitRemoteUrl,
  repoOriginPath,
} from "@/lib/git/api";
import type {
  BoardItem,
  BoardItemContent,
  ForgeImplemented,
  ForgeStatus,
  ProjectFieldDef,
  ProjectViewDef,
} from "@/lib/git/types";
import type { LocalLandingTarget, LocalMatch } from "@/lib/local-landing/match";
import {
  type LocalLanding,
  type LocalLandingOptions,
  resolveLocalLanding,
} from "@/lib/local-landing/resolve";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings, type RecentRepo } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

// "Open in new tab" on a Projects board card: the hook's four arms with the
// keep-then-add helper mocked as a deferred, then the panel's menu row and its
// middle-click.

type KeepResult = RepoTabEntry | "late" | "failed";
// `busy` is read through a subscription, so `setBusy` re-renders its readers
// as the real add counter does.
const nt = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    keep: vi.fn<
      (repo: { path: string; name: string }) => Promise<KeepResult>
    >(),
    busy: false,
    listeners,
    setBusy: (busy: boolean) => {
      state.busy = busy;
      for (const listener of listeners) listener();
    },
  };
  return state;
});
vi.mock("@/features/repo-tabs/use-tab-open", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    nt.listeners.add(listener);
    return () => nt.listeners.delete(listener);
  };
  return {
    ...(await importOriginal<
      typeof import("@/features/repo-tabs/use-tab-open")
    >()),
    keepThenAddTab: (repo: { path: string; name: string }) => nt.keep(repo),
    newTabAddBusy: () => nt.busy,
    useNewTabAddBusy: () => useSyncExternalStore(subscribe, () => nt.busy),
  };
});
const claims = vi.hoisted(() => ({
  epoch: (): number => 0,
}));
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => {
  const { createOpenClaims } = await import(
    "@/features/repository/open-claims"
  );
  const open = createOpenClaims(() => claims.epoch());
  return {
    ...(await importOriginal<
      typeof import("@/features/repository/useOpenRepoByPath")
    >()),
    claimRepoOpen: open.claim,
  };
});
// The fixtures' paths are Windows paths.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  isWindows: true,
  isMac: false,
}));
vi.mock("@/lib/local-landing/resolve", () => ({
  resolveLocalLanding: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  ghTokenScopes: vi.fn(),
  ghProjectsAvailable: vi.fn(),
  ghProjectFields: vi.fn(),
  ghProjectViews: vi.fn(),
  ghProjectItems: vi.fn(),
  ghProjectStatusUpdates: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteUrl: vi.fn(),
  repoOriginPath: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
}));
vi.mock("@/lib/repo-lens/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/queries")>()),
  applyRepoLens: vi.fn(),
}));
// The opener plugin calls Tauri directly, past the test transport.
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const REPO = "C:/src/harbor";
const resolve = vi.mocked(resolveLocalLanding);
const opened = vi.mocked(openUrl);
const openPr = vi.fn();
const openIssue = vi.fn();
const selectIssue = vi.fn();
const selectIssueWithAlign = vi.fn();
const setRepoTab = vi.fn();

interface Pending {
  target: LocalLandingTarget;
  candidates: readonly LocalMatch[];
  opts: LocalLandingOptions;
  settle: (landing: LocalLanding) => Promise<void>;
}
let pending: Pending[] = [];
let keeps: ((result: KeepResult) => Promise<void>)[] = [];

function issue(repoNameWithOwner: string, number: number): BoardItemContent {
  return {
    kind: "issue",
    id: `I_${number}`,
    number,
    title: `Issue ${number}`,
    state: "OPEN",
    stateReason: null,
    repoNameWithOwner,
    assignees: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    viewerCanSetFields: false,
  };
}

function pr(repoNameWithOwner: string, number: number): BoardItemContent {
  return {
    kind: "pullRequest",
    id: `PR_${number}`,
    number,
    title: `Pull request ${number}`,
    state: "OPEN",
    isDraft: false,
    repoNameWithOwner,
    assignees: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

function card(itemId: string, content: BoardItemContent): BoardItem {
  return {
    itemId,
    isArchived: false,
    content,
    fieldValues: [],
    addedAt: "2026-01-01T00:00:00Z",
  };
}

const HERE_ISSUE = card("PVTI_here_issue", issue("me/harbor", 7));
const HERE_PR = card("PVTI_here_pr", pr("Me/Harbor", 8));
const UP_ISSUE = card("PVTI_up_issue", issue("upstream-org/harbor", 9));
const WIDGETS_ISSUE = card("PVTI_widgets_issue", issue("acme/widgets", 12));
const WIDGETS_PR = card("PVTI_widgets_pr", pr("acme/widgets", 13));
const GIZMOS_ISSUE = card("PVTI_gizmos", issue("acme/gizmos", 3));

const WIDGETS_CLONE: RecentRepo = {
  path: "C:/src/widgets",
  name: "widgets",
  lastOpenedAt: "2026-01-01T00:00:00Z",
  owner: "acme",
  host: "github.com",
  repoName: "widgets",
  provider: "github",
};

const WIDGETS_TAB = {
  path: "C:/src/widgets",
  name: "widgets-main",
} as unknown as RepoTabEntry;

/** The active lens is Fork (origin `me/harbor`), the other side Upstream. */
function forkCtx(): CardOpenContext {
  return {
    repoSlug: "me/harbor",
    otherSide: { lens: "upstream", slug: "upstream-org/harbor" },
    forgeHost: "github.com",
    recents: [WIDGETS_CLONE],
    upstreamOf: () => undefined,
    forgeAuthority: null,
  };
}

function renderOpen() {
  const client = new QueryClient();
  const noteOpener = vi.fn();
  const view = renderHook((props: CardOpenInput) => useCardOpen(props), {
    initialProps: {
      repoPath: REPO,
      ctx: forkCtx(),
      noteOpener,
      announce: vi.fn(),
      announceArrival: vi.fn(),
    },
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  return view;
}

type Opener = ReturnType<typeof renderOpen>;

const openNewTab = (h: Opener, item: BoardItem) =>
  act(() => h.result.current.openItem(item, { newTab: true }));
const openPlain = (h: Opener, item: BoardItem) =>
  act(() => h.result.current.openItem(item));

/** A navigator's only call, minus the closures and the capture. */
function plainFields(spy: ReturnType<typeof vi.fn>, call = 0) {
  const {
    beforeSelect: _b,
    stillValid: _s,
    departure: _d,
    ...rest
  } = spy.mock.calls[call][0] as Record<string, unknown>;
  return rest;
}

function expectNoNavigation() {
  expect(openPr).not.toHaveBeenCalled();
  expect(openIssue).not.toHaveBeenCalled();
  expect(selectIssue).not.toHaveBeenCalled();
  expect(selectIssueWithAlign).not.toHaveBeenCalled();
}

beforeEach(() => {
  useUiStore.setState({
    listFilters: useUiStore.getInitialState().listFilters,
  });
  vi.useFakeTimers();
  pending = [];
  keeps = [];
  nt.busy = false;
  nt.keep.mockReset().mockImplementation(
    () =>
      new Promise<KeepResult>((done) => {
        keeps.push((result) =>
          act(async () => {
            done(result);
            await vi.advanceTimersByTimeAsync(0);
          }),
        );
      }),
  );
  resolve.mockReset().mockImplementation(
    (target, candidates, opts) =>
      new Promise<LocalLanding>((done) => {
        pending.push({
          target,
          candidates,
          opts,
          settle: (landing) =>
            act(async () => {
              done(landing);
              await vi.advanceTimersByTimeAsync(0);
            }),
        });
      }),
  );
  claims.epoch = () => useUiStore.getState().interactionEpoch;
  opened.mockReset().mockResolvedValue(undefined);
  openPr.mockReset();
  openIssue.mockReset();
  selectIssue.mockReset();
  selectIssueWithAlign.mockReset();
  setRepoTab.mockReset();
  useUiStore.setState({
    view: "repo",
    repoPath: REPO,
    repoName: "harbor",
    repoTab: "projects",
    interactionEpoch: 0,
    openPr,
    openIssue,
    selectIssue,
    selectIssueWithAlign,
    setRepoTab,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  for (const spy of sized.splice(0)) spy.mockRestore();
});

describe("a card whose open lands in another clone", () => {
  it.each([
    ["issue", WIDGETS_ISSUE, openIssue],
    ["pull request", WIDGETS_PR, openPr],
  ] as const)(
    "N2: the %s adds the clone's tab, then lands through the plain click's navigator without re-pointing",
    async (_label, item, navigator) => {
      const h = renderOpen();
      openNewTab(h, item);
      await pending[0].settle({
        kind: "local",
        side: "origin",
        path: "C:/src/widgets",
        name: "widgets-main",
      });
      expect(nt.keep).toHaveBeenCalledTimes(1);
      expect(nt.keep).toHaveBeenCalledWith({
        path: "C:/src/widgets",
        name: "widgets-main",
      });
      // Nothing lands before the add settles.
      expect(navigator).not.toHaveBeenCalled();
      await keeps[0](WIDGETS_TAB);
      expect(navigator).toHaveBeenCalledTimes(1);
      const arg = navigator.mock.calls[0][0] as Record<string, unknown>;
      expect(arg.departure).toBe(NEW_TAB_DEPARTURE);
      expect(arg.repoPath).toBe(nt.keep.mock.calls[0][0].path);
      // The same landing a plain click makes.
      openPlain(h, item);
      await pending[1].settle({
        kind: "local",
        side: "origin",
        path: "C:/src/widgets",
        name: "widgets-main",
      });
      expect(navigator).toHaveBeenCalledTimes(2);
      expect(nt.keep).toHaveBeenCalledTimes(1);
      expect(plainFields(navigator, 0)).toEqual(plainFields(navigator, 1));
      expect(navigator.mock.calls[1][0].departure).not.toBe(NEW_TAB_DEPARTURE);
    },
  );

  it.each(["late", "failed"] as const)(
    "N4: an add that ends %s opens nothing",
    async (result) => {
      const h = renderOpen();
      openNewTab(h, WIDGETS_ISSUE);
      await pending[0].settle({
        kind: "local",
        side: "origin",
        path: "C:/src/widgets",
        name: "widgets",
      });
      await keeps[0](result);
      expectNoNavigation();
      expect(opened).not.toHaveBeenCalled();
    },
  );

  it("a resolve that ends in the browser adds no tab", async () => {
    const h = renderOpen();
    openNewTab(h, WIDGETS_ISSUE);
    await pending[0].settle({ kind: "browser", reason: "unproven" });
    expect(nt.keep).not.toHaveBeenCalled();
    expect(opened).toHaveBeenCalledTimes(1);
    expectNoNavigation();
  });

  it("a browser card ignores the mode", () => {
    const h = renderOpen();
    openNewTab(h, GIZMOS_ISSUE);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(opened).toHaveBeenCalledTimes(1);
  });
});

describe("a card of the open repository", () => {
  const SAME_TURN = [
    ["a here issue", HERE_ISSUE, selectIssueWithAlign],
    ["a here pull request", HERE_PR, openPr],
    ["a lens card", UP_ISSUE, openIssue],
  ] as const;

  it.each(SAME_TURN)(
    "N3: %s requests the add and opens at once",
    (_label, item, navigator) => {
      const h = renderOpen();
      openNewTab(h, item);
      expect(nt.keep).toHaveBeenCalledTimes(1);
      expect(nt.keep).toHaveBeenCalledWith({ path: REPO, name: "harbor" });
      expect(navigator).toHaveBeenCalledTimes(1);
      expect(nt.keep.mock.invocationCallOrder[0]).toBeLessThan(
        navigator.mock.invocationCallOrder[0],
      );
    },
  );

  for (const result of ["late", "failed"] as const) {
    it.each(SAME_TURN)(
      `N13: %s stays opened after the add ends ${result}`,
      async (_label, item, navigator) => {
        const h = renderOpen();
        openNewTab(h, item);
        // The open is made in the press's turn, the add still pending.
        expect(navigator).toHaveBeenCalledTimes(1);
        expect(keeps).toHaveLength(1);
        await keeps[0](result);
        expect(navigator).toHaveBeenCalledTimes(1);
        expect(nt.keep).toHaveBeenCalledTimes(1);
        expect(nt.keep).toHaveBeenCalledWith({ path: REPO, name: "harbor" });
      },
    );
  }
});

// The panel: the menu row and the middle-click on the board layout's cards.

const PANEL_REPO = "C:/repo";

const READY: ForgeStatus = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "owner/repo",
  host: "github.com",
  login: "me",
  capabilities: {
    pullRequests: true,
    draftPrs: true,
    issues: true,
    labels: true,
    milestones: true,
    reactions: true,
    discussions: true,
    stars: true,
    ci: true,
    webhooks: true,
    approvals: true,
    securityFindings: true,
  },
  implemented: {} as ForgeImplemented,
};

const BOARD = [
  card("B1", issue("owner/repo", 1)),
  card("B2", issue("owner/repo", 2)),
  card("B3", {
    kind: "draft",
    id: "D3",
    title: "A note",
    body: "",
    assignees: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }),
  card("B4", issue("acme/gizmos", 4)),
];

/** Two date fields, so a roadmap view seeds them and draws its bars. */
const DATE_FIELDS: ProjectFieldDef[] = [
  { kind: "date", id: "F_START", name: "Start", isIssueField: false },
  { kind: "date", id: "F_TARGET", name: "Target", isIssueField: false },
];

const DATED_BOARD = BOARD.map((item) => ({
  ...item,
  fieldValues: DATE_FIELDS.map((def, i) => ({
    kind: "date" as const,
    fieldId: def.id,
    fieldName: def.name,
    date: i === 0 ? "2026-01-05" : "2026-01-20",
    isIssueField: false,
  })),
}));

/** A saved view drawn in a rows layout, named after it. */
function rowsView(layout: "table" | "roadmap"): ProjectViewDef {
  return {
    id: `V_${layout}`,
    name: `The ${layout} view`,
    layout,
    filter: null,
    groupFieldIds: [],
    verticalGroupFieldIds: [],
    sortBy: [],
    visibleFieldIds: DATE_FIELDS.map((def) => def.id),
  };
}

/** Saved views and fields for the rows layouts; the board draws without them. */
interface BoardExtras {
  items?: BoardItem[];
  fields?: ProjectFieldDef[];
  views?: ProjectViewDef[];
}

function mockBoard({ items = BOARD, fields = [], views = [] }: BoardExtras) {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(READY);
  vi.mocked(ghTokenScopes).mockResolvedValue({
    scopes: ["repo", "project"],
    classic: true,
  });
  vi.mocked(ghProjectsAvailable).mockResolvedValue({
    projects: [
      {
        id: "P1",
        title: "Roadmap",
        number: 1,
        closed: false,
        viewerCanUpdate: true,
        viewerCanClose: true,
        viewerCanReopen: true,
      },
    ],
    truncated: false,
    repositoryId: "R1",
    repositoryNameWithOwner: "owner/repo",
    ownerId: "O1",
    ownerLogin: "owner",
  });
  vi.mocked(ghProjectFields).mockResolvedValue({ fields, truncated: false });
  vi.mocked(ghProjectViews).mockResolvedValue({ views, truncated: false });
  vi.mocked(ghProjectStatusUpdates).mockResolvedValue({
    updates: [],
    totalCount: 0,
    truncated: false,
  });
  vi.mocked(ghProjectItems).mockResolvedValue({
    items,
    totalCount: items.length,
    truncated: false,
    endCursor: null,
  });
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(gitRemoteUrl).mockResolvedValue(
    "https://github.com/owner/repo.git",
  );
  vi.mocked(repoOriginPath).mockResolvedValue({
    host: "github.com",
    authority: "github.com",
    path: "owner/repo",
    provider: "github",
  });
}

/** The columns virtualize their cards: a box with a size draws them. */
const sized: { mockRestore: () => void }[] = [];

async function renderPanel(extras: BoardExtras = {}) {
  vi.useRealTimers();
  mockBoard(extras);
  for (const prop of ["clientHeight", "clientWidth"] as const)
    sized.push(
      vi.spyOn(HTMLElement.prototype, prop, "get").mockReturnValue(800),
    );
  useUiStore.setState({ repoPath: PANEL_REPO, repoName: "repo" });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { container } = render(
    <QueryClientProvider client={client}>
      <ProjectsBoardPanel repoPath={PANEL_REPO} active />
    </QueryClientProvider>,
  );
  await waitFor(
    () =>
      expect(
        container.querySelector('[data-item-id="B4"]'),
        container.textContent?.slice(0, 400),
      ).not.toBeNull(),
    { timeout: 4000 },
  );
  const cardEl = (id: string) =>
    container.querySelector<HTMLElement>(
      `[data-item-id="${id}"]`,
    ) as HTMLElement;
  const layout = container.querySelector<HTMLElement>(
    '[data-board-layout="board"]',
  ) as HTMLElement;
  return { cardEl, layout, container };
}

/** A middle press, `buttons` the mask held during it, released on `up`. Whether
 *  the press was default-prevented. */
function middleClick(down: Element, up: Element = down, buttons = 4): boolean {
  const notPrevented = fireEvent.mouseDown(down, { button: 1, buttons });
  fireEvent.mouseUp(up, { button: 1, buttons: buttons & ~4 });
  up.dispatchEvent(
    new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
  );
  return !notPrevented;
}

describe("the board's card menu", () => {
  it("N1: draws Open in new tab first on a card that opens here, none on a draft or a browser card", async () => {
    const { cardEl } = await renderPanel();
    const user = userEvent.setup();
    await user.pointer({ keys: "[MouseRight]", target: cardEl("B1") });
    let menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem")[0]).toHaveTextContent(
      OPEN_IN_NEW_TAB,
    );
    await user.click(
      within(menu).getByRole("menuitem", { name: OPEN_IN_NEW_TAB }),
    );
    expect(nt.keep).toHaveBeenCalledWith({ path: PANEL_REPO, name: "repo" });
    expect(selectIssueWithAlign).toHaveBeenCalledWith({
      kind: "remote",
      id: "1",
    });
    expect(selectIssue).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    for (const id of ["B3", "B4"]) {
      await user.pointer({ keys: "[MouseRight]", target: cardEl(id) });
      menu = await screen.findByRole("menu");
      expect(
        within(menu).queryByRole("menuitem", { name: OPEN_IN_NEW_TAB }),
      ).toBeNull();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
  });

  it("N6: holds the row with its reason while a tab add runs, and a middle-click does nothing", async () => {
    nt.busy = true;
    const { cardEl } = await renderPanel();
    const user = userEvent.setup();
    await user.pointer({ keys: "[MouseRight]", target: cardEl("B1") });
    const menu = await screen.findByRole("menu");
    const row = within(menu).getAllByRole("menuitem")[0];
    expect(row).toHaveTextContent(OPEN_IN_NEW_TAB_HELD);
    expect(row).toHaveAttribute("aria-disabled", "true");
    await user.click(row);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(middleClick(cardEl("B1"))).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(selectIssue).not.toHaveBeenCalled();
    expect(selectIssueWithAlign).not.toHaveBeenCalled();
  });

  it("N6: the row a press picked keeps its label while its menu closes, though the add it started now runs", async () => {
    const { cardEl } = await renderPanel();
    const user = userEvent.setup();
    await user.pointer({ keys: "[MouseRight]", target: cardEl("B1") });
    const menu = await screen.findByRole("menu");
    const row = within(menu).getByRole("menuitem", { name: OPEN_IN_NEW_TAB });
    // The press starts the add, which is still running when the menu closes.
    nt.keep.mockImplementation(() => {
      nt.setBusy(true);
      return new Promise<KeepResult>(() => undefined);
    });
    // The row as each mutation leaves it, from the press until it unmounts.
    const closing: { open: boolean; label: string | null; held: boolean }[] =
      [];
    const watch = new MutationObserver(() => {
      if (row.isConnected)
        closing.push({
          open: menu.hasAttribute("data-open"),
          label: row.textContent,
          held: row.getAttribute("aria-disabled") === "true",
        });
    });
    watch.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    fireEvent.click(row);
    await waitFor(() => expect(row.isConnected).toBe(false));
    watch.disconnect();
    expect(nt.keep).toHaveBeenCalledTimes(1);
    // The closing popup was drawn at least once after the press.
    expect(closing.filter((s) => !s.open).length).toBeGreaterThan(0);
    expect(closing).toEqual(
      closing.map((s) => ({
        open: s.open,
        label: OPEN_IN_NEW_TAB,
        held: false,
      })),
    );
  });
});

describe("the board's middle-click", () => {
  it("N7: a middle-click on a card does what the menu row does, its press prevented", async () => {
    const { cardEl } = await renderPanel();
    expect(middleClick(cardEl("B2"))).toBe(true);
    expect(nt.keep).toHaveBeenCalledTimes(1);
    expect(nt.keep).toHaveBeenCalledWith({ path: PANEL_REPO, name: "repo" });
    expect(selectIssueWithAlign).toHaveBeenCalledWith({
      kind: "remote",
      id: "2",
    });
    expect(selectIssue).not.toHaveBeenCalled();
    expect(setRepoTab).toHaveBeenCalledWith("issues");
  });

  it("N7: released on another card, or on a draft or a browser card, it opens nothing", async () => {
    const { cardEl } = await renderPanel();
    middleClick(cardEl("B1"), cardEl("B2"));
    expect(middleClick(cardEl("B3"))).toBe(true);
    expect(middleClick(cardEl("B4"))).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(selectIssue).not.toHaveBeenCalled();
    expect(selectIssueWithAlign).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  });

  it("N8: a middle press with the left button held opens nothing", async () => {
    const { cardEl } = await renderPanel();
    expect(middleClick(cardEl("B1"), cardEl("B1"), 5)).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(selectIssue).not.toHaveBeenCalled();
    expect(selectIssueWithAlign).not.toHaveBeenCalled();
  });

  it("N8: a middle press off a card is left to the webview, and opens nothing", async () => {
    const { layout } = await renderPanel();
    expect(middleClick(layout)).toBe(false);
    const header = layout.querySelector("[data-column-index]") as HTMLElement;
    expect(header).not.toBeNull();
    expect(middleClick(header)).toBe(false);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(selectIssue).not.toHaveBeenCalled();
    expect(selectIssueWithAlign).not.toHaveBeenCalled();
  });

  it.each([
    ["a table row", "table", "[data-table-cell]"],
    ["a roadmap bar", "roadmap", "[data-roadmap-mark]"],
  ] as const)(
    "N8: a middle press on %s is left to the webview, and opens nothing",
    async (_label, layout, target) => {
      const { container } = await renderPanel({
        items: DATED_BOARD,
        fields: DATE_FIELDS,
        views: [rowsView(layout)],
      });
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "View options" }));
      const options = await screen.findByRole("dialog");
      await user.click(
        await within(options).findByText(`The ${layout} view`, {
          selector: "label span",
        }),
      );
      await user.keyboard("{Escape}");
      const el = await waitFor(() => {
        const found = container.querySelector(
          `[data-board-layout="${layout}"] [data-item-id="B1"] ${target}`,
        );
        expect(found).not.toBeNull();
        return found as HTMLElement;
      });
      expect(middleClick(el)).toBe(false);
      expect(nt.keep).not.toHaveBeenCalled();
      expect(selectIssue).not.toHaveBeenCalled();
      expect(selectIssueWithAlign).not.toHaveBeenCalled();
      expect(opened).not.toHaveBeenCalled();
    },
  );
});
