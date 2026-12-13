import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryView } from "@/features/repository/RepositoryView";
import {
  bindingToAriaKeyshortcuts,
  formatBinding,
} from "@/lib/hotkeys/binding";
import { settingsKeys } from "@/lib/settings/queries";
import type { SidebarTabs } from "@/lib/sidebar-tabs";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { type RepoTab, useUiStore } from "@/lib/stores/ui";

/** A module whose every export is an inert component or hook; `host` holds
 *  the settings the view reads. */
const { stub, host, save } = vi.hoisted(() => ({
  host: {
    collapsed: false,
    tabs: undefined as SidebarTabs | undefined,
    ai: true,
    hotkeys: {} as Record<string, string | null>,
  },
  save: { calls: [] as unknown[] },
  stub: () =>
    new Proxy(
      {},
      {
        get: (_, key) =>
          key === "then" || typeof key === "symbol" ? undefined : () => null,
        has: () => true,
      },
    ),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setTitle: async () => undefined }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({
    data: {
      sidebarCollapsed: host.collapsed,
      hotkeys: host.hotkeys,
      ...(host.tabs === undefined ? {} : { sidebarTabs: host.tabs }),
    },
  }),
  useAiEnabled: () => host.ai,
  useRepoAlias: () => null,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  saveSettingsPatch: async (patch: unknown) => {
    save.calls.push(patch);
    return patch;
  },
}));
vi.mock("@/features/actions/ActionsPanel", stub);
vi.mock("@/features/actions/RunDetailView", stub);
vi.mock("@/features/actions/run-slots", stub);
vi.mock("@/features/actions/useRunNotifications", stub);
vi.mock("@/features/code-todos/CodeTodoDetailView", stub);
vi.mock("@/features/code-todos/CodeTodosPanel", stub);
vi.mock("@/features/commit/CommitBox", stub);
vi.mock("@/features/commit/CommitDialog", stub);
vi.mock("@/features/compare/BranchDiffView", stub);
vi.mock("@/features/compare/ComparePanel", stub);
vi.mock("@/features/discussions/DiscussionsPanel", stub);
vi.mock("@/features/discussions/DiscussionView", stub);
vi.mock("@/features/history/BlameDialog", stub);
vi.mock("@/features/history/BlameFilePickerDialog", stub);
vi.mock("@/features/history/CommitDetailView", stub);
vi.mock("@/features/history/HistoryPanel", stub);
vi.mock("@/features/issues/IssuesPanel", stub);
vi.mock("@/features/issues/JiraIssueView", stub);
vi.mock("@/features/issues/LocalIssueView", stub);
vi.mock("@/features/issues/RemoteIssueView", stub);
vi.mock("@/features/projects/ProjectsBoardPanel", stub);
vi.mock("@/features/pulls/CreateLocalPrDialog", stub);
vi.mock("@/features/pulls/LocalPrView", stub);
vi.mock("@/features/pulls/PullRequestsPanel", stub);
vi.mock("@/features/pulls/RemotePrView", stub);
vi.mock("@/features/pulls/useCleanupResolveWorktrees", stub);
vi.mock("@/features/pulls/useWatchPrHeads", stub);
vi.mock("@/features/scripts/RunTaskPicker", stub);
vi.mock("@/features/scripts/TaskRunConfirm", stub);
vi.mock("@/features/scripts/TaskRunView", stub);
vi.mock("@/features/scripts/TasksPanel", stub);
vi.mock("@/features/security-findings/FindingDetailView", stub);
vi.mock("@/features/security-findings/FindingsPanel", stub);
vi.mock("@/features/tags/TagDetailView", stub);
vi.mock("@/features/tags/TagsPanel", stub);
vi.mock("@/features/repository/AppCreateHotkeys", stub);
vi.mock("@/features/repository/ChangesPanel", stub);
vi.mock("@/features/repository/insights/InsightsPanel", stub);
vi.mock("@/features/repository/OpRecoveryBanner", stub);
vi.mock("@/features/repository/PrCreateBanner", stub);
vi.mock("@/features/repository/PublishPendingBanner", stub);
vi.mock("@/features/repository/RepoHeader", stub);
vi.mock("@/features/repository/use-nav-lens-sync", stub);
vi.mock("@/features/repository/usePrNotifications", stub);
vi.mock("@/features/repository/useRepoVisibilityProbe", stub);
vi.mock("@/features/repository/WorktreeRemovalBanner", stub);

