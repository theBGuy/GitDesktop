import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { RepoTabStrip } from "@/features/repo-tabs/RepoTabStrip";
import { MISSING_FOLDER, NOT_WATCHED } from "@/features/repo-tabs/strings";
import { stripItem } from "@/features/repo-tabs/strip-focus";
import {
  __resetTabMarksForTests,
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

// The overflow menu's rows mirror a folded tab's marks, seeded straight into the
// marks module: no watcher runs. At a 16 px rem and 400 px wide, tabs 0 to 2
// show beside "N more" (tab 0 current), and every later tab folds.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  current: null as RepoTabEntry | null,
  version: 0,
  listeners: new Set<() => void>(),
}));

vi.mock("@/lib/view-transition", () => ({
  startViewTransition: (update: () => void) => {
    update();
  },
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 400],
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
    useCurrentTabSettled: () => (use(), true),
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
const MARK: TabMark = { count: 3, unread: 1, tasksFinished: 0 };

beforeEach(() => {
  clearTabOpenState();
  __resetTabMarksForTests();
  h.tabs = [];
  h.current = null;
});

// The strip is still mounted here, and the reset notifies its marks subscriber.
afterEach(() => {
  act(() => __resetTabMarksForTests());
});

afterAll(() => expect(unmockedCommands).toEqual([]));

/** `n` tabs with tab 0 open; tabs 1 to 8 are watched, any later one is not. */
function renderStrip(n: number) {
  h.tabs = Array.from({ length: n }, (_, i) => tabAt(i));
  h.current = h.tabs[0] ?? null;
  useUiStore.setState({
    repoPath: h.current?.path ?? null,
    repoName: h.current?.name ?? null,
    view: "repo",
  });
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

async function openMenu() {
  const more = stripItem(document, "more");
  if (more === null) throw new Error("no N more button");
  await userEvent.setup().click(more);
  await screen.findAllByRole("menuitem");
}

function row(tab: RepoTabEntry): HTMLElement {
  const el = [
    ...document.querySelectorAll<HTMLElement>("[data-overflow-tab]"),
  ].find((r) => r.dataset.overflowTab === tab.identity);
  if (el === undefined) throw new Error(`no menu row ${tab.name}`);
  return el;
}
/** The row's description, read through its describedby reference. */
function description(tab: RepoTabEntry): string | null {
  const id = row(tab).getAttribute("aria-describedby");
  if (id === null) return null;
  return document.getElementById(id)?.textContent ?? null;
}
const markSpans = (tab: RepoTabEntry) =>
  [...row(tab).querySelectorAll<HTMLElement>("span[aria-hidden]")].filter(
    (el) => el.querySelector("svg") === null,
  );
const countOf = (tab: RepoTabEntry) =>
  markSpans(tab).find((el) => el.classList.contains("tabular-nums")) ?? null;
const dotOf = (tab: RepoTabEntry) =>
  markSpans(tab).find((el) => el.classList.contains("rounded-full")) ?? null;
const glyphOf = (tab: RepoTabEntry) =>
  [...row(tab).querySelectorAll<HTMLElement>("span[aria-hidden]")].find(
    (el) => el.querySelector("svg") !== null,
  ) ?? null;

describe("a folded watched tab's menu row", () => {
  it("a folded watched tab shows its marks", async () => {
    renderStrip(5);
    const fourth = tabAt(4);
    seed(fourth, MARK);
    await openMenu();
    const count = countOf(fourth);
    expect(count?.textContent).toBe("3");
    expect(count).toHaveAttribute("title", "3 changed files");
    expect(count?.className).toContain("shrink-0");
    expect(count?.className).toContain("text-muted-foreground");
    const dot = dotOf(fourth);
    expect(dot).toHaveAttribute("title", "1 unread notification");
    expect(dot?.className).toContain("size-1.5");
    expect(dot?.className).toContain("bg-primary");
    expect(description(fourth)).toBe("3 changed files, 1 unread notification");
    expect(row(fourth)).not.toHaveAttribute("title");
    // The marks follow the name and add nothing to the row's accessible name.
    expect(screen.getByRole("menuitem", { name: fourth.name })).toBe(
      row(fourth),
    );
  });

  it("shows 99+ past 99, with the exact number in its title and description", async () => {
    renderStrip(5);
    const third = tabAt(3);
    seed(third, { count: 100, unread: 0, tasksFinished: 0 });
    await openMenu();
    expect(countOf(third)?.textContent).toBe("99+");
    expect(countOf(third)).toHaveAttribute("title", "100 changed files");
    expect(dotOf(third)).toBeNull();
    expect(description(third)).toBe("100 changed files");
  });

  it("a row whose open is in flight hides its marks until the open fails or is retired", async () => {
    renderStrip(5);
    const fourth = tabAt(4);
    seed(fourth, MARK);
    const token = opening(fourth);
    await openMenu();
    expect(countOf(fourth)).toBeNull();
    expect(dotOf(fourth)).toBeNull();
    expect(row(fourth)).not.toHaveAttribute("aria-describedby");
    // The open fails: its slot clears and the marks come back.
    act(() => clearOpening(token));
    expect(countOf(fourth)?.textContent).toBe("3");
    expect(description(fourth)).toBe("3 changed files, 1 unread notification");
    // A newer pick of another tab retires this one's.
    opening(fourth);
    expect(countOf(fourth)).toBeNull();
    opening(tabAt(3));
    expect(countOf(fourth)?.textContent).toBe("3");
    expect(dotOf(fourth)).not.toBeNull();
  });

  it("a row with no marks has no description", async () => {
    renderStrip(5);
    const third = tabAt(3);
    seed(third, { count: 0, unread: 0, tasksFinished: 0 });
    await openMenu();
    expect(countOf(third)).toBeNull();
    expect(dotOf(third)).toBeNull();
    expect(row(third)).not.toHaveAttribute("aria-describedby");
    expect(row(tabAt(4))).not.toHaveAttribute("aria-describedby");
    expect(row(tabAt(4))).not.toHaveAttribute("title");
  });
});

describe("a folded tab past the cap", () => {
  it("shows no marks, carries the title and references the one shared span", async () => {
    renderStrip(12);
    const ninth = tabAt(9);
    const eleventh = tabAt(11);
    seed(ninth, MARK);
    await openMenu();
    expect(countOf(ninth)).toBeNull();
    expect(dotOf(ninth)).toBeNull();
    expect(row(ninth)).toHaveAttribute("title", NOT_WATCHED);
    expect(description(ninth)).toBe(NOT_WATCHED);
    const id = row(ninth).getAttribute("aria-describedby");
    expect(row(eleventh).getAttribute("aria-describedby")).toBe(id);
    const span = document.getElementById(id ?? "");
    expect(span?.hasAttribute("hidden")).toBe(true);
    expect(span?.closest("[role='menuitem']")).toBeNull();
    expect(
      [...document.querySelectorAll("span")].filter(
        (el) => el.textContent === NOT_WATCHED,
      ),
    ).toHaveLength(1);
    // A past-cap row's text stays its label.
    expect(row(ninth).textContent).toBe(ninth.name);
    // Tab 8 is the last watched one.
    expect(row(tabAt(8))).not.toHaveAttribute("title");
  });

  it("an opening past-cap row keeps the not-watched description", async () => {
    renderStrip(12);
    const ninth = tabAt(9);
    seed(ninth, MARK);
    opening(ninth);
    await openMenu();
    expect(countOf(ninth)).toBeNull();
    expect(description(ninth)).toBe(NOT_WATCHED);
    expect(row(ninth)).toHaveAttribute("title", NOT_WATCHED);
  });
});

describe("a folded tab whose folder is missing", () => {
  it("shows its glyph and the missing-folder description only", async () => {
    renderStrip(12);
    const fourth = tabAt(4);
    const tenth = tabAt(10);
    act(() => {
      markMissing(fourth.identity, fourth.path, () => true);
      markMissing(tenth.identity, tenth.path, () => true);
    });
    seed(fourth, MARK);
    await openMenu();
    for (const tab of [fourth, tenth]) {
      expect(glyphOf(tab)).toHaveAttribute("title", MISSING_FOLDER);
      expect(countOf(tab)).toBeNull();
      expect(dotOf(tab)).toBeNull();
      expect(description(tab)).toBe(MISSING_FOLDER);
      expect(row(tab)).not.toHaveAttribute("title");
    }
  });

  it("an opening row whose folder is missing keeps the missing description", async () => {
    renderStrip(5);
    const fourth = tabAt(4);
    act(() => markMissing(fourth.identity, fourth.path, () => true));
    seed(fourth, MARK);
    opening(fourth);
    await openMenu();
    expect(countOf(fourth)).toBeNull();
    expect(description(fourth)).toBe(MISSING_FOLDER);
  });
});
