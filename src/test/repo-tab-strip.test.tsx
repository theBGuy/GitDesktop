import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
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
  RepoTabStrip,
  TAB_CELL_CLASS,
} from "@/features/repo-tabs/RepoTabStrip";
import {
  closeTabLabel,
  keepLabel,
  MISSING_FOLDER,
  PLUS_LABEL,
  provisionalSlotText,
  TAB_STRIP_LABEL,
  worktreeLabel,
} from "@/features/repo-tabs/strings";
import { stripItem } from "@/features/repo-tabs/strip-focus";
import { clearTabOpenState } from "@/features/repo-tabs/tab-open-state";
import { ADD_TAB_HOLD_BOUND_MS } from "@/features/repo-tabs/use-tab-open";
import { hasLiveHandler } from "@/lib/hotkeys/handler-registry";
import { dispatchShortcut } from "@/lib/hotkeys/hotkeys";
import {
  closeOtherRepoTabs,
  closeRepoTab,
  moveRepoTab,
  type RepoTabEntry,
} from "@/lib/repo-tabs/store";
import {
  type AppSettings,
  loadSettings,
  type RecentRepo,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The strip over the real tab routes (useOpenTab, useTabCommands, the busy and
// missing marks), with the recents route, the tab store and the tab hooks
// mocked at their seams. The hooks are reactive: a test changes them through
// `set`, and the store mock's close and add notify the same way.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  current: null as RepoTabEntry | null,
  settled: true,
  version: 0,
  listeners: new Set<() => void>(),
  recents: [] as RecentRepo[],
  label: {
    label: "open",
    worktreeName: null as string | null,
    pickerCurrentPath: null as string | null,
  },
  listProps: [] as { pick?: string; currentPath: string | null }[],
  // Each render's `onOpened`, so a test can settle an earlier opening's add.
  opened: [] as (() => void)[],
  open: vi.fn<
    (
      path: string,
      source?: "recent" | "picker",
      stillCurrent?: () => boolean,
      opts?: { preferMain?: boolean },
    ) => Promise<boolean>
  >(),
  add: vi.fn<(repo: { path: string; name: string }) => Promise<RepoTabEntry>>(),
  validate: vi.fn<(path: string) => Promise<{ root: string }>>(),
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
// jsdom lays nothing out, so a measured width would be 0 and fold every tab
// but one; this file tests the unmeasured strip, which renders every tab.
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, null],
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
  addRepoTab: (repo: { path: string; name: string }) => h.add(repo),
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
  useOpenRepoLabel: () => h.label,
}));
vi.mock("@/features/repository/RepoList", () => ({
  RepoList: (props: {
    pick?: string;
    currentPath?: string | null;
    onOpened?: () => void;
  }) => {
    h.listProps.push({
      pick: props.pick,
      currentPath: props.currentPath ?? null,
    });
    if (props.onOpened !== undefined) h.opened.push(props.onOpened);
    return <input aria-label="Filter repositories" />;
  },
}));
vi.mock("@/features/repository/RepoDialogs", () => ({
  RepoAliasDialog: () => null,
  RemoveRepoDialog: () => null,
}));

const OPEN = "C:\\work\\open";
function tabAt(path: string, identity = `id:${path}`): RepoTabEntry {
  return { identity, path, name: path.split(/[\\/]/).pop() ?? path };
}
const A = tabAt("C:\\work\\alpha");
const B = tabAt("C:\\work\\bravo");
// Quotes, backslashes and spaces: lookups must never build a selector from it.
const C = tabAt("C:\\work\\charlie", `id "q\\ x' ]`);
const OPEN_TAB = tabAt(OPEN);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  clearTabOpenState();
  h.tabs = [];
  h.current = null;
  h.settled = true;
  h.recents = [];
  h.label = { label: "open", worktreeName: null, pickerCurrentPath: OPEN };
  h.listProps = [];
  h.opened = [];
  h.open.mockReset().mockResolvedValue(true);
  h.add.mockReset();
  h.validate.mockReset().mockImplementation(async (root) => ({ root }));
  vi.mocked(closeRepoTab).mockClear();
  vi.mocked(closeOtherRepoTabs).mockClear();
  vi.mocked(moveRepoTab).mockClear();
  vi.mocked(toast.error).mockClear();
  useUiStore.setState({ repoPath: OPEN, repoName: "open", view: "repo" });
});

afterEach(() => {
  vi.useRealTimers();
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
      <div data-testid="column">
        <RepoTabStrip />
        {below}
      </div>
    </QueryClientProvider>,
  );
}

const strip = () => screen.queryByRole("navigation", { name: TAB_STRIP_LABEL });
function item(key: string): HTMLElement {
  const el = stripItem(document, key);
  if (el === null) throw new Error(`no strip item ${key}`);
  return el;
}
const itemKeys = () =>
  [...document.querySelectorAll<HTMLElement>("[data-strip-item]")].map(
    (el) => el.dataset.stripItem,
  );
const rovingStops = () =>
  [...(strip()?.querySelectorAll<HTMLElement>("button") ?? [])].filter(
    (el) => el.tabIndex === 0,
  );

