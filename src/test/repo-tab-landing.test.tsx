import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearTabOpenState,
  openingIdentity,
} from "@/features/repo-tabs/tab-open-state";
import {
  LANDING_GRACE_MS,
  useOpenInNewTab,
  useOpenTab,
} from "@/features/repo-tabs/use-tab-open";
import {
  claimRepoOpen,
  useOpenRepoByPath,
} from "@/features/repository/useOpenRepoByPath";
import { track } from "@/lib/analytics";
import type { RepoInfo } from "@/lib/git/types";
import type { UserWorktree } from "@/lib/git/worktree";
import type { LastCheckoutEntry } from "@/lib/last-checkout/store";
import type {
  DepartureCell,
  RepoTabEntry,
  RetargetPlan,
} from "@/lib/repo-tabs/store";
import type { RecentRepo } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import {
  __resetRepoPlacesForTests,
  takeRepoPlace,
} from "@/lib/stores/repo-place";
import { useUiStore } from "@/lib/stores/ui";

// A tab pick and a recents click on the repository's main row land in the same
// checkout: both entry points run over the REAL recents route, with the seams
// it crosses mocked as src/test/reopen-redirect.test.tsx mocks them.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  /** The identities read so far, by folded path: the session memo's answers. */
  known: new Map<string, string>(),
  records: [] as readonly LastCheckoutEntry[],
  add: vi.fn<(repo: { path: string; name: string }) => Promise<RepoTabEntry>>(),
  route: vi.fn<(...args: unknown[]) => void>(),
  validate: vi.fn<(path: string) => Promise<RepoInfo>>(),
  list: vi.fn<(repo: string) => Promise<UserWorktree[]>>(),
  identity: vi.fn<(repo: string) => Promise<string>>(),
  addRecent: vi.fn<(row: { path: string; name: string }) => Promise<void>>(),
  openRepo:
    vi.fn<
      (
        info: RepoInfo,
        opts?: { onApplied?: () => void; retarget?: RetargetPlan },
      ) => void
    >(),
  capture: vi.fn<(fromPath: string | null) => DepartureCell>(),
  plan: vi.fn<
    (
      from: DepartureCell | string | null,
      target: { path: string; name?: string },
      mode: "open" | "history",
    ) => RetargetPlan | null
  >(),
  warm: vi.fn<() => Promise<void>>(),
}));

const fold = (p: string) => p.replace(/\\/g, "/").toLowerCase();

/** A departure as the store captures it: judged against the tabs at the call. */
function captureAt(fromPath: string | null): DepartureCell {
  const identity = fromPath === null ? undefined : h.known.get(fold(fromPath));
  const tab =
    fromPath === null
      ? null
      : (h.tabs.find((t) => fold(t.path) === fold(fromPath)) ??
        h.tabs.find((t) => t.identity === identity) ??
        null);
  return {
    path: fromPath,
    state: () => (tab === null ? "none" : "cell"),
    tab: () => (tab !== null && h.tabs.includes(tab) ? tab : null),
    settled: Promise.resolve(),
  };
}

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: (path: string) => h.validate(path),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: (repo: string) => h.list(repo),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (repo: string) => {
    const identity = await h.identity(repo);
    h.known.set(fold(repo), identity);
    return identity;
  },
  repoIdentityUnmemoized: (repo: string) => h.identity(repo),
  peekRepoIdentity: (repo: string) => h.known.get(fold(repo)),
}));
vi.mock("@/lib/git/identity-memo", () => ({
  ttlMemo: () => ({
    get: () =>
      Promise.reject(new Error("the memo's resolve is not under test")),
    peek: () => undefined,
    within: () => undefined,
  }),
}));
vi.mock("@/lib/last-checkout/store", () => ({
  getLastCheckoutSnapshot: () => h.records,
  lastCheckoutReady: () => Promise.resolve(),
  refreshLastCheckout: () => Promise.resolve(),
  subscribeLastCheckout: () => () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAddRecentRepo: () => ({ mutateAsync: h.addRecent }),
  useRemoveRecentRepo: () => ({ mutateAsync: vi.fn() }),
  useRelocateRecentRepo: () => ({ mutateAsync: vi.fn() }),
  useSettings: () => ({ data: undefined }),
}));
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    // The mock's own promise, so a reaction a test attaches to it runs right
    // after the route's continuation.
    warmRepoShell: () => h.warm(),
  }),
);
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  getRepoTabs: () => h.tabs,
  tabInstanceListed: (id: string) => {
    const t = h.tabs.find((x) => x.identity === id);
    return () => t !== undefined && h.tabs.includes(t);
  },
  tabForPath: (path: string | null) => {
    if (path === null) return null;
    const identity = h.known.get(fold(path));
    return (
      h.tabs.find((t) => fold(t.path) === fold(path)) ??
      h.tabs.find((t) => t.identity === identity) ??
      null
    );
  },
  addRepoTab: (repo: { path: string; name: string }) => h.add(repo),
  captureDeparture: (...a: Parameters<typeof h.capture>) => h.capture(...a),
  planRetarget: (...a: Parameters<typeof h.plan>) => h.plan(...a),
}));
// The real recents route, its calls recorded.
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("@/features/repository/useOpenRepoByPath")
    >();
  return {
    ...real,
    useOpenRepoByPath: () => {
      const route = real.useOpenRepoByPath();
      return (...args: Parameters<typeof route>) => {
        h.route(...args);
        return route(...args);
      };
    },
  };
});

