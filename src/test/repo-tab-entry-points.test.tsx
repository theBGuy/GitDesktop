import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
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
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RepoTabMenuItem } from "@/features/repo-tabs/RepoTabMenuItem";
import {
  ADD_TO_TABS,
  ADD_TO_TABS_CHECKING,
  CLOSE_TAB,
  OPEN_IN_NEW_TAB,
  OPEN_IN_NEW_TAB_HELD,
  stillAddingNotice,
} from "@/features/repo-tabs/strings";
import { clearTabOpenState } from "@/features/repo-tabs/tab-open-state";
import { RepoList } from "@/features/repository/RepoList";
import { useReopenHint } from "@/lib/last-checkout/hint";
import { closeRepoTab, type RepoTabEntry } from "@/lib/repo-tabs/store";
import {
  type AppSettings,
  loadSettings,
  type RecentRepo,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The entry points that add a tab: the repository row menu's "Open in new tab",
// RepoList's new-tab pick mode, and the repository menu's tab row, over the real
// tab routes with the recents route and the tab store mocked at their seams.
const h = vi.hoisted(() => ({
  tabs: [] as RepoTabEntry[],
  current: null as RepoTabEntry | null,
  settled: true,
  version: 0,
  listeners: new Set<() => void>(),
  open: vi.fn<
    (
      path: string,
      source?: "recent" | "picker",
      stillCurrent?: () => boolean,
      opts?: { preferMain?: boolean; tab?: "pick" },
    ) => Promise<boolean>
  >(),
  add: vi.fn<(repo: { path: string; name: string }) => Promise<RepoTabEntry>>(),
}));

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: vi.fn(),
}));
vi.mock("@/lib/last-checkout/hint", () => ({ useReopenHint: vi.fn() }));
vi.mock("@/lib/last-checkout/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/last-checkout/store")>()),
  getLastCheckoutSnapshot: () => [],
}));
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
  addRepoTab: (repo: { path: string; name: string }) => h.add(repo),
  closeRepoTab: vi.fn(async () => null),
}));
// Reactive like the real hooks: a test changes the state through `set`.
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
const set = (change: () => void) =>
  act(() => {
    change();
    h.version++;
    for (const l of h.listeners) l();
  });
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/useOpenRepoByPath")
  >()),
  useOpenRepoByPath: () => h.open,
}));

const ALPHA = "C:\\repos\\alpha";
const BRAVO = "C:\\repos\\bravo";
const OPEN_REPO = "C:\\repos\\open";

function record(path: string): RecentRepo {
  const name = path.split("\\").pop() ?? path;
  return {
    path,
    name,
    lastOpenedAt: "2026-11-01T00:00:00Z",
    owner: "octo",
    host: "github.com",
    provider: "github",
    repoName: name,
    visibility: "private",
    isFork: false,
  };
}
const RECENTS = [record(ALPHA), record(BRAVO)];
const tabOf = (path: string): RecentRepo & RepoTabEntry => ({
  ...record(path),
  identity: `id-${path}`,
});

Element.prototype.scrollIntoView ??= () => undefined;

beforeEach(() => {
  clearTabOpenState();
  h.tabs = [];
  h.current = null;
  h.settled = true;
  h.open.mockReset().mockResolvedValue(true);
  h.add.mockReset().mockImplementation(async (repo) => {
    const added = tabOf(repo.path);
    h.tabs = [...h.tabs, added];
    return added;
  });
  vi.mocked(closeRepoTab).mockReset();
  vi.mocked(toast).mockClear();
  vi.mocked(useReopenHint).mockReset().mockReturnValue(null);
  useUiStore.setState({ repoPath: OPEN_REPO, repoName: "open", view: "repo" });
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function client() {
  const stored: AppSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    recentRepos: RECENTS,
  };
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
  );
  const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  c.setQueryData(settingsKeys.settings, stored);
  c.setQueryData(
    ["repo-owners", RECENTS.map((r) => r.path).sort()],
    RECENTS.map((r) => ({
      path: r.path,
      owner: r.owner ?? null,
      host: r.host ?? null,
      provider: r.provider ?? null,
      repoName: r.repoName ?? null,
    })),
  );
  return c;
}

function List({ pick }: { pick?: "open" | "new-tab" }) {
  return <RepoList pick={pick} onAliasRepo={vi.fn()} onRemoveRepo={vi.fn()} />;
}

function renderWith(ui: ReactNode) {
  return render(
    <QueryClientProvider client={client()}>{ui}</QueryClientProvider>,
  );
}

function optionOf(path: string, root: ParentNode = document): HTMLElement {
  const row = root.querySelector<HTMLElement>(
    `[data-repo-path="${CSS.escape(path)}"]`,
  );
  if (!row) throw new Error(`no row for ${path}`);
  return within(row).getByRole("option");
}