describe("the row (AC-S1, S2, S3, S4, S8)", () => {
  const RING_CLASSES = [
    "focus-visible:ring-2",
    "focus-visible:ring-inset",
    "focus-visible:ring-ring",
  ];

  it("renders no row while there are no tabs, slot included, and one with the first tab", () => {
    renderStrip();
    expect(strip()).toBeNull();
    expect(document.querySelector("[data-strip-slot]")).toBeNull();
    set(() => {
      h.tabs = [A];
    });
    expect(strip()).not.toBeNull();
    set(() => {
      h.tabs = [];
    });
    expect(strip()).toBeNull();
  });

  it("lays out the tabs in strip order, then the slot, then +", () => {
    h.tabs = [B, A];
    renderStrip();
    expect(itemKeys()).toEqual([B.identity, A.identity, "keep", "plus"]);
    expect(
      screen.getByRole("button", { name: closeTabLabel("bravo") }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: PLUS_LABEL })).toBeVisible();
  });

  it("shows the alias and a parent-folder suffix only while two shown names collide", () => {
    const api1 = tabAt("C:\\one\\api");
    const api2 = tabAt("C:\\two\\api");
    h.tabs = [api1, api2, A];
    h.recents = [
      {
        path: "c:/WORK/alpha",
        name: "alpha",
        alias: "Alpha Prime",
        lastOpenedAt: "2026-11-01T00:00:00Z",
      },
    ];
    renderStrip();
    expect(item(api1.identity).textContent).toBe("api one");
    expect(item(api2.identity).textContent).toBe("api two");
    expect(screen.getByRole("button", { name: "api one" })).toBe(
      item(api1.identity),
    );
    expect(item(A.identity).textContent).toBe("Alpha Prime");
    // Beside a suffix each text takes half and gives back what it leaves.
    for (const tab of [api1, api2]) {
      const [name, suffix] = item(tab.identity).querySelectorAll("span");
      for (const half of [name, suffix])
        expect(half).toHaveClass("flex-1", "min-w-0", "max-w-max", "truncate");
      expect(suffix).toHaveClass("ml-auto");
      expect(suffix).not.toHaveClass("max-w-16");
    }
    expect(item(A.identity).querySelector("span")?.className).toBe(
      "min-w-0 flex-1 truncate",
    );
    act(() => {
      void vi.mocked(closeRepoTab)(api2.identity);
    });
    expect(item(api1.identity).textContent).toBe("api");
  });

  it("marks only useCurrentTab()'s tab, never a path match", () => {
    h.tabs = [A, OPEN_TAB];
    h.settled = false;
    renderStrip();
    // The open path matches OPEN_TAB, but the hook has not answered: no mark.
    expect(document.querySelector("[aria-current]")).toBeNull();
    set(() => {
      h.current = OPEN_TAB;
      h.settled = true;
    });
    expect(item(OPEN_TAB.identity).getAttribute("aria-current")).toBe("page");
    expect(item(A.identity).hasAttribute("aria-current")).toBe(false);
    expect(document.querySelectorAll("[aria-current]")).toHaveLength(1);
  });

  it("marks nothing with no repository open", () => {
    h.tabs = [A, B];
    useUiStore.setState({ repoPath: null, repoName: null, view: "welcome" });
    renderStrip();
    expect(document.querySelector("[aria-current]")).toBeNull();
    expect(document.querySelector("[data-strip-slot]")).toBeNull();
  });

  it("shows the provisional slot only once the open repository's tab is decided as none", () => {
    h.tabs = [A];
    h.settled = false;
    h.label = { label: "gamma", worktreeName: "feat", pickerCurrentPath: OPEN };
    renderStrip();
    expect(document.querySelector("[data-strip-slot]")).toBeNull();
    set(() => {
      h.settled = true;
    });
    const slot = document.querySelector<HTMLElement>("[data-strip-slot]");
    expect(slot?.getAttribute("aria-current")).toBe("page");
    expect(slot?.textContent).toContain(provisionalSlotText("gamma"));
    expect(
      screen.getByRole("img", { name: worktreeLabel("feat") }),
    ).toBeVisible();
    expect(item("keep").getAttribute("aria-label")).toBe(keepLabel("gamma"));
    expect(item("keep").textContent).toBe("Keep");
    set(() => {
      h.current = A;
    });
    expect(document.querySelector("[data-strip-slot]")).toBeNull();
  });

  it("gives every cell and the slot the one width constant, and only the name shrinks", () => {
    h.tabs = [A, tabAt("C:\\work\\a-forty-character-repository-name-to-cut")];
    renderStrip();
    const cells = [
      ...document.querySelectorAll<HTMLElement>(
        "[data-strip-cell], [data-strip-slot]",
      ),
    ];
    expect(cells).toHaveLength(3);
    for (const cell of cells)
      for (const token of TAB_CELL_CLASS.split(" "))
        expect(cell.classList).toContain(token);
    for (const cell of document.querySelectorAll("[data-strip-cell]"))
      expect(cell.querySelectorAll(".flex-1.truncate")).toHaveLength(1);
  });

  it("positions a focusable control only while keyboard-focused, so its ring paints over the top bar", () => {
    h.tabs = [A, OPEN_TAB];
    h.current = OPEN_TAB;
    renderStrip();
    const pick = item(OPEN_TAB.identity);
    const cell = pick.closest("[data-strip-cell]");
    expect(cell?.classList).toContain("before:top-0");
    const close = cell?.querySelector<HTMLElement>(
      `button[aria-label="${closeTabLabel(OPEN_TAB.name)}"]`,
    );
    expect(close?.tabIndex).toBe(-1);
    // Unfocused, the bar paints over a hover tint; the close button can't take
    // keyboard focus and stays unpositioned.
    expect(pick.classList).not.toContain("relative");
    expect(pick.classList).toContain("focus-visible:relative");
    for (const token of RING_CLASSES) expect(pick.classList).toContain(token);
    expect(close?.classList).not.toContain("relative");
    expect(close?.classList).not.toContain("focus-visible:relative");
  });

  it("draws the slot's dashed edge in the muted-foreground token in dark themes only", () => {
    h.tabs = [A];
    renderStrip();
    const slot = document.querySelector<HTMLElement>("[data-strip-slot]");
    expect(slot?.classList).toContain("border-r");
    expect(slot?.classList).toContain("border-dashed");
    // The `dark:` variant matches under `.dark`, which the slate theme also sets.
    expect(slot?.classList).toContain("dark:border-muted-foreground");
    // Light keeps the default border token.
    expect(slot?.classList).not.toContain("border-muted-foreground");
    const keep = item("keep");
    expect(keep.classList).not.toContain("relative");
    expect(keep.classList).toContain("focus-visible:relative");
    for (const token of RING_CLASSES) expect(keep.classList).toContain(token);
  });
});

