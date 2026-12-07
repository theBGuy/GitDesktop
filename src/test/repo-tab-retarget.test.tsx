import { Dialog } from "@base-ui/react/dialog";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useSyncExternalStore } from "react";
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
import {
  CLOSE_TAB,
  closeTabLabel,
  MOVE_LEFT_FIRST,
} from "@/features/repo-tabs/strings";
import { stripItem } from "@/features/repo-tabs/strip-focus";
import {
  clearTabOpenState,
  markMissing,
  useTabOpenState,
} from "@/features/repo-tabs/tab-open-state";
import { announceApp, appAnnouncementSnapshot } from "@/lib/app-announce";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import {
  type AppSettings,
  loadSettings,
  type RecentRepo,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The strip when a tab changes repository (AC-S, C6): the real tab-open-state
// and routes, with the tab store mocked at its seam. A re-point delivers the new
// list and then fires `onRepoTabRetargeted`, in the store's own order.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  current: null as RepoTabEntry | null,
  version: 0,
  popupOpen: false,
  width: null as number | null,
  listeners: new Set<() => void>(),
  tabListeners: new Set<(tabs: readonly RepoTabEntry[]) => void>(),
  retargetListeners: new Set<
    (e: { from: RepoTabEntry; to: RepoTabEntry }) => void
  >(),
  recents: [] as RecentRepo[],
  open: vi.fn<(path: string) => Promise<boolean>>(),
  disk: [] as RepoTabEntry[],
  real: null as typeof import("@/lib/repo-tabs/store") | null,
}));

function deliver(): void {
  h.version++;
  for (const l of [...h.listeners]) l();
  for (const l of [...h.tabListeners]) l(h.tabs);
}

// Recorded, and passed on to the real announcer so its snapshot and listeners
// see every message, as `<AppAnnouncer />` does.
vi.mock("@/lib/app-announce", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/app-announce")>();
  return { ...real, announceApp: vi.fn(real.announceApp) };
});
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: vi.fn(),
}));
vi.mock("@/lib/view-transition", () => ({
  startViewTransition: (update: () => void) => {
    update();
  },
}));
// jsdom lays nothing out: unmeasured (null), the strip renders every tab; a
// test that needs a fold sets `h.width` before it renders.
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, h.width],
}));
vi.mock("@/lib/last-checkout/hint", () => ({ useReopenHint: () => null }));
vi.mock("@/lib/last-checkout/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/last-checkout/store")>()),
  getLastCheckoutSnapshot: () => [],
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: async (root: string) => ({ root }),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (p: string) => p,
  peekRepoIdentity: () => undefined,
}));
// The real tab store runs too, for the cases that drive its own re-point: its
// file is an in-memory list and its lock and rollback run the write directly.
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => ({
    get: async (key: string) => (key === "tabs" ? h.disk : undefined),
    set: async (key: string, value: unknown) => {
      if (key === "tabs") h.disk = value as RepoTabEntry[];
    },
    save: async () => undefined,
  }),
  reloadToleratingEmptyStore: async () => undefined,
}));
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/plugin-store-rollback", () => ({
  writeWithRollback: (_store: unknown, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-tabs/store")>();
  h.real = real;
  return {
    ...real,
    getRepoTabs: () => h.tabs,
    tabInstanceListed: (id: string) => {
      const t = h.tabs.find((x) => x.identity === id);
      return () => t !== undefined && h.tabs.includes(t);
    },
    tabForPath: (path: string | null) =>
      h.tabs.find((t) => t.path === path) ?? null,
    closeRepoTab: vi.fn((identity: string) => {
      h.tabs = h.tabs.filter((t) => t.identity !== identity);
      if (h.current?.identity === identity) h.current = null;
      deliver();
      return Promise.resolve(null);
    }),
    onRepoTabsChange: (listener: (tabs: readonly RepoTabEntry[]) => void) => {
      h.tabListeners.add(listener);
      return () => {
        h.tabListeners.delete(listener);
      };
    },
    // Also on the real store's event, so its own re-points reach the strip.
    onRepoTabRetargeted: (
      listener: (e: { from: RepoTabEntry; to: RepoTabEntry }) => void,
    ) => {
      h.retargetListeners.add(listener);
      const stopReal = real.onRepoTabRetargeted(listener);
      return () => {
        h.retargetListeners.delete(listener);
        stopReal();
      };
    },
  };
});
vi.mock("@/lib/repo-tabs/hooks", async () => {
  const { useSyncExternalStore: use$ } = await import("react");
  const use = () =>
    use$(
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
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/useOpenRepoByPath")
  >()),
  useOpenRepoByPath: () => h.open,
}));
vi.mock("@/features/repository/use-open-repo-label", () => ({
  useOpenRepoLabel: () => ({
    label: "open",
    worktreeName: null,
    pickerCurrentPath: null,
  }),
}));
vi.mock("@/features/repository/RepoList", () => ({
  RepoList: () => <input aria-label="Filter repositories" />,
}));
vi.mock("@/features/repository/RepoDialogs", () => ({
  RepoAliasDialog: () => null,
  RemoveRepoDialog: () => null,
}));

