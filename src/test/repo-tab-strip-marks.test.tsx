import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  RepoTabStrip,
  TAB_CELL_CLASS,
} from "@/features/repo-tabs/RepoTabStrip";
import { MISSING_FOLDER, NOT_WATCHED } from "@/features/repo-tabs/strings";
import { stripItem } from "@/features/repo-tabs/strip-focus";
import {
  __resetTabMarksForTests,
  clearTabMark,
  setTabMark,
} from "@/features/repo-tabs/tab-marks";
import type { TabMark } from "@/features/repo-tabs/tab-model";
import {
  beginOpening,
  clearOpening,
  clearTabOpenState,
  markMissing,
} from "@/features/repo-tabs/tab-open-state";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The strip's marks, seeded straight into the marks module: no watcher runs.
// The tab hooks and the store's list are fixtures a test changes through `set`.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  current: null as RepoTabEntry | null,
  settled: true,
  version: 0,
  listeners: new Set<() => void>(),
}));

function bump(): void {
  h.version++;
  for (const l of [...h.listeners]) l();
}
const set = (change: () => void) =>
  act(() => {
    change();
    bump();
  });

vi.mock("@/lib/view-transition", () => ({
  startViewTransition: (update: () => void) => {
    update();
  },
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, null],
}));
vi.mock("@/lib/last-checkout/hint", () => ({ useReopenHint: () => null }));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (p: string) => p,
  peekRepoIdentity: () => undefined,
}));
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  getRepoTabs: () => h.tabs,
  tabInstanceListed: (id: string) => {
    const t = h.tabs.find((x) => x.identity === id);
    return () => t !== undefined && h.tabs.includes(t);
  },
  tabForPath: (path: string | null) =>
    h.tabs.find((t) => t.path === path) ?? null,
}));
vi.mock("@/lib/repo-tabs/hooks", async () => {
  const { useSyncExternalStore } = await import("react");
  const use = () =>
    useSyncExternalStore(
      (l) => {
        h.listeners.add(l);
        return () => h.listeners.delete(l);
      },
      () => h.version,
    );
  return {
    useRepoTabs: () => (use(), h.tabs),
    useRepoTabsLoaded: () => true,
    useCurrentTab: () => (use(), h.current),
    useCurrentTabSettled: () => (use(), h.settled),
  };
});
vi.mock("@/features/repository/use-open-repo-label", () => ({
  useOpenRepoLabel: () => ({
    label: "open",
    worktreeName: null,
    pickerCurrentPath: null,
  }),
}));
vi.mock("@/features/repository/RepoList", () => ({ RepoList: () => null }));
vi.mock("@/features/repository/RepoDialogs", () => ({
  RepoAliasDialog: () => null,
  RemoveRepoDialog: () => null,
}));

function tabAt(n: number): RepoTabEntry {
  return {
    identity: `C:\\Repos\\R${n}\\.git`,
    path: `C:\\Repos\\r${n}`,
    name: `repo-${n}`,
  };
}
const tabs = (n: number) => Array.from({ length: n }, (_, i) => tabAt(i + 1));
const A = tabAt(1);
const B = tabAt(2);
const UNTABBED = "C:\\Repos\\untabbed";
const MARK: TabMark = { count: 3, unread: 1, tasksFinished: 0 };

beforeEach(() => {
  clearTabOpenState();
  __resetTabMarksForTests();
  h.tabs = [];
  h.current = null;
  h.settled = true;
  useUiStore.setState({ repoPath: null, repoName: null, view: "repo" });
});