describe("picking, closing and keeping (AC-S5, S6, S7)", () => {
  it("picks a tab through the recents route, and closing never navigates", async () => {
    h.tabs = [A, B];
    renderStrip();
    fireEvent.click(item(B.identity));
    await waitFor(() => expect(h.open).toHaveBeenCalledTimes(1));
    expect(h.open.mock.calls[0]?.[0]).toBe(B.path);
    expect(h.open.mock.calls[0]?.[1]).toBe("recent");
    fireEvent.click(
      screen.getByRole("button", { name: closeTabLabel("alpha") }),
    );
    expect(closeRepoTab).toHaveBeenCalledWith(A.identity);
    expect(h.open).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().repoPath).toBe(OPEN);
  });

  it("closes on a middle click, whose press never starts autoscroll", () => {
    h.tabs = [A, B];
    renderStrip();
    const pick = item(A.identity);
    expect(fireEvent.mouseDown(pick, { button: 1 })).toBe(false);
    fireEvent(pick, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(closeRepoTab).toHaveBeenCalledWith(A.identity);
    expect(h.open).not.toHaveBeenCalled();
  });

  it("closes the focused tab on Delete, ignoring a repeat", () => {
    h.tabs = [A, B];
    renderStrip();
    fireEvent.keyDown(item(A.identity), { key: "Delete", repeat: true });
    expect(closeRepoTab).not.toHaveBeenCalled();
    fireEvent.keyDown(item(A.identity), { key: "Delete" });
    expect(closeRepoTab).toHaveBeenCalledWith(A.identity);
  });

  it("closes the focused tab on Backspace, ignoring a repeat", () => {
    h.tabs = [A, B];
    renderStrip();
    fireEvent.keyDown(item(A.identity), { key: "Backspace", repeat: true });
    expect(closeRepoTab).not.toHaveBeenCalled();
    fireEvent.keyDown(item(A.identity), { key: "Backspace" });
    expect(closeRepoTab).toHaveBeenCalledWith(A.identity);
    expect(closeRepoTab).toHaveBeenCalledTimes(1);
  });

  it("Backspace with a modifier, or on a row control, closes nothing", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B];
    renderStrip();
    act(() => item(A.identity).focus());
    for (const mod of ["Control", "Meta", "Alt"])
      await user.keyboard(`{${mod}>}{Backspace}{/${mod}}`);
    act(() => item("plus").focus());
    await user.keyboard("{Backspace}");
    expect(closeRepoTab).not.toHaveBeenCalled();
  });

  it("reads busy on the pressed tab only, the later of two presses", async () => {
    h.tabs = [A, B];
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    h.open.mockImplementationOnce(() => first.promise);
    h.open.mockImplementationOnce(() => second.promise);
    renderStrip();
    fireEvent.click(item(A.identity));
    await waitFor(() =>
      expect(item(A.identity).getAttribute("aria-busy")).toBe("true"),
    );
    fireEvent.click(item(B.identity));
    await waitFor(() =>
      expect(item(B.identity).getAttribute("aria-busy")).toBe("true"),
    );
    expect(item(A.identity).hasAttribute("aria-busy")).toBe(false);
    await act(async () => {
      first.resolve(false);
      second.resolve(false);
    });
  });

  it("gives a tab whose folder is gone the missing glyph and description", async () => {
    h.tabs = [A, B];
    h.open.mockResolvedValue(false);
    h.validate.mockRejectedValue({ kind: "notARepo", message: "gone" });
    renderStrip();
    fireEvent.click(item(A.identity));
    await waitFor(() =>
      expect(item(A.identity).getAttribute("aria-describedby")).not.toBeNull(),
    );
    const desc = document.getElementById(
      item(A.identity).getAttribute("aria-describedby") ?? "",
    );
    expect(desc?.textContent).toBe(MISSING_FOLDER);
    expect(
      item(A.identity).querySelector(`[title="${MISSING_FOLDER}"]`),
    ).not.toBeNull();
    expect(item(A.identity).querySelector(".text-warning")).not.toBeNull();
    expect(h.tabs).toContain(A);
  });

  it("Keep adds the open repository and hands focus to its new tab", async () => {
    h.tabs = [A];
    const gate = deferred<RepoTabEntry>();
    h.add.mockImplementation(() => gate.promise);
    renderStrip();
    const keep = item("keep");
    act(() => keep.focus());
    fireEvent.click(keep);
    expect(h.add).toHaveBeenCalledWith({ path: OPEN, name: "open" });
    expect(keep.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
      bump();
      gate.resolve(OPEN_TAB);
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(item(OPEN_TAB.identity)),
    );
    expect(document.querySelector("[data-strip-slot]")).toBeNull();
  });

  it("Keep that fails leaves the slot and focus on Keep, with a toast", async () => {
    h.tabs = [A];
    h.add.mockRejectedValue(new Error("store down"));
    renderStrip();
    const keep = item("keep");
    act(() => keep.focus());
    fireEvent.click(keep);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await waitFor(() => expect(keep.hasAttribute("aria-busy")).toBe(false));
    expect(document.activeElement).toBe(keep);
    expect(document.querySelector("[data-strip-slot]")).not.toBeNull();
  });

  it("Keep is pinned to the press: busy only on its own repository, and a switch moves no focus", async () => {
    const ELSEWHERE = "C:\\work\\elsewhere";
    h.tabs = [A];
    const gate = deferred<RepoTabEntry>();
    h.add.mockImplementationOnce(() => gate.promise);
    renderStrip();
    const keep = item("keep");
    act(() => keep.focus());
    fireEvent.click(keep);
    expect(keep.getAttribute("aria-busy")).toBe("true");
    act(() => useUiStore.setState({ repoPath: ELSEWHERE }));
    // The untabbed repository's own Keep is idle, and a press adds it.
    expect(item("keep").hasAttribute("aria-busy")).toBe(false);
    h.add.mockImplementationOnce(async () => tabAt(ELSEWHERE));
    fireEvent.click(item("keep"));
    expect(h.add).toHaveBeenCalledTimes(2);
    expect(h.add).toHaveBeenLastCalledWith({ path: ELSEWHERE, name: "open" });
    await act(async () => {
      h.tabs = [A, OPEN_TAB];
      bump();
      gate.resolve(OPEN_TAB);
    });
    expect(h.add).toHaveBeenNthCalledWith(1, { path: OPEN, name: "open" });
    await waitFor(() => expect(keep.hasAttribute("aria-busy")).toBe(false));
    expect(document.activeElement).toBe(keep);
  });

  it("Keep whose save fails after its tab showed hands focus back to Keep (S-5)", async () => {
    h.tabs = [A];
    let fail!: (e: unknown) => void;
    h.add.mockImplementation(
      () =>
        new Promise<RepoTabEntry>((_, reject) => {
          fail = reject;
        }),
    );
    renderStrip();
    act(() => item("keep").focus());
    fireEvent.click(item("keep"));
    // The store shows the tab before its save, then drops it when the save fails.
    set(() => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
    });
    expect(document.querySelector("[data-strip-slot]")).toBeNull();
    set(() => {
      h.tabs = [A];
      h.current = null;
    });
    await act(async () => fail(new Error("store down")));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await waitFor(() => expect(document.activeElement).toBe(item("keep")));
  });

  it("a Keep whose add passes its bound hands no focus back to Keep (S-15)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.tabs = [A];
    h.add.mockImplementation(() => deferred<RepoTabEntry>().promise);
    renderStrip();
    act(() => item("keep").focus());
    fireEvent.click(item("keep"));
    act(() => item(A.identity).focus());
    await act(() => vi.advanceTimersByTimeAsync(ADD_TAB_HOLD_BOUND_MS));
    expect(item("keep").hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a late Keep that then saves leaves no return pending for a later close (S-15)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.tabs = [A];
    const gate = deferred<RepoTabEntry>();
    h.add.mockImplementation(() => gate.promise);
    renderStrip();
    act(() => item("keep").focus());
    fireEvent.click(item("keep"));
    // The store shows the tab before its save.
    set(() => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
    });
    await act(() => vi.advanceTimersByTimeAsync(ADD_TAB_HOLD_BOUND_MS));
    await act(async () => gate.resolve(OPEN_TAB));
    act(() => item(OPEN_TAB.identity).focus());
    fireEvent.keyDown(item(OPEN_TAB.identity), { key: "Delete" });
    expect(document.querySelector("[data-strip-slot]")).not.toBeNull();
    // The close rule: the left neighbour, not Keep.
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a failed Keep whose repository has a tab by then leaves no return pending for a later close (S-15)", async () => {
    h.tabs = [A];
    let fail!: (e: unknown) => void;
    h.add.mockImplementation(
      () =>
        new Promise<RepoTabEntry>((_, reject) => {
          fail = reject;
        }),
    );
    renderStrip();
    act(() => item("keep").focus());
    fireEvent.click(item("keep"));
    // Another route gave the repository its tab before this add failed.
    set(() => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
    });
    await act(async () => fail(new Error("store down")));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    act(() => item(OPEN_TAB.identity).focus());
    fireEvent.keyDown(item(OPEN_TAB.identity), { key: "Delete" });
    expect(document.querySelector("[data-strip-slot]")).not.toBeNull();
    await act(() => new Promise((r) => setTimeout(r, 30)));
    // The close rule: the left neighbour, not Keep.
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a failed Keep's return does nothing once the repository changed under a held Enter (S-18)", async () => {
    const user = userEvent.setup();
    h.tabs = [A];
    h.add.mockRejectedValue(new Error("store down"));
    renderStrip();
    act(() => item("keep").focus());
    await user.keyboard("{Enter>}");
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    act(() => item(A.identity).focus());
    act(() => useUiStore.setState({ repoPath: "C:\\work\\yankee" }));
    await user.keyboard("{/Enter}");
    expect(h.add).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a failed Keep's return does nothing once focus left the row under a held Enter (S-18)", async () => {
    const user = userEvent.setup();
    h.tabs = [A];
    h.add.mockRejectedValue(new Error("store down"));
    renderStrip(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => item("keep").focus());
    await user.keyboard("{Enter>}");
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    act(() => elsewhere.focus());
    await user.keyboard("{/Enter}");
    expect(h.add).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a held Enter on Keep lands on the new tab only on its keyup (S-3)", async () => {
    const user = userEvent.setup();
    h.tabs = [A];
    h.add.mockImplementation(async () => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
      bump();
      return OPEN_TAB;
    });
    renderStrip();
    act(() => item("keep").focus());
    await user.keyboard("{Enter>3}");
    expect(h.add).toHaveBeenCalledTimes(1);
    expect(stripItem(document, OPEN_TAB.identity)).not.toBeNull();
    expect(document.activeElement).not.toBe(item(OPEN_TAB.identity));
    await user.keyboard("{/Enter}");
    await waitFor(() =>
      expect(document.activeElement).toBe(item(OPEN_TAB.identity)),
    );
    expect(h.open).not.toHaveBeenCalled();
  });

  it("a held Enter on Keep lands nowhere once focus moved out of the row before its keyup (S-18)", async () => {
    const user = userEvent.setup();
    h.tabs = [A];
    h.add.mockImplementation(async () => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
      bump();
      return OPEN_TAB;
    });
    renderStrip(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => item("keep").focus());
    await user.keyboard("{Enter>3}");
    expect(stripItem(document, OPEN_TAB.identity)).not.toBeNull();
    act(() => elsewhere.focus());
    await user.keyboard("{/Enter}");
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(document.activeElement).toBe(elsewhere);
  });

  it("Keep remembers every repository with an add in flight (S-16)", async () => {
    const Y = "C:\\work\\yankee";
    h.tabs = [A];
    const onX = deferred<RepoTabEntry>();
    const onY = deferred<RepoTabEntry>();
    const onYAgain = deferred<RepoTabEntry>();
    h.add
      .mockImplementationOnce(() => onX.promise)
      .mockImplementationOnce(() => onY.promise)
      .mockImplementationOnce(() => onYAgain.promise);
    renderStrip();
    const busy = () => item("keep").getAttribute("aria-busy") === "true";
    fireEvent.click(item("keep"));
    act(() => useUiStore.setState({ repoPath: Y }));
    fireEvent.click(item("keep"));
    expect(busy()).toBe(true);
    act(() => useUiStore.setState({ repoPath: OPEN }));
    // Back on X while its add still runs: busy, and a press is ignored.
    expect(busy()).toBe(true);
    fireEvent.click(item("keep"));
    expect(h.add).toHaveBeenCalledTimes(2);
    // Y's add settling leaves X's mark.
    await act(async () => onY.resolve(tabAt(Y)));
    expect(busy()).toBe(true);
    act(() => useUiStore.setState({ repoPath: Y }));
    expect(busy()).toBe(false);
    fireEvent.click(item("keep"));
    expect(h.add).toHaveBeenCalledTimes(3);
    // X's settling clears X's mark only.
    await act(async () => onX.resolve(OPEN_TAB));
    expect(busy()).toBe(true);
    act(() => useUiStore.setState({ repoPath: OPEN }));
    expect(busy()).toBe(false);
    await act(async () => onYAgain.resolve(tabAt(Y)));
  });
});

