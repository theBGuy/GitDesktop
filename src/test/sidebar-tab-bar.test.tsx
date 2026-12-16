// RepositoryView's full tab bar: collapsed in either position, and beside the
// list under Side. The real settings hooks over a seeded cache and the mocked
// settings api, so writes land in the cache and re-render the view; every
// panel stubbed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryView } from "@/features/repository/RepositoryView";
import { formatBinding } from "@/lib/hotkeys/binding";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import type { SidebarTabPosition, SidebarTabs } from "@/lib/sidebar-tabs";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { type RepoTab, useUiStore } from "@/lib/stores/ui";

/** A module whose every export is an inert component or hook. */
const { stub } = vi.hoisted(() => ({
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
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
  saveSettingsMerged: vi.fn(),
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
let client: QueryClient;

/** Every tab in the default bar, pinned first, then the groups. */
const DEFAULT_ORDER: RepoTab[] = [
  "changes",
  "history",
  "pulls",
  "compare",
  "tags",
  "issues",
  "discussions",
  "projects",
  "actions",
  "tasks",
  "agent",
  "findings",
  "code-todos",
  "insights",
];

function mount(opts: {
  position?: SidebarTabPosition;
  collapsed?: boolean;
  tabs?: SidebarTabs;
  repoTab?: RepoTab;
  ai?: boolean;
  names?: boolean;
  hotkeys?: Record<string, string | null>;
}) {
  const settings: AppSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    sidebarTabPosition: opts.position ?? "top",
    sidebarCollapsed: opts.collapsed ?? false,
    sidebarTabNames: opts.names ?? true,
    hideAi: !(opts.ai ?? true),
    hotkeys: opts.hotkeys ?? {},
    ...(opts.tabs === undefined ? {} : { sidebarTabs: opts.tabs }),
  };
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(settings),
  );
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, settings);
  act(() => {
    useUiStore.setState({
      view: "repo",
      repoPath: A,
      repoName: A,
      repoTab: opts.repoTab ?? "changes",
      openSettings,
    });
  });
  const view = render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(RepositoryView),
    ),
  );
  return { ...view, user: userEvent.setup() };
}

/** Another window's write (or a restore) landing in the cache, then a task
 *  for react-query's batched notify to render it. */
async function patchSettings(patch: Partial<AppSettings>) {
  await act(async () => {
    client.setQueryData<AppSettings>(settingsKeys.settings, (s) =>
      s === undefined ? s : { ...s, ...patch },
    );
    await new Promise((r) => setTimeout(r, 0));
  });
}

const bar = () => screen.getByRole("navigation", { name: "Repository tabs" });
const tabButtons = () => [
  ...bar().querySelectorAll<HTMLElement>("[data-rail-tab]"),
];
const barButton = (tab: string) => {
  const el = bar().querySelector(`[data-rail-tab="${tab}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no bar button ${tab}`);
  return el;
};
const drawn = () => tabButtons().map((b) => b.getAttribute("data-rail-tab"));
const groupTabs = (name: string) =>
  [
    ...within(bar())
      .getByRole("group", { name })
      .querySelectorAll("[data-rail-tab]"),
  ].map((b) => b.getAttribute("data-rail-tab"));
const stops = () =>
  tabButtons().filter((b) => b.getAttribute("tabindex") === "0");
const toggle = () =>
  within(bar()).getByRole("button", { name: /^(Expand|Collapse) sidebar$/ });
const saves = () => vi.mocked(saveSettingsPatch).mock.calls.map((c) => c[0]);
const hasDot = (el: HTMLElement) =>
  el.querySelector("span.rounded-full[aria-hidden]") !== null;
/** One animation frame, for the hand-off to the toggle. */
const frame = () =>
  act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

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

const scrollIntoView = vi.fn();
beforeEach(() => {
  Element.prototype.scrollIntoView = scrollIntoView;
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => ({
    ...structuredClone(DEFAULT_SETTINGS),
    ...patch,
  }));
  openSettings.mockClear();
});
afterEach(() => {
  cleanup();
  setRunning(false);
  // biome-ignore lint/suspicious/noExplicitAny: removing the jsdom shim
  delete (Element.prototype as any).scrollIntoView;
});