const MAIN: RepoInfo = { root: "C:\\repos\\demo", name: "demo" };
const WT: RepoInfo = { root: "C:\\repos\\demo-wt", name: "demo-wt" };
const OTHER: RepoInfo = { root: "C:\\repos\\other", name: "other" };
const ID = "C:/repos/demo/.git";
const REPOS = [MAIN, WT, OTHER];
const ROW: RecentRepo = {
  path: MAIN.root,
  name: "demo",
  lastOpenedAt: "2026-12-01T00:00:00Z",
};
const TAB: RepoTabEntry = { identity: ID, path: MAIN.root, name: "demo" };
const LIVE_RECORD: LastCheckoutEntry = {
  identity: ID,
  path: "C:/repos/demo-wt",
  mainPath: "C:/repos/demo",
  at: 1,
};

function wt(path: string, isMain = false): UserWorktree {
  return {
    path,
    branch: "b",
    head: "a".repeat(40),
    isMain,
    isDetached: false,
    isLocked: false,
    lockReason: "",
    lastActivityMs: null,
  };
}

const realOpenRepo = useUiStore.getState().openRepo;

function entryPoints(...rows: RecentRepo[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, { recentRepos: rows });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    () => ({
      click: useOpenRepoByPath(),
      pick: useOpenTab(),
      newTab: useOpenInNewTab(),
    }),
    { wrapper },
  ).result.current;
}

/** The `openRepo` argument of a recents click on `row` and of a pick of `tab`,
 *  each from the Welcome screen; `between` runs after the click. */
async function bothLand(
  row: RecentRepo,
  tab: RepoTabEntry,
  between?: () => void,
) {
  const { click, pick } = entryPoints(row);
  await expect(click(row.path)).resolves.toBe(true);
  const clicked = h.openRepo.mock.calls.at(-1)?.[0];
  h.openRepo.mockClear();
  between?.();
  useUiStore.setState({ repoPath: null, view: "welcome" });
  await expect(pick(tab, { via: "tab" })).resolves.toBe("opened");
  const picked = h.openRepo.mock.calls.at(-1)?.[0];
  return { clicked, picked };
}