describe("the focus model (AC-S9)", () => {
  it("is one Tab stop: the current tab by default, close buttons never", () => {
    h.tabs = [A, B, C];
    h.current = B;
    renderStrip();
    expect(rovingStops()).toEqual([item(B.identity)]);
    for (const name of ["alpha", "bravo", "charlie"])
      expect(
        screen.getByRole("button", { name: closeTabLabel(name) }).tabIndex,
      ).toBe(-1);
  });

  it("falls back to the first item with no current tab", () => {
    h.tabs = [A, B];
    useUiStore.setState({ repoPath: null, repoName: null, view: "welcome" });
    renderStrip();
    expect(rovingStops()).toEqual([item(A.identity)]);
  });

  it("moves with the arrows, stops at the ends, and jumps with Home and End", async () => {
    const user = userEvent.setup();
    h.tabs = [A, C, B];
    renderStrip();
    act(() => item(A.identity).focus());
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(item(A.identity));
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(item(C.identity));
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(document.activeElement).toBe(item("keep"));
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(item("plus"));
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(item("plus"));
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(item(A.identity));
    expect(rovingStops()).toEqual([item(A.identity)]);
  });

  it("Alt+ArrowLeft on a focused tab leaves focus where it is", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B];
    renderStrip();
    act(() => item(B.identity).focus());
    await user.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    expect(document.activeElement).toBe(item(B.identity));
    await user.keyboard("{Control>}{Alt>}{ArrowLeft}{/Alt}{/Control}");
    expect(document.activeElement).toBe(item(B.identity));
  });

  it("keys the stop by identity across a reorder, and hands it back when the item goes", () => {
    h.tabs = [A, B, C];
    h.current = A;
    renderStrip(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => item(C.identity).focus());
    expect(rovingStops()).toEqual([item(C.identity)]);
    set(() => {
      h.tabs = [C, A, B];
    });
    expect(rovingStops()).toEqual([item(C.identity)]);
    // Focus outside the row: no landing moves the stop, the fallback does, to
    // the current tab, which is not the first item.
    act(() => elsewhere.focus());
    set(() => {
      h.tabs = [B, A];
    });
    expect(rovingStops()).toEqual([item(A.identity)]);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("hands the stop to the first item when the item goes with no current tab", () => {
    h.tabs = [B, C, A];
    renderStrip(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => item(C.identity).focus());
    act(() => elsewhere.focus());
    set(() => {
      h.tabs = [B, A];
    });
    expect(rovingStops()).toEqual([item(B.identity)]);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("hands focus to the current tab when a focused Keep goes (S-1)", () => {
    h.tabs = [A];
    renderStrip();
    act(() => item("keep").focus());
    set(() => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
    });
    expect(stripItem(document, "keep")).toBeNull();
    expect(document.activeElement).toBe(item(OPEN_TAB.identity));
  });

  it("hands focus to the first item when a focused Keep goes with no current tab (S-1)", () => {
    h.tabs = [B, A];
    renderStrip();
    act(() => item("keep").focus());
    act(() =>
      useUiStore.setState({ repoPath: null, repoName: null, view: "welcome" }),
    );
    expect(stripItem(document, "keep")).toBeNull();
    expect(document.activeElement).toBe(item(B.identity));
  });

  it("a focused Keep that goes under a held Enter lands nowhere once focus moved out of the row (S-18)", () => {
    h.tabs = [A];
    renderStrip(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => item("keep").focus());
    fireEvent.keyDown(item("keep"), { key: "Enter" });
    set(() => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
    });
    expect(stripItem(document, "keep")).toBeNull();
    act(() => elsewhere.focus());
    fireEvent.keyUp(elsewhere, { key: "Enter" });
    expect(document.activeElement).toBe(elsewhere);
  });

  it("names each close button as its tab shows the name, suffix included (S-11)", () => {
    h.tabs = [tabAt("C:\\one\\api"), tabAt("C:\\two\\api")];
    renderStrip();
    expect(
      screen.getByRole("button", { name: closeTabLabel("api one") }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: closeTabLabel("api two") }),
    ).toBeVisible();
    // Parents that share a name: the nearest ancestor that differs.
    set(() => {
      h.tabs = [tabAt("/client-a/src/api"), tabAt("/client-b/src/api")];
    });
    expect(
      screen.getByRole("button", { name: closeTabLabel("api client-a") }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: closeTabLabel("api client-b") }),
    ).toBeVisible();
  });
});