function tabAt(path: string): RepoTabEntry {
  return {
    identity: `id:${path}`,
    path,
    name: path.split(/[\\/]/).pop() ?? path,
  };
}
const A = tabAt("C:\\work\\alpha");
const B = tabAt("C:\\work\\bravo");
const C = tabAt("C:\\work\\charlie");
const Z = tabAt("C:\\work\\zulu");

beforeEach(() => {
  clearTabOpenState();
  h.tabs = [A, Z];
  h.current = A;
  h.popupOpen = false;
  h.width = null;
  h.recents = [];
  h.open.mockReset().mockResolvedValue(true);
  vi.mocked(announceApp).mockClear();
  useUiStore.setState({ repoPath: A.path, repoName: A.name, view: "repo" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function renderStrip(below?: ReactNode) {
  const stored: AppSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    recentRepos: h.recents,
  };
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, stored);
  return render(
    <QueryClientProvider client={client}>
      <div>
        <RepoTabStrip />
        {below}
      </div>
    </QueryClientProvider>,
  );
}

/** The landing that re-points `from`'s tab, in the app's order: `retabAt`
 *  delivers the changed list and fires the store's event, and only then does
 *  the landing's `set` move the open repository. Until that set the open path
 *  matches no tab, as `useCurrentTab` derives it from `repoPath`. */
function repointNow(from: RepoTabEntry, to: RepoTabEntry): void {
  h.tabs = h.tabs.map((t) => (t.identity === from.identity ? to : t));
  h.current = null;
  deliver();
  for (const l of [...h.retargetListeners]) l({ from, to });
  h.current = to;
  useUiStore.setState({ repoPath: to.path, repoName: to.name });
  // The real hook re-derives from its `repoPath` subscription, not a delivery.
  h.version++;
  for (const l of [...h.listeners]) l();
}
function repoint(from: RepoTabEntry, to: RepoTabEntry): void {
  act(() => repointNow(from, to));
}

function item(key: string): HTMLElement {
  const el = stripItem(document, key);
  if (el === null) throw new Error(`no strip item ${key}`);
  return el;
}
const cellNodes = () => [
  ...document.querySelectorAll<HTMLElement>("[data-strip-cell]"),
];
const menuItem = (name: string) => screen.findByRole("menuitem", { name });
const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));
const focusInStrip = () =>
  document.activeElement?.closest("nav[aria-label]") ?? null;

/** A control outside the strip that renders only while alpha is open, like a
 *  History row the landing's commit unrenders. */
function AlphaOnlyRow() {
  const repoPath = useUiStore((s) => s.repoPath);
  return repoPath === A.path ? (
    <button type="button">History row</button>
  ) : null;
}

/** A modal popup opened while focus is on a cell, like the switcher opened by
 *  shortcut: on close Base UI returns focus to what was focused before. */