beforeEach(() => {
  useUiStore.setState({
    repoPath: null,
    repoName: null,
    view: "welcome",
    settingsLeaveGuard: null,
    openRepo: h.openRepo,
  });
  clearTabOpenState();
  h.tabs = [TAB];
  h.known.clear();
  h.records = [LIVE_RECORD];
  h.add.mockReset();
  h.add.mockImplementation(async () => {
    if (!h.tabs.includes(TAB)) h.tabs = [...h.tabs, TAB];
    return TAB;
  });
  h.route.mockReset();
  h.validate.mockReset();
  h.validate.mockImplementation(async (path) => {
    const hit = REPOS.find((r) => fold(r.root) === fold(path));
    if (!hit) throw { kind: "notARepo", message: `${path} is not a repo` };
    return hit;
  });
  h.list.mockReset();
  h.list.mockResolvedValue([wt("C:/repos/demo", true), wt("C:/repos/demo-wt")]);
  h.identity.mockReset();
  h.identity.mockImplementation(async (repo) =>
    fold(repo).startsWith("c:/repos/demo") ? ID : "C:/repos/other/.git",
  );
  h.addRecent.mockReset();
  h.addRecent.mockResolvedValue(undefined);
  h.openRepo.mockReset();
  h.capture.mockReset();
  h.capture.mockImplementation(captureAt);
  h.plan.mockReset();
  h.plan.mockReturnValue(null);
  h.warm.mockReset();
  h.warm.mockResolvedValue(undefined);
  vi.mocked(track).mockClear();
});

describe("a tab pick lands where a recents click on its main row lands", () => {
  it("a record naming a live linked worktree", async () => {
    const { clicked, picked } = await bothLand(ROW, TAB);
    expect(clicked).toEqual(WT);
    // Both entry points passed the same openRepo argument.
    expect(picked).toEqual(clicked);
  });

  it("a record whose worktree is no longer listed: both land on main", async () => {
    h.list.mockResolvedValue([wt("C:/repos/demo", true)]);
    const { clicked, picked } = await bothLand(ROW, TAB);
    expect(clicked).toEqual(MAIN);
    expect(picked).toEqual(clicked);
  });

  it("no record", async () => {
    h.records = [];
    const { clicked, picked } = await bothLand(ROW, TAB);
    expect(clicked).toEqual(MAIN);
    expect(picked).toEqual(clicked);
  });

  it("a record whose main path is another folder", async () => {
    h.records = [{ ...LIVE_RECORD, mainPath: "C:/repos/elsewhere" }];
    const { clicked, picked } = await bothLand(ROW, TAB);
    expect(clicked).toEqual(MAIN);
    expect(picked).toEqual(clicked);
  });

  it("a tab spelled with forward slashes while its row uses backslashes and another case", async () => {
    const row: RecentRepo = { ...ROW, path: "C:\\Repos\\Demo" };
    const tab: RepoTabEntry = { ...TAB, path: "C:/repos/demo" };
    const { clicked, picked } = await bothLand(row, tab, () =>
      h.validate.mockClear(),
    );
    expect(clicked).toEqual(WT);
    expect(picked).toEqual(clicked);
    // The pick went through the row's own spelling.
    expect(h.addRecent.mock.calls.map(([r]) => r.path)).toEqual([
      MAIN.root,
      MAIN.root,
    ]);
    expect(h.validate.mock.calls[0]?.[0]).toBe("C:\\Repos\\Demo");
  });
});