describe("the + popover (AC-S11) and portaled keys", () => {
  it("holds the new-tab repository list with the header's current path", async () => {
    const user = userEvent.setup();
    h.tabs = [A];
    h.label = {
      label: "gamma",
      worktreeName: "feat",
      pickerCurrentPath: "C:\\repos\\gamma",
    };
    renderStrip();
    await user.click(item("plus"));
    const filter = await screen.findByRole("textbox", {
      name: "Filter repositories",
    });
    expect(h.listProps.at(-1)).toEqual({
      pick: "new-tab",
      currentPath: "C:\\repos\\gamma",
    });
    expect(filter.closest(".w-80")?.className).toContain(
      "w-80 rounded-none bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10",
    );
    act(() => useUiStore.setState({ repoPath: "C:\\work\\elsewhere" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Filter repositories" }),
      ).toBeNull(),
    );
  });

  it("an add from an earlier opening never closes a later one (S-7)", async () => {
    const user = userEvent.setup();
    h.tabs = [A];
    renderStrip();
    const textbox = () =>
      screen.queryByRole("textbox", { name: "Filter repositories" });
    await user.click(item("plus"));
    await screen.findByRole("textbox", { name: "Filter repositories" });
    const earlier = h.opened.at(-1);
    expect(earlier).toBeDefined();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(textbox()).toBeNull());
    await user.click(item("plus"));
    const filter = await screen.findByRole("textbox", {
      name: "Filter repositories",
    });
    await user.type(filter, "gam");
    await act(async () => {
      earlier?.();
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(item("plus").getAttribute("aria-expanded")).toBe("true");
    expect(textbox()).toHaveValue("gam");
  });

  it("Delete typed in the + popover's filter closes no tab", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B];
    renderStrip();
    await user.click(item("plus"));
    const filter = await screen.findByRole("textbox", {
      name: "Filter repositories",
    });
    act(() => filter.focus());
    await user.keyboard("{Delete}{ArrowLeft}{Home}");
    expect(closeRepoTab).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(filter);
  });

  it("Backspace typed in the + popover's filter closes no tab", async () => {
    const user = userEvent.setup();
    h.tabs = [A, B];
    renderStrip();
    await user.click(item("plus"));
    const filter = await screen.findByRole("textbox", {
      name: "Filter repositories",
    });
    act(() => filter.focus());
    await user.keyboard("ab{Backspace}{Backspace}");
    expect(closeRepoTab).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(filter);
  });
});

