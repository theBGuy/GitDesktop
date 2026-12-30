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
vi.mock("@/features/history/HistoryDetailPane", stub);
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

/** The bar, the collapsed mode's only tab controls. */
const rail = () => screen.getByRole("navigation", { name: "Repository tabs" });
const railButton = (key: string) => {
  const el = rail().querySelector(`[data-rail-tab="${key}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no bar button ${key}`);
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
      expect(tab).toHaveClass("px-0.5");
      expect(tab).not.toHaveClass("px-1.5");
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

describe("the expanded More menu", () => {
  const openMore = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(moreButton());
    await screen.findAllByRole("menuitem");
  };

  it("lists the tabs outside the row A-Z, then Customize tabs…", async () => {
    const { user } = mount({ tabs: ["compare", "issues", "tags"] });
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
    const { user } = mount({});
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
    const { user } = mount({ repoTab: "insights" });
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
    const { user } = mount({ repoTab: "insights" });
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
    const bound = mount({});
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
    const unbound = mount({});
    await openMore(unbound.user);
    expect(item()).not.toHaveAttribute("aria-keyshortcuts");
    expect(item().textContent).toBe("Customize tabs…");
  });

  it("picking a tab switches to it", async () => {
    const { user } = mount({});
    await openMore(user);
    await user.click(screen.getByRole("menuitem", { name: /^Tags/ }));
    expect(useUiStore.getState().repoTab).toBe("tags");
    expect(save.calls).toEqual([]);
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

  it.each([
    ["pinned", ["discussions", "tasks", "insights"] as SidebarTabs],
    ["in its group", ["discussions", "changes", "insights"] as SidebarTabs],
  ])(
    "marks the Tasks bar button alone while collapsed (%s)",
    (_where, tabs) => {
      mount({ tabs, repoTab: "insights", collapsed: true });
      setRunning(true);
      const tasks = railButton("tasks");
      expect(tasks).toHaveAttribute("title", "Tasks — a task is running");
      expect(tasks).toHaveAccessibleName("Tasks");
      expect(hasDot(tasks)).toBe(true);
      const marked = [
        ...rail().querySelectorAll<HTMLElement>("[data-rail-tab]"),
      ].filter(hasDot);
      expect(marked).toEqual([tasks]);
    },
  );

  it("marks nothing while Tasks is open (expanded)", () => {
    mount({
      tabs: ["discussions", "tasks", "insights"],
      repoTab: "tasks",
    });
    setRunning(true);
    expect([...rowTabs(), moreButton()].filter(hasDot)).toEqual([]);
    expect(rowTabs()[1]).not.toHaveAttribute("title");
  });

  it("marks nothing on the bar while Tasks is open (collapsed)", () => {
    mount({
      tabs: ["discussions", "tasks", "insights"],
      repoTab: "tasks",
      collapsed: true,
    });
    setRunning(true);
    const controls = [
      ...rail().querySelectorAll<HTMLElement>("[data-rail-tab]"),
    ];
    expect(controls.filter(hasDot)).toEqual([]);
    expect(railButton("tasks")).toHaveAttribute("title", "Tasks");
  });

  it("marks nothing with no task running", () => {
    mount({ tabs: ["discussions", "tasks", "insights"], repoTab: "insights" });
    expect([...rowTabs(), moreButton()].filter(hasDot)).toEqual([]);
    expect(rowTabs()[1]).not.toHaveAttribute("title");
  });
});