function Popup() {
  const open = useSyncExternalStore(
    (l) => {
      h.listeners.add(l);
      return () => h.listeners.delete(l);
    },
    () => h.popupOpen,
  );
  return (
    <Dialog.Root open={open}>
      <Dialog.Portal>
        <Dialog.Popup aria-label="Switcher">
          <button type="button">Inside</button>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
function setPopup(open: boolean): void {
  act(() => {
    h.popupOpen = open;
    deliver();
  });
}

function KeyProbe({ id }: { id: string }) {
  return <output data-testid="key">{useTabOpenState().cellKey(id)}</output>;
}

describe("focus when a tab changes repository (focus rule F)", () => {
  it("focus on the cell stays on the same node, now bravo's (G1)", async () => {
    renderStrip();
    const cell = item(A.identity);
    act(() => cell.focus());
    repoint(A, B);
    await settle();
    expect(document.activeElement).toBe(cell);
    expect(item(B.identity)).toBe(cell);
    expect(cell).toHaveTextContent("bravo");
    expect(stripItem(document, A.identity)).toBeNull();
  });

  it("focus on the close button stays there, labelled for bravo (G2)", async () => {
    renderStrip();
    const close = screen.getByRole("button", { name: closeTabLabel("alpha") });
    act(() => close.focus());
    repoint(A, B);
    await settle();
    expect(document.activeElement).toBe(close);
    expect(close).toHaveAccessibleName(closeTabLabel("bravo"));
  });

  it("focus in another control is not moved (G3)", async () => {
    renderStrip(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    repoint(A, B);
    await settle();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("focus lost elsewhere in the landing's commit is not taken by the strip (G4)", async () => {
    h.tabs = [Z, A, C];
    renderStrip(<AlphaOnlyRow />);
    const row = screen.getByRole("button", { name: "History row" });
    act(() => row.focus());
    repoint(A, B);
    await settle();
    expect(screen.queryByRole("button", { name: "History row" })).toBeNull();
    expect(focusInStrip()).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("a popup opened from the cell and closed before the landing ends on the kept node (G5)", async () => {
    renderStrip(<Popup />);
    const cell = item(A.identity);
    act(() => cell.focus());
    setPopup(true);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Inside" }),
      ),
    );
    setPopup(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(cell);
    repoint(A, B);
    await settle();
    expect(document.activeElement).toBe(cell);
    expect(cell.dataset.stripItem).toBe(B.identity);
  });

  it("a popup opened from the cell and closed after the landing ends on the kept node (G5)", async () => {
    renderStrip(<Popup />);
    const cell = item(A.identity);
    act(() => cell.focus());
    setPopup(true);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Inside" }),
      ),
    );
    repoint(A, B);
    setPopup(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(cell);
    expect(cell.dataset.stripItem).toBe(B.identity);
  });

  it("the roving stop is bravo's cell (G6)", () => {
    renderStrip();
    act(() => item(A.identity).focus());
    repoint(A, B);
    const stops = [
      ...document.querySelectorAll<HTMLElement>("[data-strip-item]"),
    ].filter((el) => el.tabIndex === 0);
    expect(stops).toEqual([item(B.identity)]);
  });

  it("the roving stop stays bravo's when alpha gets a tab again (G6b)", () => {
    renderStrip();
    act(() => item(A.identity).focus());
    repoint(A, B);
    act(() => {
      h.tabs = [...h.tabs, A];
      deliver();
    });
    const stops = [
      ...document.querySelectorAll<HTMLElement>("[data-strip-item]"),
    ].filter((el) => el.tabIndex === 0);
    expect(stops).toEqual([item(B.identity)]);
  });

  it("a focused re-pointed cell that later folds hands focus to N more (G6c)", async () => {
    // One cell, N more and + fit: only the current tab shows.
    h.width = 210;
    h.tabs = [A, Z, C];
    renderStrip();
    expect(stripItem(document, Z.identity)).toBeNull();
    act(() => item(A.identity).focus());
    repoint(A, B);
    act(() => {
      h.current = Z;
      useUiStore.setState({ repoPath: Z.path, repoName: Z.name });
      deliver();
    });
    await settle();
    expect(stripItem(document, B.identity)).toBeNull();
    expect(document.activeElement).toBe(item("more"));
  });

  it("a row menu open on the tab closes; focus returns to the kept node it left (G9)", async () => {
    renderStrip();
    const cell = item(A.identity);
    act(() => cell.focus());
    fireEvent.contextMenu(cell);
    await menuItem(CLOSE_TAB);
    repoint(A, B);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(cell);
    expect(cell.dataset.stripItem).toBe(B.identity);
  });

  it("a row menu reopened inside the last one's exit lands on the re-pointed cell (G9b)", async () => {
    h.tabs = [A, Z, C];
    renderStrip();
    fireEvent.contextMenu(item(C.identity));
    const close = await menuItem(CLOSE_TAB);
    act(() => {
      fireEvent.click(close);
      fireEvent.contextMenu(item(A.identity));
    });
    expect(await menuItem(MOVE_LEFT_FIRST)).toBeInTheDocument();
    const cell = item(A.identity);
    repoint(A, B);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settle();
    expect(cellNodes().map((el) => el.dataset.stripCell)).toEqual([
      B.identity,
      Z.identity,
    ]);
    expect(document.activeElement).toBe(cell);
    expect(cell.dataset.stripItem).toBe(B.identity);
  });

  it("a reopened menu's hold takes focus from where Base UI returned it (G9c)", async () => {
    h.tabs = [A, Z, C];
    renderStrip(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    fireEvent.contextMenu(item(C.identity));
    const close = await menuItem(CLOSE_TAB);
    act(() => {
      fireEvent.click(close);
      fireEvent.contextMenu(item(A.identity));
    });
    expect(await menuItem(MOVE_LEFT_FIRST)).toBeInTheDocument();
    const cell = item(A.identity);
    repoint(A, B);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(cell);
  });
});

describe("the re-pointed cell (AC-S, C6)", () => {
  it("drops alpha's missing mark: alpha added back after the re-point has none (G7)", () => {
    markMissing(A.identity, A.path, () => true);
    renderStrip();
    expect(item(A.identity)).toHaveAttribute("aria-describedby");
    repoint(A, B);
    act(() => {
      h.tabs = [...h.tabs, A];
      deliver();
    });
    expect(item(A.identity)).not.toHaveAttribute("aria-describedby");
  });

  it("drops bravo's mark left from an earlier tab when re-pointed onto it (G7b)", () => {
    markMissing(B.identity, B.path, () => true);
    renderStrip();
    repoint(A, B);
    expect(item(B.identity)).not.toHaveAttribute("aria-describedby");
  });

  it("drops alpha's missing mark, which does not return when re-pointed back (G7c)", () => {
    markMissing(A.identity, A.path, () => true);
    renderStrip();
    expect(item(A.identity)).toHaveAttribute("aria-describedby");
    repoint(A, B);
    expect(item(B.identity)).not.toHaveAttribute("aria-describedby");
    repoint(B, A);
    expect(item(A.identity)).not.toHaveAttribute("aria-describedby");
  });

  it("changes with no transition or animation class (G10)", () => {
    renderStrip();
    repoint(A, B);
    const cell = item(B.identity).closest<HTMLElement>("[data-strip-cell]");
    const classes = [cell, ...(cell?.querySelectorAll("*") ?? [])]
      .map((el) => el?.getAttribute("class") ?? "")
      .join(" ");
    expect(classes).not.toMatch(/\b(transition|animate)/);
  });

  it("re-point alpha to bravo, then add alpha: two cells, no shared key (G11)", () => {
    const error = vi.spyOn(console, "error");
    renderStrip();
    const cell = item(A.identity);
    repoint(A, B);
    act(() => {
      h.tabs = [...h.tabs, A];
      deliver();
    });
    expect(cellNodes().map((el) => el.dataset.stripCell)).toEqual([
      B.identity,
      Z.identity,
      A.identity,
    ]);
    expect(item(B.identity)).toBe(cell);
    expect(item(A.identity)).not.toBe(cell);
    expect(
      error.mock.calls.some((args) => String(args[0]).includes("same key")),
    ).toBe(false);
  });

  it("leaves no title from alpha on the name span (G12)", () => {
    renderStrip();
    const name = item(A.identity).querySelector<HTMLElement>("span");
    if (name === null) throw new Error("no name span");
    Object.defineProperty(name, "scrollWidth", { value: 200 });
    Object.defineProperty(name, "clientWidth", { value: 50 });
    fireEvent.mouseEnter(name);
    expect(name).toHaveAttribute("title", "alpha");
    repoint(A, B);
    const shown = item(B.identity).querySelector("span");
    expect(shown).toHaveTextContent("bravo");
    expect(shown).not.toHaveAttribute("title");
  });

  it("leaves no title from alpha on the suffix span (G12b)", () => {
    const one = tabAt("C:\\one\\api");
    const two = tabAt("C:\\two\\api");
    const three = tabAt("C:\\three\\api");
    h.tabs = [one, two];
    h.current = one;
    useUiStore.setState({ repoPath: one.path, repoName: one.name });
    renderStrip();
    const suffix = item(one.identity).querySelectorAll<HTMLElement>("span")[1];
    if (suffix === undefined) throw new Error("no suffix span");
    expect(suffix).toHaveTextContent("one");
    Object.defineProperty(suffix, "scrollWidth", { value: 200 });
    Object.defineProperty(suffix, "clientWidth", { value: 50 });
    fireEvent.mouseEnter(suffix);
    expect(suffix).toHaveAttribute("title", "one");
    repoint(one, three);
    const shown = item(three.identity).querySelectorAll("span")[1];
    expect(shown).toHaveTextContent("three");
    expect(shown).not.toHaveAttribute("title");
  });

  it("a carry chain alpha to bravo to charlie keeps one node (G13)", () => {
    renderStrip();
    const cell = item(A.identity);
    repoint(A, B);
    repoint(B, C);
    expect(item(C.identity)).toBe(cell);
    expect(cellNodes()).toHaveLength(2);
  });

  it("a carry chain inside one commit keeps one node (G13b)", () => {
    renderStrip();
    const cell = item(A.identity);
    act(() => {
      repointNow(A, B);
      repointNow(B, C);
    });
    expect(item(C.identity)).toBe(cell);
    expect(cellNodes()).toHaveLength(2);
  });

  it("releases the carried key once bravo's tab closes (G14)", async () => {
    renderStrip(<KeyProbe id={B.identity} />);
    expect(screen.getByTestId("key")).toHaveTextContent(`0:${B.identity}`);
    repoint(A, B);
    await settle();
    expect(screen.getByTestId("key")).toHaveTextContent(`0:${A.identity}`);
    // The release runs after the delivering task.
    await act(async () => {
      h.tabs = h.tabs.filter((t) => t.identity !== B.identity);
      h.current = null;
      deliver();
    });
    expect(screen.getByTestId("key")).toHaveTextContent(`0:${B.identity}`);
  });
});

describe("the announcement (AC-S)", () => {
  // Here, not at a case's end: a failing case still empties the real store.
  afterEach(async () => {
    await h.real?.__resetRepoTabsForTests();
  });

  it("speaks once, naming both repositories (G8)", () => {
    renderStrip();
    repoint(A, B);
    expect(vi.mocked(announceApp).mock.calls).toEqual([
      ["The alpha tab now shows bravo."],
    ]);
  });

  it("adds the folder suffix when the two names match (G8)", () => {
    const one = tabAt("C:\\one\\api");
    const two = tabAt("C:\\two\\api");
    h.tabs = [one, Z];
    h.current = one;
    useUiStore.setState({ repoPath: one.path, repoName: one.name });
    renderStrip();
    repoint(one, two);
    expect(vi.mocked(announceApp).mock.calls).toEqual([
      ["The api one tab now shows api two."],
    ]);
  });

  it("uses the alias from recents (G8)", () => {
    h.recents = [
      {
        path: B.path,
        name: "bravo",
        alias: "Bravo app",
        lastOpenedAt: "2026-11-01T00:00:00Z",
      },
    ];
    renderStrip();
    repoint(A, B);
    expect(vi.mocked(announceApp).mock.calls).toEqual([
      ["The alpha tab now shows Bravo app."],
    ]);
  });

  it("says nothing for a move, a slot change or a no-op (G8)", () => {
    renderStrip();
    act(() => {
      h.tabs = [Z, A];
      deliver();
    });
    act(() => {
      h.current = null;
      useUiStore.setState({ repoPath: C.path, repoName: C.name });
      deliver();
    });
    expect(announceApp).not.toHaveBeenCalled();
  });

  /** The real tab store, loaded with alpha and zulu. */
  async function realStore() {
    const real = h.real;
    if (real === null) throw new Error("the real tab store didn't load");
    await real.__resetRepoTabsForTests();
    h.disk = [A, Z];
    await real.loadRepoTabs();
    expect(real.getRepoTabs()).toEqual([A, Z]);
    return real;
  }

  it("says nothing when the store refuses a re-point (G8)", async () => {
    const real = await realStore();
    renderStrip();
    let accepted = true;
    act(() => {
      accepted = real.retargetRepoTab(A.identity, Z);
    });
    await settle();
    expect(accepted).toBe(false);
    expect(announceApp).not.toHaveBeenCalled();
  });

  it("speaks for a re-point the store makes (G8)", async () => {
    const real = await realStore();
    renderStrip();
    let accepted = false;
    act(() => {
      accepted = real.retargetRepoTab(A.identity, C);
    });
    await settle();
    expect(accepted).toBe(true);
    expect(vi.mocked(announceApp).mock.calls).toEqual([
      ["The alpha tab now shows charlie."],
    ]);
  });

  it("speaks an arrival announced earlier in the same task first (G8)", () => {
    renderStrip();
    act(() => {
      announceApp("Opened in bravo");
      repointNow(A, B);
    });
    expect(appAnnouncementSnapshot().text).toBe(
      "Opened in bravo. The alpha tab now shows bravo.",
    );
  });

  it("speaks only its own sentence after an earlier task's announcement (G8)", async () => {
    renderStrip();
    act(() => announceApp("Opened in bravo"));
    await settle();
    repoint(A, B);
    expect(appAnnouncementSnapshot().text).toBe(
      "The alpha tab now shows bravo.",
    );
  });

  it("speaks only the later of two re-points in one task (G8)", () => {
    renderStrip();
    act(() => {
      repointNow(A, B);
      repointNow(B, C);
    });
    expect(appAnnouncementSnapshot().text).toBe(
      "The bravo tab now shows charlie.",
    );
  });
});