describe("the palette's tab commands (D15)", () => {
  /** Runs `id` as the palette does once it has closed: true when it ran. */
  function run(id: Parameters<typeof dispatchShortcut>[0]): boolean {
    let ran = false;
    act(() => {
      ran = dispatchShortcut(id);
    });
    return ran;
  }
  /** The open repository is `tab`'s, and the strip marks it current. */
  function openOn(tab: RepoTabEntry): void {
    h.current = tab;
    useUiStore.setState({ repoPath: tab.path, repoName: tab.name });
  }

  it("Open repository in new tab… opens the + picker, which takes focus", async () => {
    h.tabs = [A, B];
    openOn(A);
    renderStrip();
    act(() => item(A.identity).focus());
    expect(run("open-repo-in-new-tab")).toBe(true);
    const filter = await screen.findByRole("textbox", {
      name: "Filter repositories",
    });
    expect(item("plus").getAttribute("aria-expanded")).toBe("true");
    expect(h.listProps.at(-1)?.pick).toBe("new-tab");
    const popup = filter.closest(".w-80");
    await waitFor(() =>
      expect(popup?.contains(document.activeElement)).toBe(true),
    );
  });

  it("Open repository in new tab… is unavailable with no tab row", () => {
    renderStrip();
    expect(strip()).toBeNull();
    expect(run("open-repo-in-new-tab")).toBe(false);
  });

  it("all four go unavailable once the last tab is removed", () => {
    const ids = [
      "open-repo-in-new-tab",
      "close-other-repo-tabs",
      "move-repo-tab-left",
      "move-repo-tab-right",
    ] as const;
    h.tabs = [A];
    openOn(A);
    renderStrip();
    expect(strip()).not.toBeNull();
    // Three start disabled, so only the registration shows the row's lifetime.
    for (const id of ids) expect(hasLiveHandler(id), id).toBe(true);
    set(() => {
      h.tabs = [];
      h.current = null;
    });
    expect(strip()).toBeNull();
    for (const id of ids) {
      expect(hasLiveHandler(id), id).toBe(false);
      expect(run(id), id).toBe(false);
    }
  });

  it("Close other repository tabs keeps only the current tab", () => {
    h.tabs = [A, B, C];
    openOn(B);
    renderStrip();
    expect(run("close-other-repo-tabs")).toBe(true);
    expect(closeOtherRepoTabs).toHaveBeenCalledTimes(1);
    expect(closeOtherRepoTabs).toHaveBeenCalledWith(B.identity);
    expect(itemKeys()).toEqual([B.identity, "plus"]);
  });

  it("Move repository tab left and right move the current tab and keep focus on it", async () => {
    h.tabs = [A, B, C];
    openOn(B);
    renderStrip();
    act(() => item(B.identity).focus());
    expect(run("move-repo-tab-left")).toBe(true);
    expect(moveRepoTab).toHaveBeenLastCalledWith(B.identity, 0);
    expect(itemKeys()).toEqual([B.identity, A.identity, C.identity, "plus"]);
    await waitFor(() => expect(document.activeElement).toBe(item(B.identity)));
    expect(run("move-repo-tab-right")).toBe(true);
    expect(moveRepoTab).toHaveBeenLastCalledWith(B.identity, 1);
    expect(run("move-repo-tab-right")).toBe(true);
    expect(moveRepoTab).toHaveBeenLastCalledWith(B.identity, 2);
    expect(itemKeys()).toEqual([A.identity, C.identity, B.identity, "plus"]);
    await waitFor(() => expect(document.activeElement).toBe(item(B.identity)));
  });

  it("Move repository tab left is unavailable on the first tab", () => {
    h.tabs = [A, B];
    openOn(A);
    renderStrip();
    const ran = run("move-repo-tab-left");
    expect(moveRepoTab).not.toHaveBeenCalled();
    expect(ran).toBe(false);
  });

  it("Move repository tab right is unavailable on the last tab", () => {
    h.tabs = [A, B];
    openOn(B);
    renderStrip();
    const ran = run("move-repo-tab-right");
    expect(moveRepoTab).not.toHaveBeenCalled();
    expect(ran).toBe(false);
  });

  it("a move with focus lost lands on the moved tab, and one with focus elsewhere moves none", async () => {
    h.tabs = [A, B, C];
    openOn(B);
    renderStrip(<button type="button">Elsewhere</button>);
    expect(document.activeElement).toBe(document.body);
    expect(run("move-repo-tab-left")).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(item(B.identity)));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    expect(run("move-repo-tab-right")).toBe(true);
    expect(moveRepoTab).toHaveBeenLastCalledWith(B.identity, 1);
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    });
    expect(document.activeElement).toBe(elsewhere);
  });

  it("each tab write re-reads the list at its run and re-applies its rule", () => {
    h.tabs = [A, B];
    openOn(B);
    renderStrip();
    // The list changes with no render in between: the rows drawn say B is last
    // of two, the list now says B is first and alone.
    h.tabs = [B, A];
    expect(run("move-repo-tab-left")).toBe(true);
    expect(moveRepoTab).not.toHaveBeenCalled();
    h.tabs = [B];
    expect(run("close-other-repo-tabs")).toBe(true);
    expect(closeOtherRepoTabs).not.toHaveBeenCalled();
  });

  it("Close other repository tabs and both moves are unavailable on a lone tab", () => {
    h.tabs = [A];
    openOn(A);
    renderStrip();
    expect(run("close-other-repo-tabs")).toBe(false);
    expect(run("move-repo-tab-left")).toBe(false);
    expect(run("move-repo-tab-right")).toBe(false);
    expect(closeOtherRepoTabs).not.toHaveBeenCalled();
    expect(moveRepoTab).not.toHaveBeenCalled();
  });

  it("the three tab writes are unavailable while the open repository has no tab", () => {
    h.tabs = [A, B, C];
    renderStrip();
    expect(run("close-other-repo-tabs")).toBe(false);
    expect(run("move-repo-tab-left")).toBe(false);
    expect(run("move-repo-tab-right")).toBe(false);
    expect(run("open-repo-in-new-tab")).toBe(true);
    expect(closeOtherRepoTabs).not.toHaveBeenCalled();
    expect(moveRepoTab).not.toHaveBeenCalled();
  });
});