const A = "C:/Repos/A";
const openSettings = vi.fn();
const client = new QueryClient();
const tree = () =>
  createElement(QueryClientProvider, { client }, createElement(RepositoryView));

function mount(opts: {
  tabs?: SidebarTabs;
  repoTab?: RepoTab;
  collapsed?: boolean;
  ai?: boolean;
}) {
  host.tabs = opts.tabs;
  host.collapsed = opts.collapsed ?? false;
  host.ai = opts.ai ?? true;
  // The collapse writer reads the cache, not the mocked render read.
  client.setQueryData(settingsKeys.settings, {
    sidebarCollapsed: host.collapsed,
  });
  act(() => {
    useUiStore.setState({
      view: "repo",
      repoPath: A,
      repoName: A,
      repoTab: opts.repoTab ?? "changes",
      openSettings,
    });
  });
  const view = render(tree());
  return { ...view, user: userEvent.setup() };
}

/** Re-renders the host after the settings it reads changed. */
function rerenderWith(view: ReturnType<typeof render>, tabs: SidebarTabs) {
  host.tabs = tabs;
  view.rerender(tree());
}

function setRunning(running: boolean) {
  act(() => {
    useTaskRunStore.setState({
      runs: running
        ? {
            [taskFolderKey(A)]: { folder: A, status: "running" } as ActiveRun,
          }
        : {},
    });
  });
}

/** The rail, the collapsed mode's only tab controls. */
const rail = () => screen.getByRole("navigation", { name: "Repository tabs" });
const railButton = (key: string) => {
  const el = rail().querySelector(`[data-rail-tab="${key}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no rail button ${key}`);
  return el;
};
const rowTabs = () => screen.getAllByRole("tab");
/** The expanded row's More trigger, named for the open tab while it is in More. */
const moreButton = () => {
  const more = within(screen.getByRole("tablist"))
    .getAllByRole("button")
    .find((b) => b.getAttribute("aria-haspopup") === "menu");
  if (!more) throw new Error("no More button");
  return more;
};
const hasDot = (el: HTMLElement) =>
  el.querySelector("span.rounded-full[aria-hidden]") !== null;
/** The open menu's tab rows (the Customize item excluded). */
const menuTabRows = () =>
  screen
    .getAllByRole("menuitem")
    .filter((el) => el.textContent !== "Customize tabs…");

const scrollIntoView = vi.fn();
beforeEach(() => {
  Element.prototype.scrollIntoView = scrollIntoView;
  host.hotkeys = {};
  save.calls = [];
  openSettings.mockClear();
});
afterEach(() => {
  cleanup();
  setRunning(false);
  // biome-ignore lint/suspicious/noExplicitAny: removing the jsdom shim
  delete (Element.prototype as any).scrollIntoView;
});