describe("a row pick opens the row that was clicked", () => {
  const WT_ROW: RecentRepo = { ...ROW, path: WT.root, name: "demo-wt" };
  const opened = () => h.openRepo.mock.calls.map(([info]) => info);

  it("a linked row of the open, tabbed repository opens that row, with no second tab", async () => {
    useUiStore.setState({
      repoPath: MAIN.root,
      repoName: "demo",
      view: "repo",
    });
    const { newTab } = entryPoints(ROW, WT_ROW);
    await expect(newTab({ path: WT.root, name: "demo-wt" })).resolves.toBe(
      true,
    );
    expect(h.add).toHaveBeenCalledExactlyOnceWith({
      path: WT.root,
      name: "demo-wt",
    });
    expect(h.route).toHaveBeenCalledExactlyOnceWith(
      WT.root,
      "recent",
      expect.any(Function),
      { preferMain: false, tab: "pick" },
    );
    expect(opened()).toEqual([WT]);
    expect(h.tabs).toEqual([TAB]);
  });

  it("from an untabbed repository, keeps it, adds the tab and opens the linked row", async () => {
    h.tabs = [];
    h.records = [];
    const OTHER_TAB: RepoTabEntry = {
      identity: "C:/repos/other/.git",
      path: OTHER.root,
      name: "other",
    };
    h.add.mockImplementation(async (repo) => {
      const added = fold(repo.path) === fold(OTHER.root) ? OTHER_TAB : TAB;
      if (!h.tabs.includes(added)) h.tabs = [...h.tabs, added];
      return added;
    });
    useUiStore.setState({
      repoPath: OTHER.root,
      repoName: "other",
      view: "repo",
    });
    const { newTab } = entryPoints(ROW, WT_ROW);
    await expect(newTab({ path: WT.root, name: "demo-wt" })).resolves.toBe(
      true,
    );
    expect(h.add.mock.calls.map(([repo]) => repo)).toEqual([
      { path: OTHER.root, name: "other" },
      { path: WT.root, name: "demo-wt" },
    ]);
    expect(h.tabs).toEqual([OTHER_TAB, TAB]);
    expect(h.route.mock.calls.map(([path]) => path)).toEqual([WT.root]);
    expect(opened()).toEqual([WT]);
  });

  it("the main row with Shift from inside its linked worktree opens main", async () => {
    useUiStore.setState({
      repoPath: WT.root,
      repoName: "demo-wt",
      view: "repo",
    });
    const { newTab } = entryPoints(ROW, WT_ROW);
    await expect(
      newTab({ path: MAIN.root, name: "demo" }, { preferMain: true }),
    ).resolves.toBe(true);
    expect(h.route).toHaveBeenCalledExactlyOnceWith(
      MAIN.root,
      "recent",
      expect.any(Function),
      { preferMain: true, tab: "pick" },
    );
    expect(opened()).toEqual([MAIN]);
  });

  describe("from another, tabbed repository", () => {
    const OTHER_TAB: RepoTabEntry = {
      identity: "C:/repos/other/.git",
      path: OTHER.root,
      name: "other",
    };
    beforeEach(() => {
      h.tabs = [TAB, OTHER_TAB];
      useUiStore.setState({
        repoPath: OTHER.root,
        repoName: "other",
        view: "repo",
      });
    });

    it("the main row from another repository opens the linked worktree its record names", async () => {
      const { newTab } = entryPoints(ROW, WT_ROW);
      await expect(newTab({ path: MAIN.root, name: "demo" })).resolves.toBe(
        true,
      );
      expect(h.route).toHaveBeenCalledExactlyOnceWith(
        MAIN.root,
        "recent",
        expect.any(Function),
        { preferMain: false, tab: "pick" },
      );
      expect(opened()).toEqual([WT]);
    });

    it("the main row with Shift from another repository opens main", async () => {
      const { newTab } = entryPoints(ROW, WT_ROW);
      await expect(
        newTab({ path: MAIN.root, name: "demo" }, { preferMain: true }),
      ).resolves.toBe(true);
      expect(h.route).toHaveBeenCalledExactlyOnceWith(
        MAIN.root,
        "recent",
        expect.any(Function),
        { preferMain: true, tab: "pick" },
      );
      expect(opened()).toEqual([MAIN]);
    });
  });

  it("the open folder's own row does nothing on the repository view and returns from another screen", async () => {
    useUiStore.setState({
      repoPath: WT.root,
      repoName: "demo-wt",
      view: "repo",
    });
    const { newTab } = entryPoints(ROW, WT_ROW);
    const elsewhere = claimRepoOpen();
    await expect(newTab({ path: WT.root, name: "demo-wt" })).resolves.toBe(
      false,
    );
    expect(elsewhere()).toBe(true);
    useUiStore.setState({ view: "help" });
    await expect(newTab({ path: WT.root, name: "demo-wt" })).resolves.toBe(
      false,
    );
    await vi.waitFor(() => expect(useUiStore.getState().view).toBe("repo"));
    expect(useUiStore.getState().repoPath).toBe(WT.root);
    expect(h.route).not.toHaveBeenCalled();
    expect(opened()).toEqual([]);
  });

  it("the main row from inside its linked worktree, without Shift, opens main", async () => {
    useUiStore.setState({
      repoPath: WT.root,
      repoName: "demo-wt",
      view: "repo",
    });
    const { newTab } = entryPoints(ROW, WT_ROW);
    await expect(newTab({ path: MAIN.root, name: "demo" })).resolves.toBe(true);
    expect(h.route).toHaveBeenCalledExactlyOnceWith(
      MAIN.root,
      "recent",
      expect.any(Function),
      { preferMain: false, tab: "pick" },
    );
    // The record naming the open worktree does not redirect.
    expect(opened()).toEqual([MAIN]);
  });
});