describe("focus landings (AC-S10, AC-S15)", () => {
  it("a focused tab's close lands on the right, else the left", () => {
    h.tabs = [A, B, C];
    renderStrip();
    act(() => item(B.identity).focus());
    fireEvent.keyDown(item(B.identity), { key: "Delete" });
    expect(document.activeElement).toBe(item(C.identity));
    fireEvent.keyDown(item(C.identity), { key: "Delete" });
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("the current tab closing becomes the slot, by the same rule", () => {
    h.tabs = [A, OPEN_TAB];
    h.current = OPEN_TAB;
    renderStrip();
    act(() => item(OPEN_TAB.identity).focus());
    fireEvent.keyDown(item(OPEN_TAB.identity), { key: "Delete" });
    expect(document.querySelector("[data-strip-slot]")).not.toBeNull();
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a close with focus elsewhere moves nothing", () => {
    h.tabs = [A, B];
    renderStrip(<button type="button">Elsewhere</button>);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    fireEvent(
      item(A.identity),
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );
    expect(closeRepoTab).toHaveBeenCalledWith(A.identity);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a pick that lands moves no focus", async () => {
    h.tabs = [A, B];
    h.open.mockImplementation(async (path) => {
      useUiStore.setState({ repoPath: path });
      return true;
    });
    renderStrip();
    act(() => item(B.identity).focus());
    fireEvent.click(item(B.identity));
    await waitFor(() => expect(h.open).toHaveBeenCalled());
    await act(async () => undefined);
    expect(document.activeElement).toBe(item(B.identity));
  });

  it("the last tab closing lands on the repository picker", () => {
    const picker = vi.fn();
    h.tabs = [A];
    renderStrip(
      <button type="button" data-repo-picker-trigger onClick={picker}>
        Repo
      </button>,
    );
    act(() => item(A.identity).focus());
    fireEvent.keyDown(item(A.identity), { key: "Delete" });
    expect(strip()).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Repo" }),
    );
  });

  it("the last tab closing on another screen lands on its first control", () => {
    h.tabs = [A];
    useUiStore.setState({ view: "settings" });
    renderStrip(
      <main>
        <button type="button" tabIndex={-1}>
          Skipped
        </button>
        <button type="button">Back</button>
      </main>,
    );
    act(() =>
      screen.getByRole("button", { name: closeTabLabel("alpha") }).focus(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: closeTabLabel("alpha") }),
    );
    expect(strip()).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Back" }),
    );
  });

  it("the last tab closing skips a first control that refuses focus (S-10)", () => {
    h.tabs = [A];
    useUiStore.setState({ view: "settings" });
    renderStrip(
      <main>
        <button type="button">Ghost</button>
        <button type="button">Back</button>
      </main>,
    );
    // Stands in for a control the engine won't focus (visibility: hidden).
    screen.getByRole("button", { name: "Ghost" }).focus = () => undefined;
    const close = screen.getByRole("button", { name: closeTabLabel("alpha") });
    act(() => close.focus());
    fireEvent.click(close);
    expect(strip()).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Back" }),
    );
  });

  it("a held Enter that closes the last tab lands only on its keyup", async () => {
    const user = userEvent.setup();
    const picker = vi.fn();
    h.tabs = [A];
    renderStrip(
      <button type="button" data-repo-picker-trigger onClick={picker}>
        Repo
      </button>,
    );
    act(() =>
      screen.getByRole("button", { name: closeTabLabel("alpha") }).focus(),
    );
    await user.keyboard("{Enter>3/}");
    expect(closeRepoTab).toHaveBeenCalledTimes(1);
    expect(strip()).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Repo" }),
    );
    expect(picker).not.toHaveBeenCalled();
  });
});