describe.each([
  ["top", "top" as const],
  ["side", "side" as const],
])("the collapsed bar under %s", (_name, position) => {
  it("draws every tab once, pinned first, then the groups, and no More", () => {
    mount({ position, collapsed: true });
    expect(drawn()).toEqual(DEFAULT_ORDER);
    expect(bar()).toHaveAttribute("data-repo-sidebar-tabs");
    expect(groupTabs("Pinned")).toEqual(["changes", "history", "pulls"]);
    expect(groupTabs("Repository")).toEqual(["compare", "tags"]);
    expect(groupTabs("Collaborate")).toEqual([
      "issues",
      "discussions",
      "projects",
    ]);
    expect(groupTabs("Automation")).toEqual(["actions", "tasks", "agent"]);
    expect(groupTabs("Code health")).toEqual([
      "findings",
      "code-todos",
      "insights",
    ]);
    expect(
      within(bar())
        .queryAllByRole("button")
        .filter((b) => b.hasAttribute("aria-haspopup")),
    ).toEqual([]);
    expect(screen.queryByRole("menu")).toBeNull();
    // The toggle and Customize sit outside every group.
    for (const control of [
      toggle(),
      within(bar()).getByRole("button", { name: "Customize sidebar tabs" }),
    ])
      expect(control.closest('[role="group"]')).toBeNull();
    // Top keeps its row, hidden with the panels box; Side draws none.
    const row = document.querySelector('[role="tablist"]');
    if (position === "side") expect(row).toBeNull();
    else
      expect(row?.closest(".hidden")).toBe(
        toggle().ownerDocument.getElementById(
          toggle().getAttribute("aria-controls") ?? "",
        ),
      );
  });

  it("names each button by the catalog label", () => {
    mount({ position, collapsed: true });
    expect(barButton("pulls")).toHaveAccessibleName("Pull Requests");
    expect(barButton("code-todos")).toHaveAccessibleName("Code TODOs");
  });

  it("drops Agent with AI off and draws no stand-in for its pin", () => {
    mount({
      position,
      collapsed: true,
      ai: false,
      tabs: ["agent", "changes", "history"],
    });
    expect(groupTabs("Pinned")).toEqual(["changes", "history"]);
    expect(drawn()).not.toContain("agent");
    expect(new Set(drawn()).size).toBe(drawn().length);
    expect(drawn()).toHaveLength(13);
  });

  it("empties no group into a heading: pins that take a whole group drop it", () => {
    mount({ position, collapsed: true, tabs: ["actions", "tasks", "agent"] });
    expect(
      within(bar()).queryByRole("group", { name: "Automation" }),
    ).toBeNull();
    expect(groupTabs("Repository")).toEqual([
      "changes",
      "history",
      "compare",
      "tags",
    ]);
  });

  it("moves focus with the arrows, clamped, opening nothing", async () => {
    const { user } = mount({ position, collapsed: true, repoTab: "changes" });
    act(() => barButton("changes").focus());
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(barButton("changes"));
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(barButton("compare"));
    expect(useUiStore.getState().repoTab).toBe("changes");
    expect(stops()).toEqual([barButton("compare")]);
    for (let i = 0; i < 14; i++) await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(barButton("insights"));
    expect(useUiStore.getState().repoTab).toBe("changes");
    expect(saves()).toEqual([]);
    expect(toggle()).toHaveAccessibleName("Expand sidebar");
  });

  it("switches in place on a pinned tab, by press, Enter or Space", async () => {
    const { user } = mount({ position, collapsed: true });
    await user.click(barButton("history"));
    expect(useUiStore.getState().repoTab).toBe("history");
    act(() => barButton("pulls").focus());
    await user.keyboard("{Enter}");
    expect(useUiStore.getState().repoTab).toBe("pulls");
    act(() => barButton("changes").focus());
    await user.keyboard(" ");
    expect(useUiStore.getState().repoTab).toBe("changes");
    expect(saves()).toEqual([]);
    expect(toggle()).toHaveAccessibleName("Expand sidebar");
  });

  it.each(["click", "Enter", "Space"] as const)(
    "switches and expands once on a tab outside the pins (%s)",
    async (how) => {
      const { user } = mount({ position, collapsed: true });
      if (how === "click") await user.click(barButton("tags"));
      else {
        act(() => barButton("tags").focus());
        await user.keyboard(how === "Enter" ? "{Enter}" : " ");
      }
      expect(useUiStore.getState().repoTab).toBe("tags");
      expect(saves()).toEqual([{ sidebarCollapsed: false }]);
    },
  );

  // The stand-in for a pinned Agent is an unpinned tab in the bar: it expands.
  it("expands on the AI-off stand-in's tab, which the bar does not pin", async () => {
    const { user } = mount({
      position,
      collapsed: true,
      ai: false,
      tabs: ["agent", "changes", "history"],
    });
    await user.click(barButton("pulls"));
    expect(useUiStore.getState().repoTab).toBe("pulls");
    expect(saves()).toEqual([{ sidebarCollapsed: false }]);
  });

  it("keeps one tab stop, back on the open tab once focus leaves", async () => {
    const { user } = mount({ position, collapsed: true, repoTab: "tags" });
    expect(stops()).toEqual([barButton("tags")]);
    act(() => barButton("tags").focus());
    await user.keyboard("{ArrowDown}");
    expect(stops()).toEqual([barButton("issues")]);
    act(() => toggle().focus());
    expect(stops()).toEqual([barButton("tags")]);
  });
});

