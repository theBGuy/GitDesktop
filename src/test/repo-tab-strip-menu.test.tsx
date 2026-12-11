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
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { RepoTabStrip } from "@/features/repo-tabs/RepoTabStrip";
import {
  CLOSE_OTHER_TABS,
  CLOSE_OTHER_TABS_NONE,
  CLOSE_TAB,
  MISSING_FOLDER,
  MOVE_LEFT,
  MOVE_LEFT_FIRST,
  MOVE_RIGHT,
  MOVE_RIGHT_LAST,
  moreTabsLabel,
  moreTabsText,
  TAB_CHANGE_NOT_SAVED,
  TAB_STRIP_LABEL,
} from "@/features/repo-tabs/strings";
import { stripItem } from "@/features/repo-tabs/strip-focus";
import { clearTabOpenState } from "@/features/repo-tabs/tab-open-state";
import { track } from "@/lib/analytics";
import {
  closeOtherRepoTabs,
  closeRepoTab,
  moveRepoTab,
  type RepoTabEntry,
} from "@/lib/repo-tabs/store";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The strip's overflow fold, row menu and drag reorder (AC-S12 to S14 and their
// AC-S10 rows) over the real tab routes, with the recents route, the tab store,
// the tab hooks and the measured width mocked at their seams. The width is
// injected per test through `h.width`; at a 16 px rem a cell is 96 px, + is 32,
// the slot 96 and "N more" 80.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  current: null as RepoTabEntry | null,
  settled: true,
  width: null as number | null,
  version: 0,
  listeners: new Set<() => void>(),
  open: vi.fn<(path: string) => Promise<boolean>>(),
  validate: vi.fn<(path: string) => Promise<{ root: string }>>(),
}));

// jsdom events are never trusted; the drag's cancel key reads this seam.
const trust = vi.hoisted(() => ({ trusted: true }));
vi.mock("@/features/projects/drag/trusted-event", () => ({
  isTrustedEvent: () => trust.trusted,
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

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: vi.fn(),
}));
vi.mock("@/lib/view-transition", () => ({
  startViewTransition: (update: () => void) => {
    update();
  },
}));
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
  validateRepo: (path: string) => h.validate(path),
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
  closeRepoTab: vi.fn((identity: string) => {
    h.tabs = h.tabs.filter((t) => t.identity !== identity);
    if (h.current?.identity === identity) h.current = null;
    bump();
    return Promise.resolve(null);
  }),
  closeOtherRepoTabs: vi.fn((identity: string) => {
    h.tabs = h.tabs.filter((t) => t.identity === identity);
    bump();
    return Promise.resolve(null);
  }),
  moveRepoTab: vi.fn((identity: string, toIndex: number) => {
    const from = h.tabs.findIndex((t) => t.identity === identity);
    const moved = h.tabs[from];
    if (moved === undefined) return Promise.resolve(null);
    const next = h.tabs.filter((_, i) => i !== from);
    next.splice(toIndex, 0, moved);
    h.tabs = next;
    bump();
    return Promise.resolve(null);
  }),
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