async function rightClick(
  user: ReturnType<typeof userEvent.setup>,
  el: Element,
) {
  await user.pointer({ keys: "[MouseRight]", target: el });
  return screen.findByRole("menu");
}

describe("Open in new tab on the repository row menu", () => {
  it("leads the opening group, after the main-workspace escape when that shows", async () => {
    vi.mocked(useReopenHint).mockImplementation((rowPath) =>
      rowPath === ALPHA ? { path: "C:\\wt\\a", name: "wt-a" } : null,
    );
    const user = userEvent.setup();
    renderWith(<List />);
    let menu = await rightClick(user, optionOf(BRAVO));
    let items = within(menu).getAllByRole("menuitem");
    expect(items[0].textContent).toBe(OPEN_IN_NEW_TAB);
    expect(items[0].nextElementSibling).toHaveAttribute("role", "separator");
    expect(items[0]).toHaveClass(MENU_HELD_ROW_CLASS);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    menu = await rightClick(user, optionOf(ALPHA));
    items = within(menu).getAllByRole("menuitem");
    expect(items[0].textContent).toBe("Open in main workspace");
    expect(items[1].textContent).toBe(OPEN_IN_NEW_TAB);
    expect(items[1].nextElementSibling).toHaveAttribute("role", "separator");
  });

  it("keeps the un-kept open repository, adds the row's tab, then opens it through the tab route", async () => {
    const user = userEvent.setup();
    renderWith(<List />);
    const menu = await rightClick(user, optionOf(BRAVO));
    await user.click(
      within(menu).getByRole("menuitem", { name: OPEN_IN_NEW_TAB }),
    );
    await waitFor(() => expect(h.open).toHaveBeenCalledTimes(1));
    expect(h.add.mock.calls.map(([repo]) => repo)).toEqual([
      { path: OPEN_REPO, name: "open" },
      { path: BRAVO, name: "bravo" },
    ]);
    expect(h.open).toHaveBeenCalledWith(BRAVO, "recent", expect.any(Function), {
      preferMain: false,
      tab: "pick",
    });
  });

  it("holds with its reason while an open is in flight", async () => {
    let release: (ok: boolean) => void = () => undefined;
    h.open.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const user = userEvent.setup();
    renderWith(<List />);
    await user.click(optionOf(ALPHA));
    await waitFor(() => expect(optionOf(BRAVO)).toBeDisabled());
    // A disabled option takes no pointer events; its row still opens the menu.
    fireEvent.contextMenu(optionOf(BRAVO).parentElement as HTMLElement);
    const menu = await screen.findByRole("menu");
    const held = within(menu).getAllByRole("menuitem")[0];
    expect(held.textContent).toBe(OPEN_IN_NEW_TAB_HELD);
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveClass(MENU_HELD_ROW_CLASS);
    expect(h.add).not.toHaveBeenCalled();
    await act(async () => release(false));
  });

  it("drops an Enter or Space still held from opening the menu", async () => {
    const user = userEvent.setup();
    renderWith(<List />);
    const menu = await rightClick(user, optionOf(BRAVO));
    const item = within(menu).getByRole("menuitem", { name: OPEN_IN_NEW_TAB });
    fireEvent.keyDown(item, { key: "Enter", repeat: true });
    fireEvent.keyDown(item, { key: " ", repeat: true });
    expect(h.add).not.toHaveBeenCalled();
    // A fresh press still picks it.
    fireEvent.keyDown(item, { key: "Enter" });
    await waitFor(() =>
      expect(h.add.mock.calls.map(([repo]) => repo)).toEqual([
        { path: OPEN_REPO, name: "open" },
        { path: BRAVO, name: "bravo" },
      ]),
    );
  });
});