describe("Side, sidebar open", () => {
  it("draws the bar beside the list and no tab row", () => {
    mount({ position: "side" });
    expect(screen.queryByRole("tablist")).toBeNull();
    const aside = bar().closest("aside");
    expect(aside).toHaveAttribute("data-repo-sidebar");
    expect(bar()).toHaveAttribute("data-repo-sidebar-tabs");
    // Bar first, then the panels box the toggle controls.
    const panels = document.getElementById(
      toggle().getAttribute("aria-controls") ?? "",
    );
    expect(aside?.firstElementChild).toBe(bar());
    expect(bar().nextElementSibling).toBe(panels);
    expect(panels).not.toHaveClass("hidden");
    expect(toggle()).toHaveAccessibleName("Collapse sidebar");
    for (const name of [
      "Pinned",
      "Repository",
      "Collaborate",
      "Automation",
      "Code health",
    ])
      expect(within(bar()).getByRole("group", { name })).toBeInTheDocument();
  });

  it("marks the open tab current, and no other", () => {
    mount({ position: "side", repoTab: "insights" });
    const current = tabButtons().filter(
      (b) => b.getAttribute("aria-current") === "page",
    );
    expect(current).toEqual([barButton("insights")]);
  });

  it.each([
    ["on", true, true, false],
    ["off", false, false, false],
    ["on, collapsed", true, false, true],
  ])(
    "draws tab names and group headings only with names %s and the list open",
    (_case, names, shown, collapsed) => {
      mount({ position: "side", names, collapsed });
      const text = ["Tags", "Pinned", "Collaborate", "Code health"].map(
        (t) => within(bar()).queryByText(t) !== null,
      );
      expect(text).toEqual([shown, shown, shown, shown]);
      expect(barButton("tags").textContent).toBe(shown ? "Tags" : "");
    },
  );

  it("puts the one tab stop on a newly opened tab while focus is outside", () => {
    mount({ position: "side", repoTab: "changes" });
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => barButton("history").focus());
    act(() => outside.focus());
    act(() => useUiStore.setState({ repoTab: "tags" }));
    expect(stops()).toEqual([barButton("tags")]);
    outside.remove();
  });

  it("switches on any tab without collapsing or expanding", async () => {
    const { user } = mount({ position: "side" });
    await user.click(barButton("tags"));
    expect(useUiStore.getState().repoTab).toBe("tags");
    expect(saves()).toEqual([]);
  });

  it("titles each tab with its label, effective binding and running note", () => {
    mount({
      position: "side",
      repoTab: "changes",
      hotkeys: {
        "tab-insights": "mod+shift+9",
        "tab-actions": null,
        "tab-tasks": "mod+9",
      },
    });
    expect(barButton("changes")).toHaveAttribute(
      "title",
      `Changes (${formatBinding("mod+1")})`,
    );
    expect(barButton("changes")).toHaveAttribute(
      "aria-keyshortcuts",
      "Control+1",
    );
    expect(barButton("insights")).toHaveAttribute(
      "title",
      `Insights (${formatBinding("mod+shift+9")})`,
    );
    expect(barButton("insights")).toHaveAttribute(
      "aria-keyshortcuts",
      "Control+Shift+9",
    );
    expect(barButton("actions")).toHaveAttribute("title", "Actions");
    expect(barButton("actions")).not.toHaveAttribute("aria-keyshortcuts");
    expect(barButton("tasks")).toHaveAttribute("title", "Tasks (Ctrl+9)");
    setRunning(true);
    expect(barButton("tasks")).toHaveAttribute(
      "title",
      "Tasks (Ctrl+9) — a task is running",
    );
    expect(barButton("tasks")).toHaveAccessibleName("Tasks");
    expect(barButton("actions")).toHaveAttribute("title", "Actions");
  });

  it.each([
    ["in its group", ["changes", "history", "pulls"] as SidebarTabs],
    ["pinned", ["changes", "tasks", "pulls"] as SidebarTabs],
  ])("dots Tasks alone while a task runs (%s)", (_where, tabs) => {
    mount({ position: "side", tabs, repoTab: "insights" });
    setRunning(true);
    expect(tabButtons().filter(hasDot)).toEqual([barButton("tasks")]);
    act(() => useUiStore.setState({ repoTab: "tasks" }));
    expect(tabButtons().filter(hasDot)).toEqual([]);
    expect(barButton("tasks")).toHaveAttribute("title", "Tasks");
  });

  it("Customize opens the setting and writes nothing", async () => {
    const { user } = mount({
      position: "side",
      repoTab: "tags",
      hotkeys: { "customize-sidebar-tabs": "mod+shift+k" },
    });
    const customize = within(bar()).getByRole("button", {
      name: "Customize sidebar tabs",
    });
    expect(customize).toHaveTextContent("Customize");
    expect(customize).toHaveAttribute(
      "title",
      `Customize sidebar tabs (${formatBinding("mod+shift+k")})`,
    );
    expect(customize).toHaveAttribute("aria-keyshortcuts", "Control+Shift+K");
    await user.click(customize);
    expect(openSettings).toHaveBeenCalledExactlyOnceWith(
      "appearance",
      "sidebar-tabs",
    );
    expect(saves()).toEqual([]);
    expect(useUiStore.getState().repoTab).toBe("tags");
  });

  it("titles Customize with its label alone while unbound", () => {
    mount({ position: "side", collapsed: true });
    const customize = within(bar()).getByRole("button", {
      name: "Customize sidebar tabs",
    });
    expect(customize).toHaveAttribute("title", "Customize sidebar tabs");
    expect(customize).not.toHaveAttribute("aria-keyshortcuts");
  });

  // list-scroll.ts takes no event inside `[data-repo-sidebar-tabs]` as a
  // gesture on the list; the bar's buttons sit inside that root and the aside.
  it("keeps every bar control under the sidebar-tabs root", () => {
    mount({ position: "side" });
    const root = bar();
    for (const control of within(root).getAllByRole("button"))
      expect(control.closest("[data-repo-sidebar-tabs]")).toBe(root);
    expect(root.closest("[data-repo-sidebar]")).not.toBeNull();
  });
});