const OPEN = "C:\\work\\open";
const tabAt = (i: number): RepoTabEntry => ({
  identity: `id-${i}`,
  path: `C:\\work\\repo-${i}`,
  name: `repo-${i}`,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => tabAt(i));
const ids = (...at: number[]) => at.map((i) => `id-${i}`);
const [A, B, C] = many(3) as [RepoTabEntry, RepoTabEntry, RepoTabEntry];

beforeEach(() => {
  clearTabOpenState();
  h.tabs = [];
  h.current = null;
  h.settled = true;
  h.width = null;
  trust.trusted = true;
  h.open.mockReset().mockImplementation(async (path) => {
    useUiStore.setState({ repoPath: path });
    return true;
  });
  h.validate.mockReset().mockImplementation(async (root) => ({ root }));
  vi.mocked(closeRepoTab).mockClear();
  vi.mocked(closeOtherRepoTabs).mockClear();
  vi.mocked(moveRepoTab).mockClear();
  vi.mocked(track).mockClear();
  useUiStore.setState({ repoPath: OPEN, repoName: "open", view: "repo" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function renderStrip() {
  const stored: AppSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    recentRepos: [],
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
      <RepoTabStrip />
    </QueryClientProvider>,
  );
}

function item(key: string): HTMLElement {
  const el = stripItem(document, key);
  if (el === null) throw new Error(`no strip item ${key}`);
  return el;
}
const itemKeys = () =>
  [...document.querySelectorAll<HTMLElement>("[data-strip-item]")].map(
    (el) => el.dataset.stripItem,
  );
const strip = () => screen.getByRole("navigation", { name: TAB_STRIP_LABEL });
const tabCount = (n: number) => {
  h.tabs = many(n);
};
const menuItem = (name: string) => screen.findByRole("menuitem", { name });
/** The menu holding `row` takes focus a frame after it opens; keys wait. */
const menuHoldsFocus = (row: HTMLElement) =>
  waitFor(() =>
    expect(row.closest('[role="menu"]')?.contains(document.activeElement)).toBe(
      true,
    ),
  );
const repoTabOpened = () =>
  vi
    .mocked(track)
    .mock.calls.filter(([event]) => event.name === "repo_tab_opened")
    .map(([event]) => event.properties);

describe("the overflow fold (AC-S12)", () => {
  it("folds the trailing tabs into N more at 1280 px", () => {
    tabCount(15);
    h.current = tabAt(0);
    h.width = 1280;
    renderStrip();
    // floor((1280 - 32 - 80) / 96) = 12 cells beside "N more".
    expect(itemKeys()).toEqual([
      ...ids(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11),
      "more",
      "plus",
    ]);
    const more = item("more");
    expect(more.textContent).toBe(moreTabsText(3));
    expect(more.getAttribute("aria-label")).toBe(moreTabsLabel(3));
    // The width class matches tab-model's MORE_REM (5).
    expect(more.classList.contains("w-20")).toBe(true);
  });

  it("keeps a current tab past the cut, in the last visible cell", () => {
    tabCount(15);
    h.current = tabAt(14);
    h.width = 1280;
    renderStrip();
    expect(itemKeys()).toEqual([
      ...ids(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 14),
      "more",
      "plus",
    ]);
    expect(item("id-14").getAttribute("aria-current")).toBe("page");
  });

  it("renders every tab before the first measure", () => {
    tabCount(15);
    renderStrip();
    expect(itemKeys()).toEqual([
      ...many(15).map((t) => t.identity),
      "keep",
      "plus",
    ]);
  });

  it("never folds the slot or + and keeps one tab at 568 px", () => {
    tabCount(15);
    h.width = 568;
    renderStrip();
    // The slot shows (OPEN has no tab): floor((568 - 32 - 96 - 80) / 96) = 3.
    expect(itemKeys()).toEqual([...ids(0, 1, 2), "more", "keep", "plus"]);
    set(() => {
      h.width = 200;
    });
    expect(itemKeys()).toEqual([...ids(0), "more", "keep", "plus"]);
  });

  it("shows every tab while they fit", () => {
    tabCount(6);
    h.current = tabAt(0);
    h.width = 640;
    renderStrip();
    expect(itemKeys()).toEqual([...ids(0, 1, 2, 3, 4, 5), "plus"]);
  });

  it("puts N more in the roving order between the tabs and Keep", () => {
    tabCount(15);
    h.width = 568;
    renderStrip();
    act(() => item("id-2").focus());
    fireEvent.keyDown(item("id-2"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(item("more"));
    fireEvent.keyDown(item("more"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(item("keep"));
  });

  it("lists the folded tabs and opens a pick as an overflow tab pick", async () => {
    const user = userEvent.setup();
    tabCount(15);
    h.current = tabAt(0);
    h.width = 1280;
    renderStrip();
    await user.click(item("more"));
    const rows = await screen.findAllByRole("menuitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      "repo-12",
      "repo-13",
      "repo-14",
    ]);
    await user.click(await menuItem("repo-13"));
    await waitFor(() => expect(h.open).toHaveBeenCalledTimes(1));
    expect(h.open.mock.calls[0]?.[0]).toBe(tabAt(13).path);
    await waitFor(() =>
      expect(repoTabOpened()).toEqual([{ via: "overflow", tab_count: 15 }]),
    );
  });

  it("reads a folded same-named tab as its name, a space, then its suffix", async () => {
    const user = userEvent.setup();
    h.tabs = [
      ...many(12),
      { identity: "api-1", path: "C:\\one\\api", name: "api" },
      { identity: "api-2", path: "C:\\two\\api", name: "api" },
    ];
    h.current = tabAt(0);
    h.width = 1280;
    renderStrip();
    await user.click(item("more"));
    const rows = await screen.findAllByRole("menuitem");
    expect(rows.map((r) => r.textContent)).toEqual(["api one", "api two"]);
    expect((await menuItem("api one")).dataset.overflowTab).toBe("api-1");
  });

  it("marks a folded tab busy while it opens and missing once its folder is gone", async () => {
    const user = userEvent.setup();
    tabCount(15);
    h.current = tabAt(0);
    h.width = 1280;
    let finish!: (ok: boolean) => void;
    h.open.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    h.validate.mockRejectedValue({ kind: "notARepo", message: "gone" });
    renderStrip();
    await user.click(item("more"));
    await user.click(await menuItem("repo-12"));
    await user.click(item("more"));
    expect((await menuItem("repo-12")).getAttribute("aria-busy")).toBe("true");
    await user.keyboard("{Escape}");
    await act(async () => finish(false));
    await user.click(item("more"));
    const row = await menuItem("repo-12");
    await waitFor(() =>
      expect(row.getAttribute("aria-describedby")).not.toBeNull(),
    );
    const desc = document.getElementById(
      row.getAttribute("aria-describedby") ?? "",
    );
    expect(desc?.textContent).toBe(MISSING_FOLDER);
    expect(row.getAttribute("aria-busy")).toBeNull();
  });

  it("hands focus to N more when the focused tab folds on a resize (AC-S10)", () => {
    tabCount(15);
    h.current = tabAt(0);
    renderStrip();
    act(() => item("id-13").focus());
    set(() => {
      h.width = 1280;
    });
    expect(stripItem(document, "id-13")).toBeNull();
    expect(document.activeElement).toBe(item("more"));
  });

  it("hands focus to the roving stop when a focused N more goes (S-1)", () => {
    tabCount(15);
    h.current = tabAt(0);
    h.width = 1280;
    renderStrip();
    act(() => item("more").focus());
    set(() => {
      h.width = null;
    });
    expect(stripItem(document, "more")).toBeNull();
    expect(document.activeElement).toBe(item("id-0"));
  });

  it("forgets a focused tab once focus really leaves the row (S-2)", () => {
    tabCount(15);
    h.current = tabAt(0);
    renderStrip();
    const outside = document.body.appendChild(document.createElement("button"));
    act(() => item("id-13").focus());
    act(() => outside.focus());
    // Lost before the fold, so a tab still remembered would hand focus on.
    act(() => outside.blur());
    set(() => {
      h.width = 1280;
    });
    expect(stripItem(document, "id-13")).toBeNull();
    expect(document.activeElement).toBe(document.body);
    outside.remove();
  });

  it("forgets a focused tab blurred straight to the body before it folds (S-2)", () => {
    tabCount(15);
    h.current = tabAt(0);
    renderStrip();
    act(() => item("id-13").focus());
    act(() => item("id-13").blur());
    expect(document.activeElement).toBe(document.body);
    set(() => {
      h.width = 1280;
    });
    expect(stripItem(document, "id-13")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("reads the root font size once, folds by it, and never again on a rerender (S-9)", async () => {
    // A fresh strip module, so its read is not cached from an earlier test.
    const root = document.documentElement;
    root.style.fontSize = "20px";
    const spy = vi.spyOn(window, "getComputedStyle");
    const reads = () =>
      spy.mock.calls.filter(([el]) => el === document.documentElement).length;
    let unmount: (() => void) | null = null;
    try {
      vi.resetModules();
      const [strip, settingsApi] = await Promise.all([
        import("@/features/repo-tabs/RepoTabStrip"),
        import("@/lib/settings/api"),
      ]);
      const stored: AppSettings = {
        ...structuredClone(DEFAULT_SETTINGS),
        recentRepos: [],
      };
      vi.mocked(settingsApi.loadSettings).mockImplementation(async () =>
        structuredClone(stored),
      );
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      client.setQueryData(settingsKeys.settings, stored);
      tabCount(6);
      h.width = 640;
      ({ unmount } = render(
        <QueryClientProvider client={client}>
          <strip.RepoTabStrip />
        </QueryClientProvider>,
      ));
      // At 16 px all six fit; at 20 px four do, beside N more.
      expect(itemKeys()).toEqual([...ids(0, 1, 2, 3), "more", "plus"]);
      expect(reads()).toBe(1);
      set(() => {
        h.tabs = many(5);
      });
      set(() => {
        h.width = 1280;
      });
      expect(itemKeys()).toEqual([...ids(0, 1, 2, 3, 4), "plus"]);
      expect(reads()).toBe(1);
    } finally {
      unmount?.();
      spy.mockRestore();
      root.style.fontSize = "";
    }
  });
});

describe("the row menu (AC-S13)", () => {
  it("offers the four rows on a right-clicked tab, with the edge rows disabled", async () => {
    h.tabs = [A, B, C];
    renderStrip();
    fireEvent.contextMenu(item(A.identity));
    expect(await menuItem(CLOSE_TAB)).not.toHaveAttribute("aria-disabled");
    expect(await menuItem(CLOSE_OTHER_TABS)).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(await menuItem(MOVE_LEFT_FIRST)).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(await menuItem(MOVE_RIGHT)).not.toHaveAttribute("aria-disabled");
    expect(screen.getAllByRole("menuitem")).toHaveLength(4);
  });

  it("disables Move right on the last tab and Close other tabs on a lone tab", async () => {
    h.tabs = [A, B];
    renderStrip();
    fireEvent.contextMenu(item(B.identity));
    expect(await menuItem(MOVE_RIGHT_LAST)).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(await menuItem(MOVE_LEFT)).not.toHaveAttribute("aria-disabled");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    set(() => {
      h.tabs = [A];
    });
    fireEvent.contextMenu(item(A.identity));
    expect(await menuItem(CLOSE_OTHER_TABS_NONE)).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("opens no menu from a right-click elsewhere in the row", () => {
    tabCount(15);
    h.width = 568;
    renderStrip();
    for (const key of ["plus", "keep", "more"]) {
      const shown = fireEvent.contextMenu(item(key));
      expect(shown).toBe(false);
    }
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens from the Menu key and from Shift+F10 on a focused tab, not on +", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B];
    renderStrip();
    act(() => item("plus").focus());
    await user.keyboard("{ContextMenu}");
    expect(screen.queryByRole("menu")).toBeNull();
    act(() => item(B.identity).focus());
    await user.keyboard("{ContextMenu}");
    expect(await menuItem(MOVE_RIGHT_LAST)).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    act(() => item(A.identity).focus());
    await user.keyboard("{Shift>}{F10}{/Shift}");
    expect(await menuItem(MOVE_LEFT_FIRST)).toBeInTheDocument();
  });

  it("moves in full strip order and lands on the moved tab", async () => {
    const user = userEvent.setup();
    tabCount(15);
    h.current = tabAt(14);
    h.width = 1280;
    renderStrip();
    // Tab 14 shows in visible cell 11; its full index is 14.
    act(() => item("id-14").focus());
    await user.keyboard("{ContextMenu}");
    await user.click(await menuItem(MOVE_LEFT));
    expect(moveRepoTab).toHaveBeenCalledExactlyOnceWith("id-14", 13);
    await waitFor(() => expect(document.activeElement).toBe(item("id-14")));
  });

  it("Close other tabs keeps the tab and lands on it; Close tab closes and lands right", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    fireEvent.contextMenu(item(A.identity));
    await user.click(await menuItem(CLOSE_TAB));
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith(A.identity);
    await waitFor(() => expect(document.activeElement).toBe(item(B.identity)));
    fireEvent.contextMenu(item(C.identity));
    await user.click(await menuItem(CLOSE_OTHER_TABS));
    expect(closeOtherRepoTabs).toHaveBeenCalledExactlyOnceWith(C.identity);
    expect(itemKeys()).toEqual([C.identity, "keep", "plus"]);
    await waitFor(() => expect(document.activeElement).toBe(item(C.identity)));
  });

  it("knows its tab from a long press, which sends no contextmenu (S-6)", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    fireEvent.contextMenu(item(A.identity));
    await menuItem(CLOSE_TAB);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // Base UI opens on a 500 ms touch hold through its own timer.
    const hold = new Event("touchstart", { bubbles: true, cancelable: true });
    Object.defineProperty(hold, "touches", {
      value: [{ clientX: 120, clientY: 10 }],
    });
    act(() => {
      item(B.identity).dispatchEvent(hold);
    });
    await act(() => new Promise((r) => setTimeout(r, 600)));
    await user.click(await menuItem(CLOSE_TAB));
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith(B.identity);
  });

  it("closes when its tab leaves the list while it is open, and lands by the close rule (S-6)", async () => {
    h.tabs = [A, B, C];
    renderStrip();
    act(() => item(A.identity).focus());
    fireEvent.contextMenu(item(A.identity));
    await menuItem(CLOSE_TAB);
    set(() => {
      h.tabs = [B, C];
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(item(B.identity)));
  });

  // Five tabs at 400 px: A, B and C show, D and E fold; closing C unfolds D.
  const unfoldingStrip = () => {
    tabCount(5);
    h.current = tabAt(0);
    h.width = 400;
    renderStrip();
    expect(itemKeys()).toEqual([...ids(0, 1, 2), "more", "plus"]);
  };
  const settleFocus = () => act(() => new Promise((r) => setTimeout(r, 50)));

  it("Close tab from the menu lands by the strip's close rule when the close unfolds a tab (S-14)", async () => {
    const user = userEvent.setup();
    unfoldingStrip();
    act(() => item("id-2").focus());
    await user.keyboard("{ContextMenu}");
    await user.click(await menuItem(CLOSE_TAB));
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith("id-2");
    expect(itemKeys()).toEqual([...ids(0, 1, 3), "more", "plus"]);
    await waitFor(() => expect(document.activeElement).toBe(item("id-3")));
    await settleFocus();
    expect(document.activeElement).toBe(item("id-3"));
  });

  it("a menu whose tab another window closed lands by the same rule when the close unfolds a tab (S-14)", async () => {
    unfoldingStrip();
    act(() => item("id-2").focus());
    fireEvent.contextMenu(item("id-2"));
    await menuItem(CLOSE_TAB);
    set(() => {
      h.tabs = h.tabs.filter((t) => t.identity !== "id-2");
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(item("id-3")));
    await settleFocus();
    expect(document.activeElement).toBe(item("id-3"));
  });

  it("a tab moved from its menu into the overflow hands focus to N more", async () => {
    const user = userEvent.setup();
    unfoldingStrip();
    act(() => item("id-2").focus());
    await user.keyboard("{ContextMenu}");
    await user.click(await menuItem(MOVE_RIGHT));
    expect(moveRepoTab).toHaveBeenCalledExactlyOnceWith("id-2", 3);
    expect(itemKeys()).toEqual([...ids(0, 1, 3), "more", "plus"]);
    await waitFor(() => expect(document.activeElement).toBe(item("more")));
    await settleFocus();
    expect(document.activeElement).toBe(item("more"));
  });

  it("closing the last tab from its row menu lands on the repository picker", async () => {
    const user = userEvent.setup();
    const picker = document.createElement("button");
    picker.type = "button";
    picker.textContent = "Repo";
    picker.dataset.repoPickerTrigger = "";
    document.body.appendChild(picker);
    try {
      h.tabs = [A];
      renderStrip();
      act(() => item(A.identity).focus());
      await user.keyboard("{ContextMenu}");
      await user.click(await menuItem(CLOSE_TAB));
      expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith(A.identity);
      expect(
        screen.queryByRole("navigation", { name: TAB_STRIP_LABEL }),
      ).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(picker));
      await settleFocus();
      expect(document.activeElement).toBe(picker);
    } finally {
      picker.remove();
    }
  });

  it("a menu reopened before the last one's close completed drops that close's landing (S-17)", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    act(() => item(C.identity).focus());
    fireEvent.contextMenu(item(C.identity));
    const close = await menuItem(CLOSE_TAB);
    const b = item(B.identity);
    const bFocused = vi.fn();
    b.addEventListener("focus", bFocused);
    act(() => {
      fireEvent.click(close);
      item(A.identity).focus();
    });
    // With C gone, its close is a landing held until the menu's exit ends; the
    // reopen, with no frame in between, must drop it.
    expect(itemKeys()).not.toContain(C.identity);
    act(() => {
      fireEvent.contextMenu(item(A.identity));
    });
    const moveLeft = await menuItem(MOVE_LEFT_FIRST);
    expect(moveLeft).toBeInTheDocument();
    await menuHoldsFocus(moveLeft);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    // That landing (C's left neighbour) never runs, not even for a moment.
    expect(itemKeys()).toEqual([A.identity, B.identity, "keep", "plus"]);
    expect(item(B.identity)).toBe(b);
    expect(bFocused).not.toHaveBeenCalled();
  });

  it("drops a repeated Enter on a menu item, and acts on a fresh one", async () => {
    h.tabs = [A, B];
    renderStrip();
    fireEvent.contextMenu(item(A.identity));
    const row = await menuItem(CLOSE_OTHER_TABS);
    act(() => row.focus());
    fireEvent.keyDown(row, { key: "Enter", repeat: true });
    expect(closeOtherRepoTabs).not.toHaveBeenCalled();
    fireEvent.keyDown(row, { key: "Enter" });
    expect(closeOtherRepoTabs).toHaveBeenCalledExactlyOnceWith(A.identity);
  });

  it("a held Enter on the menu's Close tab lands only on its keyup and picks nothing", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B];
    renderStrip();
    act(() => item(A.identity).focus());
    await user.keyboard("{ContextMenu}");
    const row = await menuItem(CLOSE_TAB);
    act(() => row.focus());
    await user.keyboard("{Enter>3}");
    expect(closeRepoTab).toHaveBeenCalledTimes(1);
    expect(h.open).not.toHaveBeenCalled();
    await settleFocus();
    expect(document.activeElement).not.toBe(item(B.identity));
    await user.keyboard("{/Enter}");
    await waitFor(() => expect(document.activeElement).toBe(item(B.identity)));
    expect(h.open).not.toHaveBeenCalled();
  });
});

describe("a held Enter or Space on a strip button (D9)", () => {
  // fireEvent answers false when a handler prevented the keydown, which on a
  // native button is what keeps the key's click from firing.
  const repeated = (el: Element, key: string) =>
    fireEvent.keyDown(el, { key, repeat: true });
  const closeButtonOf = (identity: string): HTMLElement => {
    const pick = item(identity);
    const cell = pick.closest("[data-strip-cell]");
    const close = [...(cell?.querySelectorAll("button") ?? [])].find(
      (b) => b !== pick,
    );
    if (close === undefined) throw new Error(`no close button on ${identity}`);
    return close;
  };

  it("a held Enter on Move right moves once and opens the tab it lands on never (HK1)", async () => {
    const user = userEvent.setup();
    tabCount(4);
    renderStrip();
    act(() => item("id-1").focus());
    await user.keyboard("{ContextMenu}");
    const row = await menuItem(MOVE_RIGHT);
    act(() => row.focus());
    await user.keyboard("{Enter>}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    for (let i = 0; i < 3; i++)
      expect(repeated(item("id-1"), "Enter")).toBe(false);
    expect(moveRepoTab).toHaveBeenCalledTimes(1);
    expect(h.open).not.toHaveBeenCalled();
    await user.keyboard("{/Enter}");
    expect(h.open).not.toHaveBeenCalled();
  });

  it("a held Enter on Close tab presses no strip button afterwards (HK2)", async () => {
    const user = userEvent.setup();
    tabCount(4);
    renderStrip();
    act(() => item("id-1").focus());
    await user.keyboard("{ContextMenu}");
    const row = await menuItem(CLOSE_TAB);
    act(() => row.focus());
    await user.keyboard("{Enter>}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith("id-1");
    const buttons = [
      ...document.querySelectorAll<HTMLElement>("[data-strip-item]"),
      ...ids(0, 2, 3).map(closeButtonOf),
    ];
    expect(buttons).toHaveLength(8);
    for (const b of buttons) expect(repeated(b, "Enter")).toBe(false);
    await user.keyboard("{/Enter}");
    expect(h.open).not.toHaveBeenCalled();
  });

  it("a fresh Enter still activates, and a held one clicks once (HK3)", async () => {
    const user = userEvent.setup();
    tabCount(3);
    renderStrip();
    expect(fireEvent.keyDown(item("id-1"), { key: "Enter" })).toBe(true);
    const pick = item("id-2");
    const clicks = vi.fn();
    pick.addEventListener("click", clicks);
    act(() => pick.focus());
    await user.keyboard("{Enter>3}");
    expect(clicks).toHaveBeenCalledTimes(1);
    await user.keyboard("{/Enter}");
    expect(clicks).toHaveBeenCalledTimes(1);
  });

  it("drops a repeated Enter and Space on every kind of strip button (HK4)", () => {
    tabCount(15);
    h.width = 568;
    renderStrip();
    expect(itemKeys()).toEqual([...ids(0, 1, 2), "more", "keep", "plus"]);
    const buttons = {
      pick: item("id-0"),
      close: closeButtonOf("id-0"),
      more: item("more"),
      keep: item("keep"),
      plus: item("plus"),
    };
    for (const [kind, el] of Object.entries(buttons))
      for (const key of ["Enter", " "])
        expect([kind, key, repeated(el, key)]).toEqual([kind, key, false]);
  });

  it("leaves a repeated arrow, Home and End moving focus (HK5)", () => {
    h.tabs = [A, B, C];
    renderStrip();
    act(() => item(A.identity).focus());
    repeated(item(A.identity), "ArrowRight");
    expect(document.activeElement).toBe(item(B.identity));
    repeated(item(B.identity), "End");
    expect(document.activeElement).toBe(item("plus"));
    repeated(item("plus"), "Home");
    expect(document.activeElement).toBe(item(A.identity));
  });
});

describe("drag reorder (AC-S14)", () => {
  // Visible cells laid out 100 px apart, in DOM order.
  function stubCells() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const cells = [
          ...document.querySelectorAll<HTMLElement>("[data-strip-cell]"),
        ];
        const at = cells.indexOf(this.closest("[data-strip-cell]") as never);
        return at === -1
          ? new DOMRect(0, 0, 0, 0)
          : new DOMRect(at * 100, 0, 100, 30);
      },
    );
  }
  const init = (x: number, extra: object = {}) => ({
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    button: 0,
    buttons: 1,
    clientX: x,
    clientY: 10,
    ...extra,
  });
  const press = (key: string, x: number, extra: object = {}) =>
    fireEvent.pointerDown(item(key), init(x, extra));
  const move = (x: number, extra: object = {}) =>
    fireEvent.pointerMove(document.body, init(x, extra));
  const release = (x: number, extra: object = {}) =>
    fireEvent.pointerUp(document.body, init(x, { buttons: 0, ...extra }));
  const cell = (identity: string) =>
    [...document.querySelectorAll<HTMLElement>("[data-strip-cell]")].find(
      (el) => el.dataset.stripCell === identity,
    );

  it("lifts after 5 px, marks the slot without moving anything, and drops in full order", async () => {
    h.tabs = [A, B, C];
    renderStrip();
    stubCells();
    press(A.identity, 50);
    move(53);
    expect(cell(A.identity)?.dataset.lifted).toBeUndefined();
    move(260);
    expect(cell(A.identity)?.dataset.lifted).toBe("true");
    expect(cell(A.identity)?.className).toContain("opacity-50");
    expect(cell(C.identity)?.className).toContain("after:right-0");
    expect(itemKeys()).toEqual([
      A.identity,
      B.identity,
      C.identity,
      "keep",
      "plus",
    ]);
    release(260);
    expect(moveRepoTab).toHaveBeenCalledExactlyOnceWith(A.identity, 2);
    expect(cell(A.identity)?.dataset.lifted).toBeUndefined();
    // The click that ends the drag picks nothing, also once a pick's async
    // route would have run.
    fireEvent.click(item(A.identity));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(h.open).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(item(A.identity)));
    // A later plain click is a pick again.
    fireEvent.click(item(B.identity));
    await waitFor(() => expect(h.open).toHaveBeenCalledTimes(1));
  });

  it("a press that moves under 5 px is a click", async () => {
    h.tabs = [A, B];
    renderStrip();
    stubCells();
    press(A.identity, 50);
    move(53);
    release(53);
    fireEvent.click(item(A.identity));
    expect(moveRepoTab).not.toHaveBeenCalled();
    await waitFor(() => expect(h.open).toHaveBeenCalledTimes(1));
  });

  it("drops onto the full-order index of the visible cell under the pointer", () => {
    tabCount(15);
    h.current = tabAt(14);
    h.width = 1280;
    renderStrip();
    stubCells();
    press("id-0", 50);
    // Past the last visible cell (tab 14 in cell 11); folded tabs take no part.
    move(5000);
    release(5000);
    expect(moveRepoTab).toHaveBeenCalledExactlyOnceWith("id-0", 14);
  });

  it.each<[string, () => void]>([
    ["Escape", () => fireEvent.keyDown(document.body, { key: "Escape" })],
    ["pointercancel", () => fireEvent.pointerCancel(document.body, init(260))],
    ["a window blur", () => fireEvent.blur(window)],
    [
      "lost pointer capture",
      () =>
        fireEvent(
          cell(A.identity) as HTMLElement,
          new Event("lostpointercapture"),
        ),
    ],
    [
      "the tab list changing",
      () =>
        set(() => {
          h.tabs = [...h.tabs, tabAt(7)];
        }),
    ],
  ])("cancels with no write on %s", (_, cancel) => {
    h.tabs = [A, B, C];
    renderStrip();
    stubCells();
    press(A.identity, 50);
    move(260);
    expect(cell(A.identity)?.dataset.lifted).toBe("true");
    cancel();
    expect(cell(A.identity)?.dataset.lifted).toBeUndefined();
    release(260);
    expect(moveRepoTab).not.toHaveBeenCalled();
  });

  it("an untrusted Escape does not cancel (S-8)", () => {
    h.tabs = [A, B, C];
    renderStrip();
    stubCells();
    press(A.identity, 50);
    move(260);
    trust.trusted = false;
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(cell(A.identity)?.dataset.lifted).toBe("true");
    trust.trusted = true;
    release(260);
    expect(moveRepoTab).toHaveBeenCalledExactlyOnceWith(A.identity, 2);
  });

  it.each<[string, object]>([
    ["touch", { pointerType: "touch" }],
    ["pen", { pointerType: "pen" }],
    ["a middle press", { button: 1, buttons: 4 }],
    ["a Shift press", { shiftKey: true }],
    ["an Alt press", { altKey: true }],
  ])("never lifts on %s", (_, extra) => {
    h.tabs = [A, B, C];
    renderStrip();
    stubCells();
    press(A.identity, 50, extra);
    move(260, extra);
    expect(cell(A.identity)?.dataset.lifted).toBeUndefined();
    release(260, extra);
    expect(moveRepoTab).not.toHaveBeenCalled();
  });

  it("keeps the strip laid out the same while lifted", () => {
    h.tabs = [A, B, C];
    renderStrip();
    stubCells();
    const before = strip().innerHTML.replace(/ class="[^"]*"/g, "");
    press(A.identity, 50);
    move(160);
    const lifted = strip()
      .innerHTML.replace(/ class="[^"]*"/g, "")
      .replace(/ data-lifted="true"/g, "");
    expect(lifted).toBe(before);
  });
});

describe("one pending landing under a held key", () => {
  const settleFocus = () => act(() => new Promise((r) => setTimeout(r, 50)));
  const keyUp = () => fireEvent.keyUp(document.body, { key: "Enter" });

  it("a tab that folds and unfolds under a held key gets its focus back (L4)", () => {
    tabCount(8);
    h.current = tabAt(0);
    h.width = 600;
    renderStrip();
    expect(itemKeys()).toEqual([...ids(0, 1, 2, 3, 4), "more", "plus"]);
    act(() => item("id-4").focus());
    fireEvent.keyDown(item("id-4"), { key: "Enter" });
    set(() => {
      h.width = 400;
    });
    expect(stripItem(document, "id-4")).toBeNull();
    set(() => {
      h.width = 600;
    });
    keyUp();
    expect(document.activeElement).toBe(item("id-4"));
  });

  it("a menu close's landing, then another menu and a focus move: the keyup leaves focus there (L5)", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    act(() => item(C.identity).focus());
    fireEvent.contextMenu(item(C.identity));
    const row = await menuItem(CLOSE_TAB);
    act(() => row.focus());
    await user.keyboard("{Enter>}");
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith(C.identity);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    // The landing waits for the key's release.
    expect(document.activeElement).not.toBe(item(B.identity));
    fireEvent.contextMenu(item(A.identity));
    await menuHoldsFocus(await menuItem(CLOSE_TAB));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    act(() => item(A.identity).focus());
    await user.keyboard("{/Enter}");
    await settleFocus();
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("the overflow menu's opening drops the pending landing (L13)", () => {
    tabCount(15);
    h.current = tabAt(0);
    renderStrip();
    act(() => item("id-13").focus());
    fireEvent.keyDown(item("id-13"), { key: "Enter" });
    set(() => {
      h.width = 1280;
    });
    expect(stripItem(document, "id-13")).toBeNull();
    expect(document.activeElement).toBe(document.body);
    act(() => {
      fireEvent.click(item("more"));
      keyUp();
    });
    expect(document.activeElement).toBe(document.body);
  });

  it("a held Enter on Close tab lands on the neighbour, not on an earlier popup's trigger (L15)", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B];
    renderStrip();
    await user.click(item("plus"));
    // Base UI focuses the filter, the popup's first tabbable, a frame after it
    // opens; Escape waits.
    const filter = await screen.findByRole("textbox", {
      name: "Filter repositories",
    });
    await waitFor(() => expect(filter).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Filter repositories" }),
      ).toBeNull(),
    );
    act(() => item(A.identity).focus());
    await user.keyboard("{ContextMenu}");
    const row = await menuItem(CLOSE_TAB);
    act(() => row.focus());
    await user.keyboard("{Enter>}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    // Base UI hands focus to the earlier popup's trigger; the landing waits for
    // the key's release.
    expect(document.activeElement).toBe(item("plus"));
    await user.keyboard("{/Enter}");
    await settleFocus();
    expect(document.activeElement).toBe(item(B.identity));
  });
});

describe("a row menu reopened inside the last one's exit (D11)", () => {
  const settleFocus = () => act(() => new Promise((r) => setTimeout(r, 50)));

  it("a fresh menu's dismissal leaves focus where it was before the open (L14)", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    act(() => item(B.identity).focus());
    fireEvent.contextMenu(item(A.identity));
    await menuHoldsFocus(await menuItem(CLOSE_TAB));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    expect(document.activeElement).toBe(item(B.identity));
  });

  it("a reopened menu's dismissal lands on its own tab (RH1)", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    fireEvent.contextMenu(item(C.identity));
    const close = await menuItem(CLOSE_TAB);
    act(() => {
      fireEvent.click(close);
      fireEvent.contextMenu(item(A.identity));
    });
    const moveLeft = await menuItem(MOVE_LEFT_FIRST);
    expect(moveLeft).toBeInTheDocument();
    await menuHoldsFocus(moveLeft);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    expect(itemKeys()).toEqual([A.identity, B.identity, "keep", "plus"]);
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a reopened menu's outside press lands on its own tab too (RH2)", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    fireEvent.contextMenu(item(C.identity));
    const close = await menuItem(CLOSE_TAB);
    act(() => {
      fireEvent.click(close);
      fireEvent.contextMenu(item(A.identity));
    });
    expect(await menuItem(MOVE_LEFT_FIRST)).toBeInTheDocument();
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    expect(itemKeys()).toEqual([A.identity, B.identity, "keep", "plus"]);
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a reopened menu closed by keyboard traversal holds nothing: Base UI places focus", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    fireEvent.contextMenu(item(C.identity));
    const close = await menuItem(CLOSE_TAB);
    act(() => {
      fireEvent.click(close);
      fireEvent.contextMenu(item(A.identity));
    });
    const moveLeft = await menuItem(MOVE_LEFT_FIRST);
    expect(moveLeft).toBeInTheDocument();
    await menuHoldsFocus(moveLeft);
    // Shift+Tab closes a menu with Base UI's focus-out reason.
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    expect(itemKeys()).toEqual([A.identity, B.identity, "keep", "plus"]);
    expect(document.activeElement).not.toBe(item(A.identity));
  });
});

describe("a row menu whose action removes its own focused tab", () => {
  const settleFocus = () => act(() => new Promise((r) => setTimeout(r, 50)));

  // A control outside the strip that an earlier Base UI popup opened from and
  // returned focus to: the newest element Base UI remembers once a closing
  // menu's own return target is gone.
  async function earlierPopup(user: ReturnType<typeof userEvent.setup>) {
    render(
      <Popover>
        <PopoverTrigger>Earlier popup</PopoverTrigger>
        <PopoverContent>
          <button type="button">Inside</button>
        </PopoverContent>
      </Popover>,
    );
    const outside = screen.getByRole("button", { name: "Earlier popup" });
    await user.click(outside);
    await screen.findByRole("button", { name: "Inside" });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Inside" })).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement).toBe(outside));
    return outside;
  }

  it("Close tab from the keyboard lands by the close rule, not on an earlier popup's control", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    h.current = A;
    renderStrip();
    const outside = await earlierPopup(user);
    act(() => item(B.identity).focus());
    await user.keyboard("{Shift>}{F10}{/Shift}");
    const row = await menuItem(CLOSE_TAB);
    act(() => row.focus());
    await user.keyboard("{Enter>}");
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith(B.identity);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    // The closed tab took the menu's return target with it.
    expect(document.activeElement).toBe(outside);
    await user.keyboard("{/Enter}");
    await settleFocus();
    expect(document.activeElement).toBe(item(C.identity));
  });

  it("a Move that folds the tab lands on N more, not on an earlier popup's control", async () => {
    const user = userEvent.setup();
    tabCount(5);
    h.current = tabAt(0);
    h.width = 400;
    renderStrip();
    expect(itemKeys()).toEqual([...ids(0, 1, 2), "more", "plus"]);
    const outside = await earlierPopup(user);
    act(() => item("id-2").focus());
    await user.keyboard("{Shift>}{F10}{/Shift}");
    const row = await menuItem(MOVE_RIGHT);
    act(() => row.focus());
    await user.keyboard("{Enter>}");
    expect(moveRepoTab).toHaveBeenCalledExactlyOnceWith("id-2", 3);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    expect(itemKeys()).toEqual([...ids(0, 1, 3), "more", "plus"]);
    expect(document.activeElement).toBe(outside);
    await user.keyboard("{/Enter}");
    await settleFocus();
    expect(document.activeElement).toBe(item("more"));
  });

  it("a menu whose own focused tab leaves the list while it is open lands by the close rule, not on an earlier popup's control", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    h.current = A;
    renderStrip();
    const outside = await earlierPopup(user);
    act(() => item(B.identity).focus());
    await user.keyboard("{Shift>}{F10}{/Shift}");
    await menuItem(CLOSE_TAB);
    set(() => {
      h.tabs = [A, C];
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    expect(document.activeElement).not.toBe(outside);
    expect(document.activeElement).toBe(item(C.identity));
  });

  it("a menu opened by a right-click while focus is outside the strip leaves it there after a held Enter on Close tab", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    h.current = A;
    renderStrip();
    render(<button type="button">Outside</button>);
    const outside = screen.getByRole("button", { name: "Outside" });
    act(() => outside.focus());
    fireEvent.contextMenu(item(B.identity));
    const row = await menuItem(CLOSE_TAB);
    await menuHoldsFocus(row);
    act(() => row.focus());
    await user.keyboard("{Enter>}");
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith(B.identity);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settleFocus();
    await user.keyboard("{/Enter}");
    await settleFocus();
    expect(document.activeElement).toBe(outside);
  });
});

describe("a failed save of a row-menu write (D7)", () => {
  const failed = async () => ({ error: new Error("disk full") });
  const notices = () =>
    vi.mocked(toast.error).mock.calls.map(([title]) => title);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    vi.mocked(toast.error).mockClear();
  });

  it("a failed save of Close other tabs shows one notice", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    vi.mocked(closeOtherRepoTabs).mockImplementationOnce(failed);
    renderStrip();
    fireEvent.contextMenu(item(B.identity));
    await user.click(await menuItem(CLOSE_OTHER_TABS));
    expect(closeOtherRepoTabs).toHaveBeenCalledExactlyOnceWith(B.identity);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(notices()[0]).toBe(TAB_CHANGE_NOT_SAVED);
    await settle();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("a failed save of a close shows one notice", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    vi.mocked(closeRepoTab).mockImplementationOnce(failed);
    renderStrip();
    fireEvent.contextMenu(item(A.identity));
    await user.click(await menuItem(CLOSE_TAB));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(notices()).toEqual([TAB_CHANGE_NOT_SAVED]);
  });

  it("a failed save of a move shows one notice", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    vi.mocked(moveRepoTab).mockImplementationOnce(failed);
    renderStrip();
    fireEvent.contextMenu(item(A.identity));
    await user.click(await menuItem(MOVE_RIGHT));
    expect(moveRepoTab).toHaveBeenCalledExactlyOnceWith(A.identity, 1);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(notices()).toEqual([TAB_CHANGE_NOT_SAVED]);
  });

  it("a saved close, Close other tabs and move show no notice", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B, C];
    renderStrip();
    fireEvent.contextMenu(item(A.identity));
    await user.click(await menuItem(MOVE_RIGHT));
    fireEvent.contextMenu(item(C.identity));
    await user.click(await menuItem(CLOSE_TAB));
    fireEvent.contextMenu(item(B.identity));
    await user.click(await menuItem(CLOSE_OTHER_TABS));
    expect(moveRepoTab).toHaveBeenCalledTimes(1);
    expect(closeRepoTab).toHaveBeenCalledTimes(1);
    expect(closeOtherRepoTabs).toHaveBeenCalledTimes(1);
    await settle();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