describe("RepoList pick modes", () => {
  it("opens without adding a tab by default", async () => {
    const user = userEvent.setup();
    renderWith(<List />);
    await user.click(optionOf(ALPHA));
    await waitFor(() => expect(h.open).toHaveBeenCalledTimes(1));
    expect(h.open).toHaveBeenCalledWith(ALPHA, "recent", undefined, {
      preferMain: false,
    });
    expect(h.add).not.toHaveBeenCalled();
  });

  it("adds and opens on a click, Shift+click and Enter in new-tab mode", async () => {
    const user = userEvent.setup();
    renderWith(<List pick="new-tab" />);
    await user.click(optionOf(ALPHA));
    await waitFor(() => expect(h.open).toHaveBeenCalledTimes(1));
    expect(h.add).toHaveBeenLastCalledWith({ path: ALPHA, name: "alpha" });
    expect(h.open).toHaveBeenLastCalledWith(
      ALPHA,
      "recent",
      expect.any(Function),
      { preferMain: false, tab: "pick" },
    );
    await waitFor(() => expect(optionOf(BRAVO)).toBeEnabled());
    await user.keyboard("{Shift>}");
    await user.click(optionOf(BRAVO));
    await user.keyboard("{/Shift}");
    await waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
    expect(h.open).toHaveBeenLastCalledWith(
      BRAVO,
      "recent",
      expect.any(Function),
      { preferMain: true, tab: "pick" },
    );
    await waitFor(() => expect(optionOf(ALPHA)).toBeEnabled());
    screen.getByRole("combobox", { name: "Filter repositories" }).focus();
    await user.keyboard("{ArrowDown}{Enter}");
    // The first pick also kept the open repository; later picks find its tab.
    await waitFor(() => expect(h.add).toHaveBeenCalledTimes(4));
  });

  it("releases the rows after the add's bound with the notice, and a late save opens nothing", async () => {
    let save: (t: RepoTabEntry) => void = () => undefined;
    h.add.mockImplementation(
      () =>
        new Promise<RepoTabEntry>((resolve) => {
          save = resolve;
        }),
    );
    renderWith(<List pick="new-tab" />);
    const alpha = await waitFor(() => optionOf(ALPHA));
    vi.useFakeTimers();
    fireEvent.click(alpha);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(optionOf(BRAVO)).toBeDisabled();
    // The keep of the open repository runs its own bound first.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(toast).toHaveBeenCalledWith(stillAddingNotice("open"));
    expect(optionOf(BRAVO)).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(optionOf(BRAVO)).toBeEnabled();
    expect(toast).toHaveBeenCalledWith(stillAddingNotice("alpha"));
    await act(async () => save(tabOf(ALPHA)));
    expect(h.open).not.toHaveBeenCalled();
  });

  it("scopes its DOM ids to the instance, so two lists can be mounted together", async () => {
    const user = userEvent.setup();
    renderWith(
      <>
        <div data-testid="first">
          <List />
        </div>
        <div data-testid="second">
          <List pick="new-tab" />
        </div>
      </>,
    );
    await waitFor(() => optionOf(ALPHA, screen.getByTestId("second")));
    const ids = [...document.querySelectorAll("[id]")].map((el) => el.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const testId of ["first", "second"]) {
      const host = screen.getByTestId(testId);
      const input = within(host).getByRole("combobox");
      input.focus();
      await user.keyboard("{ArrowDown}");
      const active = input.getAttribute("aria-activedescendant");
      const listbox = within(host).getByRole("listbox");
      expect(input.getAttribute("aria-controls")).toBe(listbox.id);
      expect(active).not.toBeNull();
      expect(listbox.querySelector(`#${CSS.escape(active ?? "")}`)).toBe(
        optionOf(ALPHA, host),
      );
    }
  });
});

describe("the repository menu's tab row", () => {
  function Menu() {
    return (
      <DropdownMenu open>
        <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <RepoTabMenuItem />
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  it("holds with its reason until the open repository's tab is decided, then offers the add", async () => {
    h.settled = false;
    renderWith(<Menu />);
    const held = await screen.findByRole("menuitem");
    expect(held.textContent).toBe(ADD_TO_TABS_CHECKING);
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveClass(MENU_HELD_ROW_CLASS);
    fireEvent.click(held);
    expect(h.add).not.toHaveBeenCalled();

    // Flips while the menu stays open.
    set(() => {
      h.settled = true;
    });
    const add = screen.getByRole("menuitem");
    expect(add.textContent).toBe(ADD_TO_TABS);
    expect(add).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(add);
    await waitFor(() =>
      expect(h.add).toHaveBeenCalledWith({ path: OPEN_REPO, name: "open" }),
    );
    expect(h.open).not.toHaveBeenCalled();
  });

  it("closes the open repository's tab, with no navigation", async () => {
    h.current = tabOf(OPEN_REPO);
    h.tabs = [h.current];
    renderWith(<Menu />);
    const close = await screen.findByRole("menuitem");
    expect(close.textContent).toBe(CLOSE_TAB);
    fireEvent.click(close);
    expect(closeRepoTab).toHaveBeenCalledWith(`id-${OPEN_REPO}`);
    expect(useUiStore.getState().repoPath).toBe(OPEN_REPO);
    expect(h.open).not.toHaveBeenCalled();
  });

  it("drops an Enter or Space still held from opening the menu", async () => {
    renderWith(<Menu />);
    const add = await screen.findByRole("menuitem", { name: ADD_TO_TABS });
    fireEvent.keyDown(add, { key: "Enter", repeat: true });
    fireEvent.keyDown(add, { key: " ", repeat: true });
    expect(h.add).not.toHaveBeenCalled();
    // A fresh press still picks it.
    fireEvent.keyDown(add, { key: "Enter" });
    await waitFor(() =>
      expect(h.add).toHaveBeenCalledExactlyOnceWith({
        path: OPEN_REPO,
        name: "open",
      }),
    );
  });
});