describe("focus across a collapse under Side", () => {
  it("stays on a bar tab button through a collapse and an expand", async () => {
    mount({ position: "side", repoTab: "tags" });
    const button = barButton("tags");
    act(() => button.focus());
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await frame();
    expect(toggle()).toHaveAccessibleName("Expand sidebar");
    expect(document.activeElement).toBe(button);
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await frame();
    expect(toggle()).toHaveAccessibleName("Collapse sidebar");
    expect(document.activeElement).toBe(button);
  });

  it("moves focus inside the list panel to the collapse button", async () => {
    mount({ position: "side" });
    const panels = document.getElementById(
      toggle().getAttribute("aria-controls") ?? "",
    );
    const inside = document.createElement("button");
    panels?.append(inside);
    act(() => inside.focus());
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await frame();
    expect(toggle()).toHaveAccessibleName("Expand sidebar");
    expect(document.activeElement).toBe(toggle());
  });

  it("keeps focus on a pressed tab outside the pins as the list opens", async () => {
    const { user } = mount({ position: "side", collapsed: true });
    const tags = barButton("tags");
    await user.click(tags);
    await frame();
    expect(toggle()).toHaveAccessibleName("Collapse sidebar");
    expect(barButton("tags")).toBe(tags);
    expect(document.activeElement).toBe(tags);
  });
});