describe("the expanded tab row", () => {
  it("renders the default row when settings carry no tabs", () => {
    mount({});
    const tabs = rowTabs();
    expect(tabs.map((t) => t.textContent)).toEqual([
      "Changes",
      "History",
      "PRs",
    ]);
    for (const tab of tabs) {
      expect(tab).toHaveClass("min-w-0", "flex-1");
      expect(tab).not.toHaveAttribute("title");
      expect(tab.querySelector("span")).toHaveClass("min-w-0", "truncate");
    }
    expect(moreButton()).toHaveClass("shrink-0");
    expect(moreButton().querySelector(".max-w-24.truncate")).toHaveTextContent(
      "More",
    );
    expect(
      screen.getByRole("button", { name: "Collapse sidebar" }),
    ).toHaveClass("shrink-0");
  });

  it("renders the chosen slots in order, each label truncating", () => {
    mount({
      tabs: ["discussions", "code-todos", "insights"],
      repoTab: "pulls",
    });
    expect(rowTabs().map((t) => t.textContent)).toEqual([
      "Discussions",
      "Code TODOs",
      "Insights",
    ]);
    // The open tab is in More, which names it.
    expect(moreButton()).toHaveTextContent("Pull Requests");
  });

  it("shows the stand-in for a saved Agent slot while AI is off", () => {
    mount({ tabs: ["agent", "changes", "history"], ai: false });
    expect(rowTabs().map((t) => t.textContent)).toEqual([
      "PRs",
      "Changes",
      "History",
    ]);
  });

  it("names the open tab on More only while it is outside the row", () => {
    const view = mount({ repoTab: "compare" });
    expect(moreButton()).toHaveTextContent("Compare");
    // Its name carries the text it shows (label in name).
    expect(moreButton()).toHaveAccessibleName("Compare, more tabs");
    rerenderWith(view, ["changes", "compare", "pulls"]);
    expect(moreButton()).toHaveTextContent("More");
    expect(moreButton()).toHaveAccessibleName("More tabs");
  });

  it("keeps focus on a slot whose tab changes and activates the new tab", async () => {
    const view = mount({});
    const second = rowTabs()[1];
    act(() => second.focus());
    rerenderWith(view, ["changes", "compare", "pulls"]);
    expect(document.activeElement).toBe(second);
    expect(second).toHaveTextContent("Compare");
    await view.user.click(second);
    expect(useUiStore.getState().repoTab).toBe("compare");
  });
});

describe.each([
  ["expanded", false],
  ["collapsed", true],
])("the %s More menu", (_mode, collapsed) => {
  const openMore = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(collapsed ? railButton("more") : moreButton());
    await screen.findAllByRole("menuitem");
  };

  it("lists the tabs outside the row A-Z, then Customize tabs…", async () => {
    const { user } = mount({ tabs: ["compare", "issues", "tags"], collapsed });
    await openMore(user);
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent?.replace(/Ctrl\+\d/, ""))).toEqual([
      "Actions",
      "Agent",
      "Changes",
      "Code TODOs",
      "Discussions",
      "Findings",
      "History",
      "Insights",
      "Projects",
      "Pull Requests",
      "Tasks",
      "Customize tabs…",
    ]);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("separator")).toBeInTheDocument();
  });

  it("shows each row's effective binding, and none on an unbound row", async () => {
    host.hotkeys = { "tab-insights": "mod+shift+9", "tab-actions": null };
    const { user } = mount({ collapsed });
    await openMore(user);
    const row = (name: string) =>
      menuTabRows().find((el) =>
        el.textContent?.startsWith(name),
      ) as HTMLElement;
    expect(row("Insights")).toHaveAttribute(
      "aria-keyshortcuts",
      "Control+Shift+9",
    );
    expect(row("Insights")).toHaveTextContent("Ctrl+Shift+9");
    expect(row("Compare")).toHaveAttribute("aria-keyshortcuts", "Control+3");
    expect(row("Compare")).toHaveTextContent("Ctrl+3");
    expect(row("Actions")).not.toHaveAttribute("aria-keyshortcuts");
    expect(row("Actions")).toHaveTextContent(/^Actions$/);
  });

  it("Customize tabs… asks for Settings at the control without expanding", async () => {
    const { user } = mount({ collapsed, repoTab: "insights" });
    await openMore(user);
    await user.click(screen.getByRole("menuitem", { name: "Customize tabs…" }));
    expect(openSettings).toHaveBeenCalledExactlyOnceWith(
      "appearance",
      "sidebar-tabs",
    );
    expect(save.calls).toEqual([]);
    expect(useUiStore.getState().repoTab).toBe("insights");
  });

  it("marks the open tab's row as current, and no other", async () => {
    const { user } = mount({ collapsed, repoTab: "insights" });
    await openMore(user);
    const current = menuTabRows().filter(
      (el) => el.getAttribute("aria-current") === "page",
    );
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAccessibleName("Insights");
  });

  it("shows Customize tabs…'s binding when bound, and none unbound", async () => {
    const item = () =>
      screen.getByRole("menuitem", { name: "Customize tabs…" });
    host.hotkeys = { "customize-sidebar-tabs": "mod+shift+k" };
    const bound = mount({ collapsed });
    await openMore(bound.user);
    expect(item()).toHaveAttribute(
      "aria-keyshortcuts",
      bindingToAriaKeyshortcuts("mod+shift+k"),
    );
    expect(item()).toHaveTextContent(
      `Customize tabs…${formatBinding("mod+shift+k")}`,
    );
    cleanup();
    host.hotkeys = {};
    const unbound = mount({ collapsed });
    await openMore(unbound.user);
    expect(item()).not.toHaveAttribute("aria-keyshortcuts");
    expect(item().textContent).toBe("Customize tabs…");
  });

  it("picking a tab switches to it; from the rail it also expands", async () => {
    const { user } = mount({ collapsed });
    await openMore(user);
    await user.click(screen.getByRole("menuitem", { name: /^Tags/ }));
    expect(useUiStore.getState().repoTab).toBe("tags");
    expect(save.calls).toEqual(
      collapsed ? [expect.objectContaining({ sidebarCollapsed: false })] : [],
    );
  });
});