// The strip is still mounted here, and the reset notifies its marks subscriber.
afterEach(() => {
  act(() => __resetTabMarksForTests());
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

function item(key: string): HTMLElement {
  const el = stripItem(document, key);
  if (el === null) throw new Error(`no strip item ${key}`);
  return el;
}
/** The pick button's description, read through its describedby reference. */
function description(key: string): string | null {
  const id = item(key).getAttribute("aria-describedby");
  if (id === null) return null;
  return document.getElementById(id)?.textContent ?? null;
}
const markSpans = (key: string) =>
  [...item(key).querySelectorAll<HTMLElement>("span[aria-hidden]")].filter(
    (el) => el.querySelector("svg") === null,
  );
const countText = (key: string) =>
  markSpans(key).find((el) => el.classList.contains("tabular-nums"))
    ?.textContent ?? null;
const dotOf = (key: string) =>
  markSpans(key).find((el) => el.classList.contains("rounded-full")) ?? null;

function seed(tab: RepoTabEntry, mark: TabMark) {
  act(() => setTabMark(tab.identity, () => true, mark));
}

/** Starts a pick of `tab` that stands until cleared; returns its token. */
function opening(tab: RepoTabEntry): object {
  let token: object = {};
  act(() => {
    token = beginOpening(tab.identity, () => true, {
      path: tab.path,
      preferMain: false,
    });
  });
  return token;
}

describe("a watched hidden tab's marks", () => {
  it("shows the count and the dot after the name, with titles and one description", () => {
    h.tabs = [A, B];
    renderStrip();
    seed(B, MARK);
    expect(countText(B.identity)).toBe("3");
    const count = markSpans(B.identity).find((el) =>
      el.classList.contains("tabular-nums"),
    );
    expect(count).toHaveAttribute("title", "3 changed files");
    expect(count?.className).toContain("shrink-0");
    expect(count?.className).toContain("text-muted-foreground");
    const dot = dotOf(B.identity);
    expect(dot).toHaveAttribute("title", "1 unread notification");
    expect(dot?.className).toContain("size-1.5");
    expect(dot?.className).toContain("bg-primary");
    expect(description(B.identity)).toBe(
      "3 changed files, 1 unread notification",
    );
    // Order inside the pick button: name, count, dot.
    const kids = [...item(B.identity).children];
    expect(kids.indexOf(count as Element)).toBeGreaterThan(0);
    expect(kids.indexOf(dot as Element)).toBe(kids.length - 1);
    // The close button stays the cell's last child.
    const cell = item(B.identity).closest("[data-strip-cell]");
    expect(cell?.lastElementChild?.getAttribute("aria-label")).toContain(
      "Close tab",
    );
  });

  it("hides the count at 0 and with no answer, and shows 99+ past 99 with the exact number in its text", () => {
    h.tabs = [A, B];
    renderStrip();
    seed(B, { count: 0, unread: 0, tasksFinished: 0 });
    expect(countText(B.identity)).toBeNull();
    expect(dotOf(B.identity)).toBeNull();
    expect(item(B.identity)).not.toHaveAttribute("aria-describedby");
    seed(B, { count: null, unread: 0, tasksFinished: 0 });
    expect(countText(B.identity)).toBeNull();
    seed(B, { count: 99, unread: 0, tasksFinished: 0 });
    expect(countText(B.identity)).toBe("99");
    seed(B, { count: 100, unread: 0, tasksFinished: 0 });
    expect(countText(B.identity)).toBe("99+");
    expect(description(B.identity)).toBe("100 changed files");
  });

  it("lights the dot for a finished task alone", () => {
    h.tabs = [A, B];
    renderStrip();
    seed(B, { count: null, unread: 0, tasksFinished: 2 });
    expect(countText(B.identity)).toBeNull();
    expect(dotOf(B.identity)).toHaveAttribute("title", "2 tasks finished");
    expect(description(B.identity)).toBe("2 tasks finished");
  });

  it("with no mark, no description: the attribute is absent", () => {
    h.tabs = [A, B];
    renderStrip();
    expect(item(B.identity)).not.toHaveAttribute("aria-describedby");
    expect(item(B.identity)).not.toHaveAttribute("title");
  });

  it("the current tab shows no marks", () => {
    h.tabs = [A, B];
    h.current = A;
    useUiStore.setState({ repoPath: A.path, repoName: A.name });
    renderStrip();
    seed(A, MARK);
    seed(B, MARK);
    expect(countText(A.identity)).toBeNull();
    expect(dotOf(A.identity)).toBeNull();
    expect(item(A.identity)).not.toHaveAttribute("aria-describedby");
    expect(countText(B.identity)).toBe("3");
  });

  it("a missing folder shows its glyph only", () => {
    h.tabs = [A, B];
    markMissing(B.identity, B.path, () => true);
    renderStrip();
    seed(B, MARK);
    expect(countText(B.identity)).toBeNull();
    expect(dotOf(B.identity)).toBeNull();
    expect(description(B.identity)).toBe(MISSING_FOLDER);
    expect(item(B.identity)).not.toHaveAttribute("title");
  });

  it("a tab whose open is in flight hides its marks until the open fails or is retired", () => {
    const C = tabAt(3);
    h.tabs = [A, B, C];
    renderStrip();
    seed(B, MARK);
    const token = opening(B);
    expect(countText(B.identity)).toBeNull();
    expect(dotOf(B.identity)).toBeNull();
    expect(item(B.identity)).not.toHaveAttribute("aria-describedby");
    // The open fails: its slot clears and the marks come back.
    act(() => clearOpening(token));
    expect(countText(B.identity)).toBe("3");
    expect(description(B.identity)).toBe(
      "3 changed files, 1 unread notification",
    );
    // A newer pick of another tab retires this one's.
    opening(B);
    expect(countText(B.identity)).toBeNull();
    opening(C);
    expect(countText(B.identity)).toBe("3");
    expect(dotOf(B.identity)).not.toBeNull();
  });

  it("an opening tab whose folder is missing keeps the missing description", () => {
    h.tabs = [A, B];
    markMissing(B.identity, B.path, () => true);
    renderStrip();
    seed(B, MARK);
    opening(B);
    expect(countText(B.identity)).toBeNull();
    expect(description(B.identity)).toBe(MISSING_FOLDER);
  });

  it("the provisional slot shows no marks", () => {
    h.tabs = [A, B];
    useUiStore.setState({ repoPath: UNTABBED, repoName: "untabbed" });
    renderStrip();
    seed(A, MARK);
    const slot = document.querySelector("[data-strip-slot]");
    expect(slot).not.toBeNull();
    expect(slot?.querySelector(".tabular-nums")).toBeNull();
    expect(slot?.querySelector(".rounded-full")).toBeNull();
    expect(countText(A.identity)).toBe("3");
  });

  it("a mark arriving, changing and leaving keeps the cell, its class and focus", () => {
    h.tabs = [A, B];
    renderStrip();
    const pick = item(B.identity);
    const cell = pick.closest<HTMLElement>("[data-strip-cell]");
    act(() => pick.focus());
    seed(B, MARK);
    seed(B, { ...MARK, count: 7 });
    expect(countText(B.identity)).toBe("7");
    act(() => clearTabMark(B.identity));
    expect(countText(B.identity)).toBeNull();
    expect(item(B.identity)).toBe(pick);
    expect(pick.closest("[data-strip-cell]")).toBe(cell);
    expect(document.activeElement).toBe(pick);
    for (const cls of TAB_CELL_CLASS.split(" "))
      expect(cell?.classList.contains(cls)).toBe(true);
  });
});

describe("past the cap", () => {
  it("a tab outside the watched set shows no marks, carries the title and the shared description", () => {
    h.tabs = tabs(10);
    const third = h.tabs[2] as RepoTabEntry;
    h.current = third;
    useUiStore.setState({ repoPath: third.path, repoName: third.name });
    renderStrip();
    const tenth = h.tabs[9] as RepoTabEntry;
    const ninth = h.tabs[8] as RepoTabEntry;
    seed(tenth, MARK);
    expect(item(tenth.identity)).toHaveAttribute("title", NOT_WATCHED);
    expect(description(tenth.identity)).toBe(NOT_WATCHED);
    expect(countText(tenth.identity)).toBeNull();
    expect(dotOf(tenth.identity)).toBeNull();
    // Tabs 1, 2, 4 to 9 are watched; the current one is neither.
    for (const tab of h.tabs.slice(0, 9))
      expect(item(tab.identity)).not.toHaveAttribute("title");
    expect(item(ninth.identity)).not.toHaveAttribute("aria-describedby");
  });

  it("an opening past-cap tab keeps the not-watched description", () => {
    h.tabs = tabs(10);
    renderStrip();
    const tenth = h.tabs[9] as RepoTabEntry;
    seed(tenth, MARK);
    opening(tenth);
    expect(countText(tenth.identity)).toBeNull();
    expect(description(tenth.identity)).toBe(NOT_WATCHED);
    expect(item(tenth.identity)).toHaveAttribute("title", NOT_WATCHED);
  });

  it("every past-cap tab references one shared span outside every cell", () => {
    h.tabs = tabs(11);
    renderStrip();
    const ten = item((h.tabs[9] as RepoTabEntry).identity);
    const eleven = item((h.tabs[10] as RepoTabEntry).identity);
    const id = ten.getAttribute("aria-describedby");
    expect(id).not.toBeNull();
    expect(eleven.getAttribute("aria-describedby")).toBe(id);
    const span = document.getElementById(id ?? "");
    expect(span?.hasAttribute("hidden")).toBe(true);
    expect(span?.closest("[data-strip-cell]")).toBeNull();
    expect(
      [...document.querySelectorAll("span")].filter(
        (el) => el.textContent === NOT_WATCHED,
      ),
    ).toHaveLength(1);
  });

  it("a past-cap tab with a missing folder shows the missing description only", () => {
    h.tabs = tabs(9);
    const ninth = h.tabs[8] as RepoTabEntry;
    markMissing(ninth.identity, ninth.path, () => true);
    renderStrip();
    expect(description(ninth.identity)).toBe(MISSING_FOLDER);
    expect(item(ninth.identity)).not.toHaveAttribute("title");
    expect(
      [...document.querySelectorAll("span")].some(
        (el) => el.textContent === NOT_WATCHED,
      ),
    ).toBe(false);
  });

  it("while an open resolves, the tab being left never reads as past the cap", () => {
    h.tabs = tabs(10);
    const third = h.tabs[2] as RepoTabEntry;
    h.current = third;
    useUiStore.setState({ repoPath: third.path, repoName: third.name });
    renderStrip();
    // Switching away: the current tab is unknown until the open settles.
    set(() => {
      h.current = null;
      h.settled = false;
    });
    expect(item(third.identity)).not.toHaveAttribute("title");
    expect(item((h.tabs[8] as RepoTabEntry).identity)).not.toHaveAttribute(
      "title",
    );
    expect(item((h.tabs[9] as RepoTabEntry).identity)).toHaveAttribute(
      "title",
      NOT_WATCHED,
    );
    // Settled with nothing tabbed open: tabs 1 to 8 watched, 9 and 10 past it.
    set(() => {
      h.settled = true;
    });
    expect(item(third.identity)).not.toHaveAttribute("title");
    expect(item((h.tabs[8] as RepoTabEntry).identity)).toHaveAttribute(
      "title",
      NOT_WATCHED,
    );
  });
});

it("screen reader text: marks never add an accessible name", () => {
  h.tabs = [A, B];
  renderStrip();
  seed(B, MARK);
  expect(
    screen
      .getByRole("button", { name: B.name })
      .getAttribute("data-strip-item"),
  ).toBe(B.identity);
});