describe("a position flip under focus", () => {
  it("lands on the bar's open tab when the row leaves (Top to Side)", async () => {
    mount({ position: "top", repoTab: "history" });
    act(() => screen.getByRole("tab", { name: "Changes" }).focus());
    await patchSettings({ sidebarTabPosition: "side" });
    expect(document.activeElement).toBe(barButton("history"));
  });

  it("lands on the row's trigger for the open tab when the bar leaves", async () => {
    mount({ position: "side", repoTab: "history" });
    act(() => barButton("tags").focus());
    await patchSettings({ sidebarTabPosition: "top" });
    expect(document.activeElement).toBe(
      screen.getByRole("tab", { name: "History" }),
    );
  });

  it("lands on More when the open tab is outside the row", async () => {
    mount({ position: "side", repoTab: "tags" });
    act(() => barButton("tags").focus());
    await patchSettings({ sidebarTabPosition: "top" });
    expect(document.activeElement).toHaveAccessibleName("Tags, more tabs");
  });

  it("leaves focus where it was while collapsed", async () => {
    mount({ position: "top", collapsed: true, repoTab: "history" });
    const tags = barButton("tags");
    act(() => tags.focus());
    await patchSettings({ sidebarTabPosition: "side" });
    expect(document.activeElement).toBe(tags);
    await patchSettings({ sidebarTabPosition: "top" });
    expect(document.activeElement).toBe(tags);
  });
});

// jsdom sends no blur for a focused node it removes, so a removal's own blur is
// sent by hand while the node stays; the record of the tab that last held focus
// is cleared only on a move to another element, since that blur must not.
describe("a pin change under focus", () => {
  it("keeps the record through a blur that names no new target", async () => {
    mount({ position: "side", repoTab: "changes" });
    const before = barButton("tags");
    act(() => before.focus());
    fireEvent.focusOut(before, { relatedTarget: null });
    expect(document.activeElement).toBe(before);
    await patchSettings({ sidebarTabs: ["changes", "tags", "pulls"] });
    const after = barButton("tags");
    expect(after).not.toBe(before);
    expect(document.activeElement).toBe(after);
  });

  it("drops the record once focus left for the page", async () => {
    mount({ position: "side", repoTab: "changes" });
    const issues = barButton("issues");
    act(() => issues.focus());
    // A click on content that takes no focus: focus goes to the page body
    // and the button stays.
    act(() => issues.blur());
    expect(document.activeElement).toBe(document.body);
    await patchSettings({ sidebarTabs: ["changes", "history", "tags"] });
    expect(barButton("issues")).toBe(issues);
    expect(document.activeElement).toBe(barButton("changes"));
  });

  it("lands on the moved tab's new button", async () => {
    mount({ position: "side", repoTab: "changes" });
    const before = barButton("tags");
    act(() => before.focus());
    await patchSettings({ sidebarTabs: ["changes", "tags", "pulls"] });
    const after = barButton("tags");
    expect(after).not.toBe(before);
    expect(groupTabs("Pinned")).toEqual(["changes", "tags", "pulls"]);
    expect(document.activeElement).toBe(after);
  });

  it("lands on the open tab's button when the tab leaves the bar", async () => {
    mount({ position: "side", collapsed: true, repoTab: "history" });
    act(() => barButton("agent").focus());
    await patchSettings({ hideAi: true });
    expect(drawn()).not.toContain("agent");
    expect(document.activeElement).toBe(barButton("history"));
  });

  it("moves nothing while focus is outside the bar", async () => {
    mount({ position: "side", repoTab: "changes" });
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => barButton("tags").focus());
    act(() => outside.focus());
    await patchSettings({ sidebarTabs: ["changes", "tags", "pulls"] });
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});