describe("the collapsed rail", () => {
  it("roves from the focused stop after the row changes under it", async () => {
    const view = mount({
      tabs: ["compare", "tags", "tasks"],
      repoTab: "compare",
      collapsed: true,
    });
    // Where Tab lands (the one tab stop), with no click or arrow.
    const first = railButton("compare");
    act(() => first.focus());
    // The open tab, Compare, leaves the row, so the active stop becomes More.
    rerenderWith(view, ["issues", "history", "insights"]);
    expect(document.activeElement).toBe(first);
    await view.user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(railButton("history"));
  });

  it("draws the shown tabs' icons, then More, with one tab stop", () => {
    mount({ tabs: ["compare", "tags", "tasks"], collapsed: true });
    const buttons = [...rail().querySelectorAll("[data-rail-tab]")];
    expect(buttons.map((b) => b.getAttribute("data-rail-tab"))).toEqual([
      "compare",
      "tags",
      "tasks",
      "more",
    ]);
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Compare",
      "Tags",
      "Tasks",
      // The open tab, Changes, is in More, which names it first.
      "Changes, more tabs",
    ]);
    for (const b of buttons.slice(0, 3)) {
      expect(b.querySelector("svg")).not.toBeNull();
      expect(b).toHaveAttribute("title", b.getAttribute("aria-label"));
    }
    expect(buttons.filter((b) => b.getAttribute("tabindex") === "0")).toEqual([
      railButton("more"),
    ]);
  });

  it("keeps PRs as the Pull Requests button's name", () => {
    mount({ collapsed: true });
    expect(railButton("pulls")).toHaveAttribute("aria-label", "PRs");
    expect(railButton("pulls")).toHaveAttribute("title", "PRs");
  });

  it("roves with the arrows from slot to slot and on to More", async () => {
    const { user } = mount({
      tabs: ["compare", "tags", "tasks"],
      repoTab: "compare",
      collapsed: true,
    });
    act(() => railButton("compare").focus());
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(railButton("tags"));
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(railButton("more"));
    // Arrows never open the menu.
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps one tab stop on the same slot when the slots change under focus", async () => {
    const view = mount({
      tabs: ["compare", "tags", "tasks"],
      repoTab: "compare",
      collapsed: true,
    });
    act(() => railButton("compare").focus());
    await view.user.keyboard("{ArrowDown}");
    const second = railButton("tags");
    rerenderWith(view, ["issues", "history", "insights"]);
    expect(document.activeElement).toBe(second);
    expect(second).toHaveAttribute("data-rail-tab", "history");
    const stops = [...rail().querySelectorAll("[data-rail-tab]")].filter(
      (b) => b.getAttribute("tabindex") === "0",
    );
    expect(stops).toEqual([second]);
    await view.user.click(second);
    expect(useUiStore.getState().repoTab).toBe("history");
    // A rail icon switches without expanding.
    expect(save.calls).toEqual([]);
  });
});