describe("one pending landing under a held key", () => {
  const Y = "C:\\work\\yankee";
  const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));
  const keyUp = () => fireEvent.keyUp(document.body, { key: "Enter" });
  // Enter held on Keep with no activation, then a press whose add rejects once
  // `fail` is called.
  const failingKeepUnderEnter = () => {
    let fail!: (e: unknown) => void;
    h.add.mockImplementation(
      () =>
        new Promise<RepoTabEntry>((_, reject) => {
          fail = reject;
        }),
    );
    renderStrip();
    fireEvent.keyDown(item("keep"), { key: "Enter" });
    fireEvent.click(item("keep"));
    return async () => {
      await act(async () => fail(new Error("store down")));
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
    };
  };

  it("a Keep landing pending at a switch, then a focus move: the keyup leaves focus there (L1)", async () => {
    const user = userEvent.setup();
    h.tabs = [A];
    h.add.mockImplementation(async () => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
      bump();
      return OPEN_TAB;
    });
    renderStrip();
    act(() => item("keep").focus());
    await user.keyboard("{Enter>}");
    expect(stripItem(document, OPEN_TAB.identity)).not.toBeNull();
    act(() => {
      h.current = null;
      useUiStore.setState({ repoPath: Y });
      bump();
    });
    act(() => item("keep").focus());
    await user.keyboard("{/Enter}");
    await settle();
    expect(document.activeElement).toBe(item("keep"));
  });

  it("a failed Keep's return, its tab come and gone, then a focus move: the keyup leaves focus there (L2)", async () => {
    h.tabs = [A];
    const reject = failingKeepUnderEnter();
    await reject();
    set(() => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
    });
    set(() => {
      h.tabs = [A];
      h.current = null;
    });
    act(() => item(A.identity).focus());
    keyUp();
    await settle();
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a newer landing replaces the pending one: the close rule, not Keep (L3)", async () => {
    h.tabs = [A];
    const reject = failingKeepUnderEnter();
    await reject();
    set(() => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
    });
    set(() => {
      h.tabs = [A];
      h.current = null;
    });
    expect(document.activeElement).toBe(document.body);
    keyUp();
    await settle();
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a focus move drops the pending landing (L6)", async () => {
    h.tabs = [A, B];
    const reject = failingKeepUnderEnter();
    act(() => item(A.identity).focus());
    await reject();
    act(() => item(B.identity).focus());
    keyUp();
    await settle();
    expect(document.activeElement).toBe(item(B.identity));
  });

  it("a repository change drops the pending landing (L7)", async () => {
    h.tabs = [A, B];
    const reject = failingKeepUnderEnter();
    act(() => item(A.identity).focus());
    await reject();
    act(() => useUiStore.setState({ repoPath: Y }));
    keyUp();
    await settle();
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("a failed Keep whose tab rolls back in the same commit returns to Keep (L8)", async () => {
    h.tabs = [A];
    let fail!: (e: unknown) => void;
    h.add.mockImplementation(
      () =>
        new Promise<RepoTabEntry>((_, reject) => {
          fail = reject;
        }),
    );
    renderStrip();
    act(() => item("keep").focus());
    fireEvent.keyDown(item("keep"), { key: "Enter" });
    fireEvent.click(item("keep"));
    set(() => {
      h.tabs = [A, OPEN_TAB];
      h.current = OPEN_TAB;
    });
    await act(async () => {
      fail(new Error("store down"));
      await new Promise((r) => setTimeout(r, 0));
      h.tabs = [A];
      h.current = null;
      bump();
    });
    keyUp();
    await settle();
    expect(document.activeElement).toBe(item("keep"));
  });

  it("a Keep landing whose tab shows only after a switch moves no focus (L9)", async () => {
    h.tabs = [A];
    const gate = deferred<RepoTabEntry>();
    h.add.mockImplementation(() => gate.promise);
    renderStrip();
    act(() => item("keep").focus());
    fireEvent.click(item("keep"));
    await act(async () => gate.resolve(OPEN_TAB));
    act(() => useUiStore.setState({ repoPath: Y }));
    set(() => {
      h.tabs = [A, OPEN_TAB];
    });
    await settle();
    expect(document.activeElement).toBe(item("keep"));
  });

  it("a Keep that settles after a switch leaves the open repository's landing alone (L10)", async () => {
    const Y_TAB = tabAt(Y);
    h.tabs = [A];
    const onX = deferred<RepoTabEntry>();
    h.add
      .mockImplementationOnce(() => onX.promise)
      .mockImplementationOnce(async () => Y_TAB);
    renderStrip();
    act(() => item("keep").focus());
    fireEvent.click(item("keep"));
    act(() => useUiStore.setState({ repoPath: Y }));
    await act(async () => {
      fireEvent.click(item("keep"));
    });
    await act(async () => onX.resolve(OPEN_TAB));
    expect(document.activeElement).toBe(item("keep"));
    set(() => {
      h.tabs = [A, Y_TAB];
    });
    await settle();
    expect(document.activeElement).toBe(item(Y_TAB.identity));
  });

  it("the row menu's opening drops the pending landing (L11)", async () => {
    h.tabs = [A, B];
    const reject = failingKeepUnderEnter();
    act(() => item(A.identity).focus());
    await reject();
    act(() => {
      fireEvent.contextMenu(item(B.identity));
      keyUp();
    });
    expect(document.activeElement).toBe(item(A.identity));
  });

  it("the + popover's opening drops the pending landing (L12)", async () => {
    h.tabs = [A, B];
    const reject = failingKeepUnderEnter();
    act(() => item(A.identity).focus());
    await reject();
    act(() => {
      fireEvent.click(item("plus"));
      keyUp();
    });
    expect(document.activeElement).toBe(item(A.identity));
  });
});
