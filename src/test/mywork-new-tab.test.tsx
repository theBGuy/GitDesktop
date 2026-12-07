import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { MyWorkScreen } from "@/features/mywork/MyWorkScreen";
import {
  OPEN_IN_NEW_TAB,
  OPEN_IN_NEW_TAB_HELD,
} from "@/features/repo-tabs/strings";
import { NEW_TAB_DEPARTURE } from "@/features/repo-tabs/use-tab-open";
import { forgePrHeadRef, repoOriginPath, validateRepo } from "@/lib/git/api";
import type { MyWorkItem, RepoInfo, RepoOrigin } from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";
import type { RecentRepo } from "@/lib/settings/api";
import { useUiStore } from "@/lib/stores/ui";

type AddOutcome = RepoTabEntry | "late" | "failed";

const data = vi.hoisted(() => ({
  items: [] as MyWorkItem[],
  recents: [] as RecentRepo[],
}));

// The keep-then-add is mocked: its own behaviour is pinned with the real tab
// store in repo-tab-open.test.tsx. A mocked add never raises the real busy
// counter, so both busy reads are mocked beside it.
const nt = vi.hoisted(() => ({
  keep: vi.fn<(repo: { path: string; name: string }) => Promise<AddOutcome>>(),
  busy: false,
}));
vi.mock("@/features/repo-tabs/use-tab-open", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repo-tabs/use-tab-open")
  >()),
  keepThenAddTab: (repo: { path: string; name: string }) => nt.keep(repo),
  newTabAddBusy: () => nt.busy,
  useNewTabAddBusy: () => nt.busy,
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useMyWorkSources: () => ({
    data: { github: true, gitlab: false, bitbucket: false },
    isPending: false,
    isSuccess: true,
    isError: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  }),
  useForgeMyWork: (provider: string) =>
    provider === "github"
      ? {
          data: { items: data.items, truncated: false },
          isPending: false,
          isSuccess: true,
          isError: false,
          isPaused: false,
          isFetching: false,
          isPlaceholderData: false,
          error: null,
          refetch: vi.fn(),
        }
      : {
          data: undefined,
          isPending: true,
          isSuccess: false,
          isError: false,
          isPaused: false,
          isFetching: false,
          isPlaceholderData: false,
          error: null,
          refetch: vi.fn(),
        },
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { recentRepos: data.recents } }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: vi.fn(),
  repoOriginPath: vi.fn(),
  forgePrHeadRef: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));
// Always granted: these cases see only the screen's own generation.
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/useOpenRepoByPath")
  >()),
  claimRepoOpen: () => () => true,
}));
// The opener plugin calls Tauri directly, past the test transport.
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

const validate = vi.mocked(validateRepo);
const origin = vi.mocked(repoOriginPath);
const headRef = vi.mocked(forgePrHeadRef);
const worktrees = vi.mocked(listUserWorktrees);
const opened = vi.mocked(openUrl);
const openPr = vi.fn();
const openIssue = vi.fn();

const item = (
  repoName: string,
  number: number,
  isPullRequest: boolean,
  updatedAt: string,
): MyWorkItem => ({
  number,
  title: `${repoName} ${number}`,
  isPullRequest,
  isDraft: false,
  repoFullName: `acme/${repoName}`,
  repoOwner: "acme",
  repoName,
  host: "github.com",
  url: `https://github.com/acme/${repoName}/${isPullRequest ? "pull" : "issues"}/${number}`,
  updatedAt,
  provider: "github",
  reviewState: "none",
});

const recent = (repoName: string): RecentRepo => ({
  path: `C:/src/${repoName}`,
  name: repoName,
  lastOpenedAt: "2026-01-01T00:00:00Z",
  host: "github.com",
  owner: "acme",
  repoName,
  provider: "github",
});

const proven = (path: string): RepoOrigin => ({
  host: "github.com",
  authority: "github.com",
  path: `acme/${path.split("/").at(-1)}`,
  provider: "github",
});

const tabOf = (path: string, name: string): RepoTabEntry => ({
  identity: path.toLowerCase(),
  path,
  name,
});

/** The add's outcome, settled by the case. */
function pendingAdd() {
  let settle: (outcome: AddOutcome) => void = () => undefined;
  const promise = new Promise<AddOutcome>((resolve) => {
    settle = resolve;
  });
  nt.keep.mockImplementationOnce(() => promise);
  return (outcome: AddOutcome) =>
    act(async () => {
      settle(outcome);
      await vi.advanceTimersByTimeAsync(0);
    });
}

beforeEach(() => {
  vi.useFakeTimers();
  nt.keep.mockReset();
  nt.busy = false;
  validate.mockReset().mockImplementation(
    async (p): Promise<RepoInfo> => ({
      root: p,
      name: p.split("/").at(-1) ?? p,
    }),
  );
  origin.mockReset().mockImplementation(async (p) => proven(p));
  headRef.mockReset();
  worktrees.mockReset().mockResolvedValue([]);
  opened.mockReset().mockResolvedValue(undefined);
  openPr.mockReset();
  openIssue.mockReset();
  useUiStore.setState({
    view: "mywork",
    openPr,
    openIssue,
    repoPath: "C:/src/home",
    repoName: "home",
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useUiStore.setState({ repoPath: null, repoName: null });
});

function renderScreen() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MyWorkScreen />
    </QueryClientProvider>,
  );
  const input = screen.getByRole("combobox", { name: "Filter your work" });
  input.focus();
  return input;
}