describe("the collapsed rail's tab stop after focus leaves it", () => {
  /** A control outside the rail that focus can move to. */
  function outside() {
    const el = document.createElement("button");
    document.body.append(el);
    return el;
  }
  const stops = () =>
    [...rail().querySelectorAll("[data-rail-tab]")].filter(
      (b) => b.getAttribute("tabindex") === "0",
    );

  // A tab change made while focus is away (a hotkey, a landing) moves the
  // active surface; the stop follows it instead of the button last focused.
  it("returns to the active slot", () => {
    mount({
      tabs: ["compare", "tags", "tasks"],
      repoTab: "compare",
      collapsed: true,
    });
    act(() => railButton("compare").focus());
    const away = outside();
    act(() => away.focus());
    act(() => useUiStore.getState().setRepoTab("tags"));
    expect(railButton("tags")).toHaveAttribute("aria-current", "page");
    expect(stops()).toEqual([railButton("tags")]);
    away.remove();
  });

  it("returns to More while the open tab is in More", () => {
    mount({
      tabs: ["compare", "tags", "tasks"],
      repoTab: "compare",
      collapsed: true,
    });
    act(() => railButton("compare").focus());
    const away = outside();
    act(() => away.focus());
    act(() => useUiStore.getState().setRepoTab("pulls"));
    expect(railButton("more")).toHaveAttribute("aria-current", "page");
    expect(stops()).toEqual([railButton("more")]);
    away.remove();
  });

  // The expand control shares the rail's nav but is outside the roving group.
  it("returns to the active slot after focus moves to Expand sidebar", () => {
    mount({
      tabs: ["compare", "tags", "tasks"],
      repoTab: "compare",
      collapsed: true,
    });
    act(() => railButton("compare").focus());
    const expand = within(rail()).getByRole("button", {
      name: "Expand sidebar",
    });
    act(() => expand.focus());
    act(() => useUiStore.getState().setRepoTab("tags"));
    expect(stops()).toEqual([railButton("tags")]);
  });
});

describe("the running-task dot follows the Tasks tab", () => {
  it("marks the Tasks row trigger, not More, while expanded", () => {
    mount({ tabs: ["discussions", "tasks", "insights"], repoTab: "insights" });
    setRunning(true);
    const tasks = rowTabs()[1];
    expect(tasks).toHaveAttribute("title", "A task is running");
    expect(hasDot(tasks)).toBe(true);
    expect(tasks.firstElementChild).toHaveClass("shrink-0");
    expect(tasks).toHaveAccessibleName("Tasks");
    expect(moreButton()).not.toHaveAttribute("title");
    expect(hasDot(moreButton())).toBe(false);
    const marked = [...rowTabs(), moreButton()].filter(hasDot);
    expect(marked).toEqual([tasks]);
  });

  it("marks the Tasks rail button, not More, while collapsed", () => {
    mount({
      tabs: ["discussions", "tasks", "insights"],
      repoTab: "insights",
      collapsed: true,
    });
    setRunning(true);
    const tasks = railButton("tasks");
    expect(tasks).toHaveAttribute("title", "Tasks — a task is running");
    expect(tasks).toHaveAttribute("aria-label", "Tasks");
    expect(hasDot(tasks)).toBe(true);
    expect(railButton("more")).toHaveAttribute("title", "More tabs");
    expect(railButton("more")).toHaveAccessibleName("More tabs");
    const marked = [
      ...rail().querySelectorAll<HTMLElement>("[data-rail-tab]"),
    ].filter(hasDot);
    expect(marked).toEqual([tasks]);
  });

  it.each([false, true])(
    "marks nothing while Tasks is open (collapsed: %s)",
    (collapsed) => {
      mount({
        tabs: ["discussions", "tasks", "insights"],
        repoTab: "tasks",
        collapsed,
      });
      setRunning(true);
      const controls = collapsed
        ? [...rail().querySelectorAll<HTMLElement>("[data-rail-tab]")]
        : [...rowTabs(), moreButton()];
      expect(controls.filter(hasDot)).toEqual([]);
      if (collapsed)
        expect(railButton("tasks")).toHaveAttribute("title", "Tasks");
      else expect(rowTabs()[1]).not.toHaveAttribute("title");
    },
  );

  it("marks nothing with no task running", () => {
    mount({ tabs: ["discussions", "tasks", "insights"], repoTab: "insights" });
    expect([...rowTabs(), moreButton()].filter(hasDot)).toEqual([]);
    expect(rowTabs()[1]).not.toHaveAttribute("title");
  });
});