describe("a row pick from inside its own repository", () => {
  const WT_ROW: RecentRepo = { ...ROW, path: WT.root, name: "demo-wt" };
  const tabEvents = () =>
    vi
      .mocked(track)
      .mock.calls.filter(([event]) => event.name === "repo_tab_opened");

  beforeEach(() => {
    useUiStore.setState({
      repoPath: WT.root,
      repoName: "demo-wt",
      view: "repo",
    });
    // The open worktree's identity is already known, as it is once opened.
    h.known.set(fold(WT.root), ID);
  });

  it("stays busy and sends nothing until the open folder leaves the press's folder", async () => {
    const { newTab } = entryPoints(ROW, WT_ROW);
    await expect(newTab({ path: MAIN.root, name: "demo" })).resolves.toBe(true);
    expect(useUiStore.getState().repoPath).toBe(WT.root);
    expect(openingIdentity()).toBe(ID);
    expect(tabEvents()).toEqual([]);
    useUiStore.setState({ repoPath: MAIN.root, repoName: "demo" });
    expect(openingIdentity()).toBeNull();
    expect(tabEvents()).toHaveLength(1);
  });

  it("ends the busy mark at the grace and sends nothing when the folder never changes", async () => {
    const { newTab } = entryPoints(ROW, WT_ROW);
    await expect(newTab({ path: MAIN.root, name: "demo" })).resolves.toBe(true);
    expect(openingIdentity()).toBe(ID);
    await vi.waitFor(() => expect(openingIdentity()).toBeNull(), {
      timeout: LANDING_GRACE_MS * 4,
    });
    expect(tabEvents()).toEqual([]);
  });
});