const rowOf = (it: MyWorkItem) => {
  const el = document.querySelector(`[data-my-work-url="${it.url}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no row for ${it.url}`);
  return el;
};

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function openMenu(row: HTMLElement) {
  fireEvent.contextMenu(row);
  await advance(0);
  screen.getByRole("menu");
  return screen.getAllByRole("menuitem");
}

/** A middle press and release on `el`; returns whether the press went
 *  un-prevented (fireEvent's own answer). */
async function middleClick(el: HTMLElement) {
  const free = fireEvent.mouseDown(el, { button: 1, buttons: 4 });
  fireEvent.mouseUp(el, { button: 1, buttons: 0 });
  fireEvent(
    el,
    new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
  );
  await advance(0);
  return free;
}

const NAVIGATORS = [
  ["pull request", true, openPr],
  ["issue", false, openIssue],
] as const;

// A navigator argument with its per-call members (closures, the capture) set
// aside, so a new-tab call can be compared with the plain click's.
const plainShape = (arg: Record<string, unknown>) => {
  const { beforeSelect, stillValid, departure, ...rest } = arg;
  return {
    ...rest,
    beforeSelect: typeof beforeSelect,
    stillValid: typeof stillValid,
  };
};

// jsdom lays nothing out, so the virtualized list paints no row without a
// fixed client size.
describe("My work: Open in new tab", () => {
  const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
  beforeAll(() => {
    for (const [k, v] of Object.entries(CLIENT_SIZE)) {
      Object.defineProperty(HTMLElement.prototype, k, {
        configurable: true,
        get: () => v,
      });
    }
  });
  afterAll(() => {
    for (const k of Object.keys(CLIENT_SIZE)) {
      Reflect.deleteProperty(HTMLElement.prototype, k);
    }
  });

  const localPr = item("widgets", 12, true, "2026-01-04T00:00:00Z");
  const localIssue = item("widgets", 7, false, "2026-01-03T00:00:00Z");
  const clonePr = item("gadgets", 5, true, "2026-01-02T00:00:00Z");
  const webIssue = item("gizmos", 3, false, "2026-01-01T00:00:00Z");

  it.each([
    ["a local pull request", localPr, true],
    ["a local issue", localIssue, true],
    ["a pull request that clones first", clonePr, false],
    ["an issue that opens on the web", webIssue, false],
  ] as const)(
    "N1: the item is first on %s's menu only when it opens inside the app",
    async (_label, row, shown) => {
      data.items = [localPr, localIssue, clonePr, webIssue];
      data.recents = [recent("widgets")];
      renderScreen();
      const items = await openMenu(rowOf(row));
      if (shown) {
        expect(items[0]).toHaveAccessibleName(OPEN_IN_NEW_TAB);
        expect(items[0]).not.toHaveAttribute("aria-disabled", "true");
      } else {
        expect(
          screen.queryByRole("menuitem", { name: OPEN_IN_NEW_TAB }),
        ).toBeNull();
      }
    },
  );

  it.each(NAVIGATORS)(
    "N2: a %s in another repository adds its tab, then lands as the plain click does with a capture naming no tab",
    async (_label, isPullRequest, navigator) => {
      const target = item("widgets", 12, isPullRequest, "2026-01-02T00:00:00Z");
      data.items = [target];
      data.recents = [recent("widgets")];
      renderScreen();
      const settle = pendingAdd();
      const items = await openMenu(rowOf(target));
      fireEvent.click(items[0]);
      await advance(0);
      expect(nt.keep).toHaveBeenCalledTimes(1);
      expect(nt.keep).toHaveBeenCalledWith({
        path: "C:/src/widgets",
        name: "widgets",
      });
      expect(navigator).not.toHaveBeenCalled();
      await settle(tabOf("C:/src/widgets", "widgets"));
      expect(navigator).toHaveBeenCalledTimes(1);
      const viaTab = navigator.mock.calls[0][0];
      expect(viaTab.departure).toBe(NEW_TAB_DEPARTURE);
      expect(viaTab.repoPath).toBe(nt.keep.mock.calls[0][0].path);

      // The plain click on the same row: the same target, its own capture.
      fireEvent.click(rowOf(target));
      await advance(0);
      expect(nt.keep).toHaveBeenCalledTimes(1);
      expect(navigator).toHaveBeenCalledTimes(2);
      const plain = navigator.mock.calls[1][0];
      expect(plain.departure).not.toBe(NEW_TAB_DEPARTURE);
      expect(plainShape(viaTab)).toEqual(plainShape(plain));
    },
  );

  it("N3: a target in the repository on screen adds under the resolved spelling, then opens in place under the store's", async () => {
    useUiStore.setState({
      repoPath: "C:/src/widgets/",
      repoName: "widgets-here",
    });
    data.items = [localPr];
    data.recents = [recent("widgets")];
    renderScreen();
    const settle = pendingAdd();
    fireEvent.click((await openMenu(rowOf(localPr)))[0]);
    await advance(0);
    expect(nt.keep).toHaveBeenCalledWith({
      path: "C:/src/widgets",
      name: "widgets",
    });
    expect(openPr).not.toHaveBeenCalled();
    await settle(tabOf("C:/src/widgets", "widgets"));
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(openPr.mock.calls[0][0]).toMatchObject({
      repoPath: "C:/src/widgets/",
      repoName: "widgets-here",
    });
    expect(openPr.mock.calls[0][0].departure).toBe(NEW_TAB_DEPARTURE);
  });

  it.each(["late", "failed"] as const)(
    "N4: an add that ends %s opens nothing",
    async (outcome) => {
      data.items = [localPr];
      data.recents = [recent("widgets")];
      renderScreen();
      const settle = pendingAdd();
      fireEvent.click((await openMenu(rowOf(localPr)))[0]);
      await advance(0);
      expect(nt.keep).toHaveBeenCalledTimes(1);
      await settle(outcome);
      await advance(1500);
      expect(openPr).not.toHaveBeenCalled();
      expect(opened).not.toHaveBeenCalled();
    },
  );

  it("N5: a newer open made during the add retires the jump once the add settles", async () => {
    const alpha = item("alpha", 1, true, "2026-01-03T00:00:00Z");
    const beta = item("beta", 2, true, "2026-01-02T00:00:00Z");
    data.items = [alpha, beta];
    data.recents = [recent("alpha"), recent("beta")];
    renderScreen();
    const settle = pendingAdd();
    fireEvent.click((await openMenu(rowOf(alpha)))[0]);
    await advance(0);
    expect(nt.keep).toHaveBeenCalledTimes(1);
    fireEvent.click(rowOf(beta));
    await advance(0);
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(openPr.mock.calls[0][0].repoPath).toBe("C:/src/beta");
    await settle(tabOf("C:/src/alpha", "alpha"));
    await advance(1500);
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(nt.keep).toHaveBeenCalledTimes(1);
  });

  it("N6: while a tab add runs the item is held with its reason, and a middle-click opens nothing", async () => {
    nt.busy = true;
    data.items = [localPr];
    data.recents = [recent("widgets")];
    renderScreen();
    const items = await openMenu(rowOf(localPr));
    expect(items[0]).toHaveAccessibleName(OPEN_IN_NEW_TAB_HELD);
    expect(items[0]).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(items[0]);
    await advance(0);
    expect(nt.keep).not.toHaveBeenCalled();
    fireEvent.keyDown(items[0], { key: "Escape" });
    await advance(0);
    await middleClick(rowOf(localPr));
    expect(nt.keep).not.toHaveBeenCalled();
    expect(openPr).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
  });

  it("N7: a middle-click on a local row selects it and does what the item does; on any other row it does nothing", async () => {
    data.items = [clonePr, webIssue, localPr];
    data.recents = [recent("widgets")];
    renderScreen();
    for (const row of [clonePr, webIssue]) {
      expect(await middleClick(rowOf(row))).toBe(false);
      // A middle-click selects any row; only a local row also opens.
      expect(rowOf(row)).toHaveAttribute("aria-selected", "true");
    }
    expect(nt.keep).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Off every row, the list still takes the press: no autoscroll.
    const list = screen.getByRole("listbox", { name: "Your work" });
    expect(fireEvent.mouseDown(list, { button: 1, buttons: 4 })).toBe(false);

    const settle = pendingAdd();
    expect(await middleClick(rowOf(localPr))).toBe(false);
    expect(rowOf(localPr)).toHaveAttribute("aria-selected", "true");
    expect(nt.keep).toHaveBeenCalledWith({
      path: "C:/src/widgets",
      name: "widgets",
    });
    await settle(tabOf("C:/src/widgets", "widgets"));
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(openPr.mock.calls[0][0].departure).toBe(NEW_TAB_DEPARTURE);

    // A right button's auxclick is no middle-click.
    fireEvent(
      rowOf(localPr),
      new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 2,
      }),
    );
    await advance(0);
    expect(nt.keep).toHaveBeenCalledTimes(1);
  });

  it.each(["late", "failed"] as const)(
    "N12: a target in the repository on screen whose add ends %s opens nothing",
    async (outcome) => {
      useUiStore.setState({
        repoPath: "C:/src/widgets/",
        repoName: "widgets-here",
      });
      data.items = [localPr];
      data.recents = [recent("widgets")];
      renderScreen();
      const settle = pendingAdd();
      fireEvent.click((await openMenu(rowOf(localPr)))[0]);
      await advance(0);
      expect(nt.keep).toHaveBeenCalledTimes(1);
      await settle(outcome);
      await advance(1500);
      expect(openPr).not.toHaveBeenCalled();
      expect(opened).not.toHaveBeenCalled();
      expect(useUiStore.getState().view).toBe("mywork");
      expect(useUiStore.getState().repoPath).toBe("C:/src/widgets/");
    },
  );
});