describe("the route's own behaviour on a tab pick", () => {
  it("raises the Settings leave prompt for a pick from Settings", async () => {
    const guard = vi.fn();
    useUiStore.setState({
      repoPath: OTHER.root,
      repoName: "other",
      view: "settings",
      settingsLeaveGuard: guard,
      openRepo: realOpenRepo,
    });
    const { pick } = entryPoints(ROW);
    await expect(pick(TAB, { via: "tab" })).resolves.toBe("opened");
    expect(guard).toHaveBeenCalledOnce();
    expect(useUiStore.getState().view).toBe("settings");
    expect(useUiStore.getState().repoPath).toBe(OTHER.root);
  });

  describe("a pick held by the Settings leave prompt", () => {
    const tabEvents = () =>
      vi
        .mocked(track)
        .mock.calls.filter(([event]) => event.name === "repo_tab_opened");
    /** Picks the tab from a dirty Settings; returns the held move. */
    async function heldPick() {
      const held: { resume: () => void } = { resume: () => undefined };
      useUiStore.setState({
        repoPath: OTHER.root,
        repoName: "other",
        view: "settings",
        settingsLeaveGuard: (resume: () => void) => {
          held.resume = resume;
        },
        openRepo: realOpenRepo,
      });
      const { pick } = entryPoints(ROW);
      await expect(pick(TAB, { via: "tab" })).resolves.toBe("opened");
      expect(useUiStore.getState().repoPath).toBe(OTHER.root);
      return held;
    }

    it("Y1c: lands as the pick once the prompt lets it through, and sends once", async () => {
      const held = await heldPick();
      // As Settings resumes a move: the guard cleared, then the move at once.
      useUiStore.setState({ settingsLeaveGuard: null });
      held.resume();
      expect(useUiStore.getState().repoPath).toBe(WT.root);
      expect(tabEvents()).toHaveLength(1);
    });

    it("Y1c: a guard cleared with no move run re-arms nothing for a later open", async () => {
      await heldPick();
      useUiStore.setState({ settingsLeaveGuard: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      useUiStore.getState().openRepo(WT);
      expect(useUiStore.getState().repoPath).toBe(WT.root);
      expect(tabEvents()).toEqual([]);
    });

    it("Q1: a guard cleared twice before the resume (a save landing under the prompt) still sends once", async () => {
      const held = await heldPick();
      // The guard effect's cleanup, then the auto-resume: two clears, no move
      // between them.
      useUiStore.setState({ settingsLeaveGuard: null });
      useUiStore.setState({ settingsLeaveGuard: null });
      held.resume();
      expect(useUiStore.getState().repoPath).toBe(WT.root);
      expect(tabEvents()).toHaveLength(1);
    });
  });

  it("a landing sends repo_opened once and repo_tab_opened once", async () => {
    h.openRepo.mockImplementation((info, opts) => {
      useUiStore.setState({ repoPath: info.root, repoName: info.name });
      opts?.onApplied?.();
    });
    const { pick } = entryPoints(ROW);
    await expect(pick(TAB, { via: "overflow" })).resolves.toBe("opened");
    expect(vi.mocked(track).mock.calls.map(([event]) => event)).toEqual([
      { name: "repo_opened", properties: { source: "recent" } },
      {
        name: "repo_tab_opened",
        properties: { via: "overflow", tab_count: 1 },
      },
    ]);
    expect(useUiStore.getState().repoPath).toBe(WT.root);
  });
});

describe("a plain open from a tab looks up the tab it would re-point", () => {
  const OTHER_ROW: RecentRepo = { ...ROW, path: OTHER.root, name: "other" };
  const OTHER_ID = "C:/repos/other/.git";
  const OTHER_TAB: RepoTabEntry = {
    identity: OTHER_ID,
    path: OTHER.root,
    name: "other",
  };
  const ENTRY: RepoTabEntry = OTHER_TAB;
  const secondArg = () => h.openRepo.mock.calls.at(-1)?.[1];
  const eventNames = () =>
    vi.mocked(track).mock.calls.map(([event]) => event.name);
  const gate = () => {
    let open: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  };
  // `land` answers `lands` and records the landing's call.
  const planOf = (
    entry: RepoTabEntry | null,
    settled: Promise<void> = Promise.resolve(),
    lands = false,
  ) => {
    let done = false;
    void settled.then(() => {
      done = true;
    });
    return {
      settled,
      entry: () => (done ? entry : null),
      land: vi.fn<RetargetPlan["land"]>(() => lands),
    } satisfies RetargetPlan;
  };

  beforeEach(() => {
    h.records = [];
    useUiStore.setState({
      repoPath: MAIN.root,
      repoName: "demo",
      view: "repo",
    });
  });

  it("R1: plans beside the warm-up, holds the open on the lookup, then passes the plan", async () => {
    const settled = gate();
    const warm = gate();
    h.warm.mockReturnValue(warm.promise);
    const plan = planOf(ENTRY, settled.promise);
    h.plan.mockReturnValue(plan);
    h.openRepo.mockImplementation((info, opts) => {
      useUiStore.setState({ repoPath: info.root, repoName: info.name });
      opts?.onApplied?.();
    });
    const { click } = entryPoints(ROW, OTHER_ROW);
    const opening = click(OTHER.root);
    await vi.waitFor(() => expect(h.addRecent).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The lookup started while the warm-up still holds, from the click's capture.
    expect(h.capture).toHaveBeenCalledExactlyOnceWith(MAIN.root);
    expect(h.plan).toHaveBeenCalledExactlyOnceWith(
      h.capture.mock.results[0]?.value,
      { path: OTHER.root, name: "other" },
      "open",
    );
    warm.open();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.openRepo).not.toHaveBeenCalled();
    settled.open();
    await expect(opening).resolves.toBe(true);
    expect(h.openRepo).toHaveBeenCalledOnce();
    expect(secondArg()).toEqual({
      onApplied: expect.any(Function),
      retarget: plan,
    });
    expect(secondArg()?.retarget).toBe(plan);
    expect(eventNames()).toEqual(["repo_opened"]);
  });

  it("R1e: the real landing re-points through the plan, with the folder it leaves", async () => {
    const plan = planOf(ENTRY, Promise.resolve(), true);
    h.plan.mockReturnValue(plan);
    __resetRepoPlacesForTests();
    useUiStore.setState({ openRepo: realOpenRepo });
    const { click } = entryPoints(ROW, OTHER_ROW);
    await expect(click(OTHER.root)).resolves.toBe(true);
    expect(useUiStore.getState().repoPath).toBe(OTHER.root);
    expect(plan.land).toHaveBeenCalledExactlyOnceWith(MAIN.root, undefined);
    // Only a re-point marks the new segment and saves no place for the
    // departing tab; the ordinary landing starts over and saves one.
    const { navHistory } = useUiStore.getState();
    expect(navHistory.segments.at(-1)).toMatchObject({
      repoPath: OTHER.root,
      retargeted: true,
    });
    expect(takeRepoPlace(ID)).toBeNull();
  });

  it("R2: no plan passes no retarget key", async () => {
    const { click } = entryPoints(ROW, OTHER_ROW);
    await expect(click(OTHER.root)).resolves.toBe(true);
    expect(h.plan).toHaveBeenCalledOnce();
    expect(secondArg()).toEqual({ onApplied: expect.any(Function) });
    expect(secondArg()).not.toHaveProperty("retarget");
  });

  it("Q4: with no plan, the open follows the warm-up in the same turn, ahead of a claim queued behind it", async () => {
    const warm = gate();
    h.warm.mockReturnValue(warm.promise);
    const { click } = entryPoints(ROW, OTHER_ROW);
    const opening = click(OTHER.root);
    await vi.waitFor(() => expect(h.addRecent).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.plan).toHaveBeenCalledOnce();
    // Attached after the route awaits the warm-up, so it runs right after the
    // route's continuation.
    void warm.promise.then(() => {
      claimRepoOpen();
    });
    warm.open();
    await expect(opening).resolves.toBe(true);
    expect(h.openRepo).toHaveBeenCalledOnce();
  });

  it("R3: a plan with no entry at its settle still travels to the landing", async () => {
    const plan = planOf(null);
    h.plan.mockReturnValue(plan);
    const { click } = entryPoints(ROW, OTHER_ROW);
    await expect(click(OTHER.root)).resolves.toBe(true);
    expect(secondArg()?.retarget).toBe(plan);
  });

  it("R9: plans from the departure captured at the click, before the folder validates", async () => {
    const ZULU_TAB: RepoTabEntry = {
      identity: "C:/repos/zulu/.git",
      path: "C:\\repos\\zulu",
      name: "zulu",
    };
    // The open repository is un-kept beside another tab.
    h.tabs = [ZULU_TAB];
    const validated = gate();
    h.validate.mockImplementation(async () => {
      await validated.promise;
      return OTHER;
    });
    const { click } = entryPoints(ROW, OTHER_ROW);
    const opening = click(OTHER.root);
    await vi.waitFor(() => expect(h.validate).toHaveBeenCalledOnce());
    expect(h.capture).toHaveBeenCalledExactlyOnceWith(MAIN.root);
    const captured = h.capture.mock.results[0]?.value;
    // Keep, pressed while the folder validates.
    h.tabs = [ZULU_TAB, TAB];
    validated.open();
    await expect(opening).resolves.toBe(true);
    expect(h.capture).toHaveBeenCalledOnce();
    expect(h.plan).toHaveBeenCalledExactlyOnceWith(
      captured,
      { path: OTHER.root, name: "other" },
      "open",
    );
    expect(h.plan.mock.calls[0]?.[0]).toBe(captured);
    expect(captured?.state()).toBe("none");
  });

  it("R5: a folder that fails validation opens nothing and plans nothing", async () => {
    h.plan.mockReturnValue(planOf(ENTRY));
    const { click } = entryPoints(ROW, OTHER_ROW);
    await expect(click("C:\\repos\\gone")).resolves.toBe(false);
    expect(h.plan).not.toHaveBeenCalled();
    expect(h.openRepo).not.toHaveBeenCalled();
  });

  it("R5: an open superseded while its lookup settles opens nothing", async () => {
    const settled = gate();
    h.plan.mockReturnValue(planOf(ENTRY, settled.promise));
    const { click } = entryPoints(ROW, OTHER_ROW);
    const opening = click(OTHER.root);
    await vi.waitFor(() => expect(h.plan).toHaveBeenCalledOnce());
    claimRepoOpen();
    settled.open();
    await expect(opening).resolves.toBe(false);
    expect(h.openRepo).not.toHaveBeenCalled();
  });

  describe("a tab pick or new-tab open never plans a re-point", () => {
    let lookup = planOf(null);
    beforeEach(() => {
      // The open repository is tabbed; R7 and R8 close the pick's tab mid-hold.
      h.tabs = [OTHER_TAB, TAB];
      h.records = [LIVE_RECORD];
      // A lookup that would resolve the landing's entry and re-point if asked.
      lookup = planOf(
        { identity: ID, path: WT.root, name: "demo-wt" },
        Promise.resolve(),
        true,
      );
      h.plan.mockReturnValue(lookup);
      useUiStore.setState({
        repoPath: OTHER.root,
        repoName: "other",
        view: "repo",
        openRepo: realOpenRepo,
      });
    });
    const closeDuringHold = () => {
      const hold = gate();
      h.addRecent.mockImplementation(async () => {
        await hold.promise;
      });
      return async () => {
        await vi.waitFor(() => expect(h.addRecent).toHaveBeenCalled());
        h.tabs = [OTHER_TAB];
        hold.open();
      };
    };

    it("R7: a tab pick", async () => {
      const release = closeDuringHold();
      const { pick } = entryPoints(ROW);
      const picked = pick(TAB, { via: "tab" });
      await release();
      await expect(picked).resolves.toBe("superseded");
      expect(useUiStore.getState().repoPath).toBe(OTHER.root);
      expect(h.plan).not.toHaveBeenCalled();
      expect(lookup.land).not.toHaveBeenCalled();
      expect(h.tabs).toEqual([OTHER_TAB]);
    });

    it("R8: a new-tab row pick", async () => {
      const release = closeDuringHold();
      const { newTab } = entryPoints(ROW);
      const picked = newTab({ path: MAIN.root, name: "demo" });
      await release();
      await expect(picked).resolves.toBe(false);
      expect(useUiStore.getState().repoPath).toBe(OTHER.root);
      expect(h.add).toHaveBeenCalledExactlyOnceWith({
        path: MAIN.root,
        name: "demo",
      });
      expect(h.plan).not.toHaveBeenCalled();
      expect(lookup.land).not.toHaveBeenCalled();
      expect(h.tabs).toEqual([OTHER_TAB]);
    });

    it("R7b: a tab pick that lands", async () => {
      const { pick } = entryPoints(ROW);
      await expect(pick(TAB, { via: "tab" })).resolves.toBe("opened");
      expect(useUiStore.getState().repoPath).toBe(WT.root);
      expect(h.plan).not.toHaveBeenCalled();
      expect(lookup.land).not.toHaveBeenCalled();
    });

    it("R8b: a new-tab row pick that lands", async () => {
      const { newTab } = entryPoints(ROW);
      await expect(newTab({ path: MAIN.root, name: "demo" })).resolves.toBe(
        true,
      );
      expect(useUiStore.getState().repoPath).toBe(WT.root);
      expect(h.plan).not.toHaveBeenCalled();
      expect(lookup.land).not.toHaveBeenCalled();
    });
  });
});
