// RepositoryView's full tab bar: collapsed in either position, and beside the
// list under Side. The real settings hooks over a seeded cache and the mocked
// settings api, so writes land in the cache and re-render the view; every
// panel stubbed.
import {
  defaultScheduler,
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, useEffect } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useAgentStore } from "@/features/agent/store";
import { RepositoryView } from "@/features/repository/RepositoryView";
import {
  bindingToAriaKeyshortcuts,
  formatBinding,
} from "@/lib/hotkeys/binding";
import { effectiveBindings } from "@/lib/hotkeys/default-binding";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { settingsKeys, useAiEnabled } from "@/lib/settings/queries";
import { useSidebarTabs } from "@/lib/settings/sidebar-tabs";
import {
  hiddenSidebarTabs,
  type SidebarTabPosition,
  type SidebarTabs,
  shownSidebarTabs,
  sidebarTabDef,
} from "@/lib/sidebar-tabs";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { type RepoTab, useUiStore } from "@/lib/stores/ui";
import { asking, summary } from "./fixtures/agent/summaries";
import { holdFrames } from "./hold-frames";
import { unmockedCommands } from "./setup";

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
// The view's repository reads, refused as the bare transport would.
const { refuse } = vi.hoisted(() => ({
  refuse: async (): Promise<never> => {
    throw new Error("not under test");
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(refuse),
  forgeStatus: vi.fn(refuse),
  gitRemotes: vi.fn(refuse),
  forgeSessionHealth: vi.fn(refuse),
  gitCommitActivity: vi.fn(refuse),
  gitCodeFrequency: vi.fn(refuse),
  gitPunchCard: vi.fn(refuse),
  gitContributorActivity: vi.fn(refuse),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: vi.fn(refuse),
  repoIdentityStrict: vi.fn(refuse),
}));
// The view's app-data store reads open the plugin store past the test transport;
// they answer neutral here: no Jira link, no tasks.
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(async () => null),
}));
vi.mock("@/lib/scripts/store", async (importOriginal) => {
  const { EMPTY_SCRIPTS } = await import("@/lib/scripts/types");
  return {
    ...(await importOriginal<typeof import("@/lib/scripts/store")>()),
    loadScripts: vi.fn(async () => EMPTY_SCRIPTS),
  };
});
vi.mock("@/features/agent/AgentScreen", () => ({
  AgentScreen: ({ repoPath }: { repoPath: string }) => (
    <p>{`Agent screen of ${repoPath}`}</p>
  ),
}));
vi.mock("@/features/agent/list/AgentSidebar", () => ({
  AgentSidebar: ({ repoPath }: { repoPath: string }) => (
    <p>{`Sessions of ${repoPath}`}</p>
  ),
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
let client: QueryClient;
/** What disk holds: the mount's seed, then every save's patch over it. */
let stored: AppSettings = structuredClone(DEFAULT_SETTINGS);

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

/** App's two store pushes, rendered after the view so their effects run after
 *  its own, as App's do: the store moves an open tab the new hidden set drops. */
function StorePushes() {
  const sidebarTabs = useSidebarTabs();
  const aiEnabled = useAiEnabled();
  useEffect(() => {
    useUiStore.getState().setSidebarTabs(sidebarTabs);
  }, [sidebarTabs]);
  useEffect(() => {
    useUiStore.getState().setNavHiddenTabs(hiddenSidebarTabs(aiEnabled));
  }, [aiEnabled]);
  return null;
}

function mount(opts: {
  position?: SidebarTabPosition;
  collapsed?: boolean;
  tabs?: SidebarTabs;
  repoTab?: RepoTab;
  ai?: boolean;
  names?: boolean;
  hotkeys?: Record<string, string | null>;
  /** Also run App's store pushes. */
  pushes?: boolean;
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
  stored = structuredClone(settings);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(stored),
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
      opts.pushes ? createElement(StorePushes) : null,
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
const dividersOf = (nav: HTMLElement) => [
  ...nav.querySelectorAll<HTMLElement>('[data-slot="separator"]'),
];
/** The tabs whose bar buttons read as open. */
const currentTabs = () =>
  tabButtons()
    .filter((b) => b.getAttribute("aria-current") === "page")
    .map((b) => b.getAttribute("data-rail-tab"));
const groupTabs = (name: string) =>
  [
    ...within(bar())
      .getByRole("group", { name })
      .querySelectorAll("[data-rail-tab]"),
  ].map((b) => b.getAttribute("data-rail-tab"));
const stops = () =>
  tabButtons().filter((b) => b.getAttribute("tabindex") === "0");
const rowTab = (name: string) => screen.getByRole("tab", { name });
const rowStops = () =>
  screen.getAllByRole("tab").filter((t) => t.getAttribute("tabindex") === "0");
const toggle = () =>
  within(bar()).getByRole("button", { name: /^(Expand|Collapse) sidebar$/ });
const saves = () => vi.mocked(saveSettingsPatch).mock.calls.map((c) => c[0]);
/** Every drawn tab button carries its icon. */
const expectIcons = () => {
  for (const b of tabButtons())
    expect(
      b.querySelector("svg"),
      b.getAttribute("data-rail-tab") ?? "",
    ).not.toBeNull();
};
const hasDot = (el: HTMLElement) =>
  el.querySelector("span.rounded-full[aria-hidden]") !== null;
/** A save the test rejects by hand; the rejecter first waits for the save to
 *  have started. */
function rejectNextSave() {
  let reject: ((e: Error) => void) | null = null;
  vi.mocked(saveSettingsPatch).mockImplementationOnce(
    () =>
      new Promise((_resolve, r) => {
        reject = r;
      }),
  );
  return async () => {
    await waitFor(() => expect(reject).not.toBeNull());
    await act(async () => reject?.(new Error("disk")));
  };
}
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
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...structuredClone(patch) };
    return structuredClone(stored);
  });
  openSettings.mockClear();
});
afterEach(() => {
  cleanup();
  setRunning(false);
  // biome-ignore lint/suspicious/noExplicitAny: removing the jsdom shim
  delete (Element.prototype as any).scrollIntoView;
});
afterAll(() => expect(unmockedCommands).toEqual([]));

describe("the Agent tab", () => {
  afterEach(() => act(() => useAgentStore.setState({ summaries: {} })));
  const wait = (count: number) =>
    act(() =>
      useAgentStore.setState({
        summaries: Object.fromEntries(
          ["elsewhere", "resting", "a", "b", "c"].map((id, at) => [
            id,
            at < 2 + count && at !== 1
              ? asking(id, { repoPath: at === 0 ? "C:/Repos/B" : A })
              : summary(id, { repoPath: A }),
          ]),
        ),
      }),
    );
  const NAME = "Agent, 2 sessions need you";
  const WITH_AGENT: SidebarTabs = ["changes", "agent", "pulls"];

  it("draws the one list and the one screen", async () => {
    mount({ repoTab: "agent" });
    expect(await screen.findByText(`Sessions of ${A}`)).toBeInTheDocument();
    expect(await screen.findByText(`Agent screen of ${A}`)).toBeInTheDocument();
  });

  it.each([
    ["the collapsed bar", { position: "top", collapsed: true }],
    ["the bar beside the list", { position: "side" }],
  ] as const)("says in %s who waits", (_name, options) => {
    mount(options);
    expect(barButton("agent")).toHaveAccessibleName("Agent");
    expect(barButton("agent")).not.toHaveTextContent(/[0-9]/);
    wait(2);
    expect(barButton("agent")).toHaveAccessibleName(NAME);
    expect(barButton("agent")).toHaveTextContent("2");
    expect(barButton("agent").title).toContain(NAME);
    for (const tab of drawn().filter((one) => one !== "agent"))
      expect(barButton(tab ?? "")).not.toHaveTextContent("2");
    wait(0);
    expect(barButton("agent")).toHaveAccessibleName("Agent");
  });

  it("says it in the Top row", () => {
    mount({ tabs: WITH_AGENT });
    expect(rowTab("Agent")).toHaveTextContent(/^Agent$/);
    wait(2);
    expect(rowTab(NAME)).toHaveTextContent(/^2Agent$/);
    expect(
      screen.getByRole("button", { name: "More tabs" }),
    ).not.toHaveTextContent("2");
  });

  it("says it on More while Agent is behind that", () => {
    mount({});
    wait(2);
    const more = screen.getByRole("button", { name: `More tabs. ${NAME}` });
    expect(more).toHaveTextContent(/^2More$/);
    expect(more.title).toBe(NAME);
  });

  it("says nothing with the AI features hidden", () => {
    mount({ collapsed: true, ai: false });
    wait(2);
    expect(bar()).not.toHaveTextContent("2");
    expect(screen.queryByText(`Sessions of ${A}`)).toBeNull();
  });
});

describe.each([
  ["top", "top" as const],
  ["side", "side" as const],
])("the collapsed bar under %s", (_name, position) => {
  it("draws every tab once, pinned first, then the groups, and no More", () => {
    mount({ position, collapsed: true });
    expect(drawn()).toEqual(DEFAULT_ORDER);
    expectIcons();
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
    for (const tab of DEFAULT_ORDER)
      expect(barButton(tab), tab).toHaveAccessibleName(
        sidebarTabDef(tab).label,
      );
    // The one tab whose label and row label differ: the bar reads the label.
    expect(sidebarTabDef("pulls").rowLabel).not.toBe("Pull Requests");
    expect(barButton("pulls")).toHaveAccessibleName("Pull Requests");
  });

  // jsdom lays out nothing, so the class tokens are the pin: every divider
  // asks for one fixed width, capped to stay inside its box, and the vendored
  // full width is overridden.
  it("draws its dividers as decorative separators inside the bar's width", () => {
    mount({ position, collapsed: true });
    const dividers = dividersOf(bar());
    // The head, one per group, the foot.
    expect(dividers).toHaveLength(6);
    for (const d of dividers) {
      expect(d).toHaveAttribute("aria-hidden", "true");
      // What the `data-horizontal:` variant matches.
      expect(d).toHaveAttribute("data-orientation", "horizontal");
      expect(d).toHaveClass(
        "ml-3",
        "my-1",
        "shrink-0",
        "data-horizontal:h-px",
        "data-horizontal:w-6",
        "max-w-[calc(100%-0.75rem)]",
      );
      for (const token of [
        "mx-3",
        "data-horizontal:w-auto",
        "data-horizontal:w-full",
        "@min-[931px]/repo-body:mr-3",
        "@min-[931px]/repo-body:data-horizontal:w-auto",
      ])
        expect(d).not.toHaveClass(token);
    }
    // The groups carry their names; a divider announces nothing.
    expect(within(bar()).queryAllByRole("separator")).toEqual([]);
  });

  it("switches in place on a custom pin and reopens the list on a default one", async () => {
    // Tags is pinned and History isn't: the rule reads the saved triple.
    const { user } = mount({
      position,
      collapsed: true,
      tabs: ["changes", "tags", "pulls"],
    });
    await user.click(barButton("tags"));
    expect(useUiStore.getState().repoTab).toBe("tags");
    expect(saves()).toEqual([]);
    await user.click(barButton("history"));
    expect(useUiStore.getState().repoTab).toBe("history");
    expect(saves()).toEqual([{ sidebarCollapsed: false }]);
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
    expectIcons();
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

  // WebKit's click: the button takes no focus by itself.
  it("focuses a clicked button, so the stop follows the open tab once focus leaves", () => {
    mount({ position, collapsed: true, repoTab: "changes" });
    const outside = document.createElement("button");
    document.body.append(outside);
    // The pointer is on the button, so the focus scrolls nothing.
    const focus = vi.spyOn(barButton("history"), "focus");
    fireEvent.click(barButton("history"));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(useUiStore.getState().repoTab).toBe("history");
    expect(document.activeElement).toBe(barButton("history"));
    act(() => outside.focus());
    act(() => useUiStore.setState({ repoTab: "pulls" }));
    expect(stops()).toEqual([barButton("pulls")]);
    outside.remove();
  });

  // Only focus moves the stop: a click whose focus goes nowhere records none.
  it("keeps the stop on the open tab when a clicked button takes no focus", () => {
    mount({ position, collapsed: true, repoTab: "changes" });
    const focus = vi
      .spyOn(barButton("history"), "focus")
      .mockImplementation(() => undefined);
    fireEvent.click(barButton("history"));
    expect(focus).toHaveBeenCalled();
    expect(useUiStore.getState().repoTab).toBe("history");
    expect(document.activeElement).not.toBe(barButton("history"));
    act(() => useUiStore.setState({ repoTab: "pulls" }));
    expect(stops()).toEqual([barButton("pulls")]);
  });

  it("leaves a modified arrow to the window listener", async () => {
    const { user } = mount({ position, collapsed: true, repoTab: "changes" });
    const prevented: boolean[] = [];
    const record = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") prevented.push(e.defaultPrevented);
    };
    window.addEventListener("keydown", record);
    try {
      act(() => barButton("changes").focus());
      await user.keyboard("{Control>}{ArrowDown}{/Control}");
      expect(document.activeElement).toBe(barButton("changes"));
      await user.keyboard("{ArrowDown}");
      expect(document.activeElement).toBe(barButton("history"));
    } finally {
      window.removeEventListener("keydown", record);
    }
    expect(prevented).toEqual([false, true]);
  });

  // jsdom evaluates no container query, so the class tokens are the pin.
  it("keeps the strip 48px wide and draws no names width while collapsed", () => {
    mount({ position, collapsed: true, names: true });
    expect(bar().closest("aside")).toHaveClass("w-12");
    expect(bar()).not.toHaveClass("@min-[931px]/repo-body:w-38");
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

  // The names form draws captions where the head and group dividers sit; the
  // foot divider stays in both forms, and past the query spans the bar.
  it("keeps the head and group dividers to the icons form", () => {
    mount({ position: "side", names: true });
    const dividers = dividersOf(bar());
    expect(dividers).toHaveLength(6);
    for (const d of dividers.slice(0, -1)) {
      expect(d).toHaveClass("@min-[931px]/repo-body:hidden");
      expect(d).not.toHaveClass("@min-[931px]/repo-body:mr-3");
      expect(d).not.toHaveClass(
        "@min-[931px]/repo-body:data-horizontal:w-auto",
      );
    }
    const foot = dividers.at(-1);
    expect(foot).toHaveClass(
      "@min-[931px]/repo-body:mr-3",
      "@min-[931px]/repo-body:data-horizontal:w-auto",
      "data-horizontal:w-6",
      "ml-3",
    );
    expect(foot).not.toHaveClass("@min-[931px]/repo-body:hidden");
    for (const d of dividers) {
      expect(d).toHaveClass("ml-3", "my-1", "data-horizontal:w-6");
      expect(d).not.toHaveClass("data-horizontal:w-full");
    }
  });

  // jsdom evaluates no container query, so the class token is the pin.
  it("widens the names form past the query and thins the scroll area's bar", () => {
    mount({ position: "side", names: true });
    // The query reads the body row, the sidebar's parent.
    expect(bar().closest("aside")?.parentElement).toHaveClass(
      "@container/repo-body",
    );
    expect(bar()).toHaveClass("@min-[931px]/repo-body:w-38");
    // A name shows only past the query.
    expect(barButton("tags").querySelector("span")).toHaveClass(
      "hidden",
      "@min-[931px]/repo-body:block",
    );
    const scroller = within(bar()).getByRole("group", {
      name: "Pinned",
    }).parentElement;
    expect(scroller).toHaveClass("overflow-y-auto", "[scrollbar-width:thin]");
  });

  it("keeps the icon bar 48px wide beside the list with names off", () => {
    mount({ position: "side", names: false });
    expect(bar()).toHaveClass("w-12");
    expect(bar()).not.toHaveClass("@min-[931px]/repo-body:w-38");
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

  // An Enter held from an earlier press arrives as a repeat; only a fresh one
  // presses a bar control.
  it("ignores a held Enter on a tab; a fresh Enter still selects it", async () => {
    const { user } = mount({ position: "side", repoTab: "changes" });
    const tags = barButton("tags");
    act(() => tags.focus());
    const unprevented = fireEvent.keyDown(tags, { key: "Enter", repeat: true });
    // A browser activates a button on an Enter keydown left unprevented.
    if (unprevented) fireEvent.click(tags);
    expect(unprevented).toBe(false);
    expect(useUiStore.getState().repoTab).toBe("changes");
    await user.keyboard("{Enter}");
    expect(useUiStore.getState().repoTab).toBe("tags");
  });

  it("presses Customize once for a held Enter", async () => {
    const { user } = mount({ position: "side", repoTab: "changes" });
    act(() =>
      within(bar())
        .getByRole("button", { name: "Customize sidebar tabs" })
        .focus(),
    );
    // One fresh keydown, then two repeats.
    await user.keyboard("{Enter>3}");
    expect(openSettings).toHaveBeenCalledExactlyOnceWith(
      "appearance",
      "sidebar-tabs",
    );
  });

  it("titles each tab with its label, effective binding and running note", () => {
    const hotkeys = {
      "tab-insights": "mod+shift+9",
      "tab-actions": null,
      "tab-tasks": "mod+9",
    };
    mount({ position: "side", repoTab: "changes", hotkeys });
    const bindings = effectiveBindings(hotkeys);
    for (const tab of DEFAULT_ORDER) {
      const { label, action } = sidebarTabDef(tab);
      const binding = bindings.get(action) ?? null;
      expect(barButton(tab), tab).toHaveAttribute(
        "title",
        binding === null ? label : `${label} (${formatBinding(binding)})`,
      );
      if (binding === null)
        expect(barButton(tab), tab).not.toHaveAttribute("aria-keyshortcuts");
      else
        expect(barButton(tab), tab).toHaveAttribute(
          "aria-keyshortcuts",
          bindingToAriaKeyshortcuts(binding),
        );
    }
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

  // A failed collapse restores under the position current at the restore, not
  // the one its write started under.
  it("hands focus to the row's toggle when a restore under Top unmounts the bar", async () => {
    mount({ position: "side", repoTab: "tags" });
    const reject = rejectNextSave();
    act(() => barButton("tags").focus());
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await frame();
    expect(toggle()).toHaveAccessibleName("Expand sidebar");
    await patchSettings({ sidebarTabPosition: "top" });
    expect(document.activeElement).toBe(barButton("tags"));
    await reject();
    await frame();
    expect(
      screen.queryByRole("navigation", { name: "Repository tabs" }),
    ).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Collapse sidebar" }),
    );
  });

  it("keeps focus on the bar's button when a restore under Side keeps the bar", async () => {
    mount({ position: "top", repoTab: "tags" });
    const reject = rejectNextSave();
    act(() => screen.getByRole("button", { name: "Collapse sidebar" }).focus());
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await frame();
    expect(document.activeElement).toBe(toggle());
    act(() => barButton("tags").focus());
    await patchSettings({ sidebarTabPosition: "side" });
    expect(document.activeElement).toBe(barButton("tags"));
    await reject();
    await frame();
    expect(toggle()).toHaveAccessibleName("Collapse sidebar");
    expect(document.activeElement).toBe(barButton("tags"));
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

// A hand-off's frame waits one frame past its commit; under Top the focused
// toggle sits in the box a flip takes away, so every flip arms one. A failed
// save or a second toggle before that frame arms another.
describe("a hand-off re-armed before its frame under Top", () => {
  let frames: ReturnType<typeof holdFrames> | undefined;
  afterEach(() => {
    try {
      frames?.run();
    } finally {
      frames?.restore();
      frames = undefined;
    }
  });

  const expanded = () =>
    expect(
      screen.queryByRole("navigation", { name: "Repository tabs" }),
    ).toBeNull();
  /** A button appended to the detail pane, for focus to move to. */
  function paneButton() {
    const main = document.querySelector("main");
    if (main === null) throw new Error("no detail pane");
    const button = document.createElement("button");
    main.append(button);
    return button;
  }

  /** Expands from the collapsed bar, runs `move` with a detail-pane button
   *  before any frame, fails the save, lets the rollback commit, then runs both
   *  hand-off frames. Returns the pane button. */
  async function expandThenFail(move: (inPane: HTMLButtonElement) => void) {
    mount({ position: "top", collapsed: true, repoTab: "tags" });
    const reject = rejectNextSave();
    act(() => toggle().focus());
    const held = holdFrames();
    frames = held;
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await waitFor(expanded);
    expect(held.count()).toBe(1);
    const inPane = paneButton();
    move(inPane);
    await reject();
    await waitFor(() =>
      expect(toggle()).toHaveAccessibleName("Expand sidebar"),
    );
    expect(held.count()).toBe(2);
    held.run();
    return inPane;
  }

  it("leaves focus a press moved into the detail pane", async () => {
    const inPane = await expandThenFail((button) => {
      fireEvent.pointerDown(button);
      act(() => button.focus());
    });
    expect(document.activeElement).toBe(inPane);
  });

  it("leaves focus a fresh key's move put in the detail pane", async () => {
    const inPane = await expandThenFail((button) => {
      fireEvent.keyDown(window, { key: "Tab" });
      act(() => button.focus());
    });
    expect(document.activeElement).toBe(inPane);
  });

  it("hands focus to the restored toggle after a press that left focus lost", async () => {
    await expandThenFail(() => {
      fireEvent.pointerDown(document.body);
      expect(document.activeElement).toBe(document.body);
    });
    expect(document.activeElement).toBe(toggle());
  });

  /** As `expandThenFail`, but the expansion's frame runs after the restore
   *  and before its commit: react-query's notifications are held from the
   *  rejection until `between` has run. `beforeReject`, `afterRestore` (before
   *  the first frame) and `between` (after it) each get the pane button, which
   *  is returned. */
  async function frameBeforeRollback(steps: {
    beforeReject?: (inPane: HTMLButtonElement) => void;
    afterRestore?: (inPane: HTMLButtonElement) => void;
    between?: (inPane: HTMLButtonElement) => void;
  }) {
    mount({ position: "top", collapsed: true, repoTab: "tags" });
    const reject = rejectNextSave();
    act(() => toggle().focus());
    const held = holdFrames();
    frames = held;
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await waitFor(expanded);
    expect(held.count()).toBe(1);
    const inPane = paneButton();
    steps.beforeReject?.(inPane);
    const notifies: (() => void)[] = [];
    notifyManager.setScheduler((cb) => {
      notifies.push(cb);
    });
    try {
      await reject();
      await waitFor(() =>
        expect(
          client.getQueryData<AppSettings>(settingsKeys.settings)
            ?.sidebarCollapsed,
        ).toBe(true),
      );
      // The cache holds the restore; the view still renders the expansion.
      expanded();
      expect(held.count()).toBe(1);
      steps.afterRestore?.(inPane);
      held.run();
      steps.between?.(inPane);
      await act(async () => {
        while (notifies.length > 0) notifies.shift()?.();
      });
    } finally {
      notifyManager.setScheduler(defaultScheduler);
    }
    await waitFor(() =>
      expect(toggle()).toHaveAccessibleName("Expand sidebar"),
    );
    expect(held.count()).toBe(1);
    held.run();
    return inPane;
  }

  it("leaves focus a press moved into the detail pane when the first frame lands before the rollback", async () => {
    const inPane = await frameBeforeRollback({
      beforeReject: (button) => {
        fireEvent.pointerDown(button);
        act(() => button.focus());
      },
      between: (button) => expect(document.activeElement).toBe(button),
    });
    expect(document.activeElement).toBe(inPane);
  });

  // The restore's hand-off inherits its predecessor's count, so a press after
  // the restore armed counts against the restore's claim, which then yields.
  it("leaves focus a press made after the restore moved into the detail pane", async () => {
    const inPane = await frameBeforeRollback({
      afterRestore: (button) => {
        fireEvent.pointerDown(button);
        act(() => button.focus());
      },
      between: (button) => expect(document.activeElement).toBe(button),
    });
    expect(document.activeElement).toBe(inPane);
  });

  it("hands focus to the toggle from both frames with no gesture when the first lands before the rollback", async () => {
    await frameBeforeRollback({
      between: (button) => {
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: "Collapse sidebar" }),
        );
        // A programmatic move, no gesture: the restored toggle still wins.
        act(() => button.focus());
      },
    });
    expect(document.activeElement).toBe(toggle());
  });

  // The restore takes the count of the hand-off it restores (its frame still
  // pending at the arm, or the one that landed), never a count of its own, so
  // a press after the first frame landed still counts against its claim.
  it.each([
    [
      "a press",
      (button: HTMLButtonElement) => {
        fireEvent.pointerDown(button);
        act(() => button.focus());
      },
    ],
    [
      "a fresh key",
      (button: HTMLButtonElement) => {
        fireEvent.keyDown(window, { key: "Tab" });
        act(() => button.focus());
      },
    ],
  ])(
    "leaves focus %s made after the first frame landed before the rollback",
    async (_what, move) => {
      const inPane = await frameBeforeRollback({
        between: (button) => {
          expect(document.activeElement).toBe(
            screen.getByRole("button", { name: "Collapse sidebar" }),
          );
          move(button);
        },
      });
      expect(document.activeElement).toBe(inPane);
    },
  );

  // With nothing pending, the restore counts from the hand-off that landed, so
  // a press made after that landing still counts against the restore's claim.
  it("leaves focus moved out of the sidebar after a press that followed the landed expand", async () => {
    mount({ position: "top", collapsed: true, repoTab: "tags" });
    const reject = rejectNextSave();
    act(() => toggle().focus());
    const held = holdFrames();
    frames = held;
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await waitFor(expanded);
    held.run();
    const rowToggle = screen.getByRole("button", { name: "Collapse sidebar" });
    expect(document.activeElement).toBe(rowToggle);
    fireEvent.pointerDown(rowToggle);
    await reject();
    await waitFor(() =>
      expect(toggle()).toHaveAccessibleName("Expand sidebar"),
    );
    expect(held.count()).toBe(1);
    const inPane = paneButton();
    act(() => inPane.focus());
    held.run();
    expect(document.activeElement).toBe(inPane);
  });

  it("stands a replaced frame down", async () => {
    mount({ position: "top", collapsed: true, repoTab: "tags" });
    const reject = rejectNextSave();
    act(() => toggle().focus());
    const held = holdFrames();
    frames = held;
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await waitFor(expanded);
    expect(held.count()).toBe(1);
    await reject();
    await waitFor(() =>
      expect(toggle()).toHaveAccessibleName("Expand sidebar"),
    );
    expect(held.count()).toBe(2);
    const inPane = paneButton();
    act(() => inPane.focus());
    held.runOldest();
    expect(document.activeElement).toBe(inPane);
    expect(held.count()).toBe(1);
    held.run();
    expect(document.activeElement).toBe(toggle());
  });

  // The second toggle's press is a gesture of the first hand-off, not a move
  // away from the toggle.
  it("starts a second toggle's hand-off with no gesture", async () => {
    mount({ position: "top", repoTab: "tags" });
    act(() => screen.getByRole("button", { name: "Collapse sidebar" }).focus());
    const held = holdFrames();
    frames = held;
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await waitFor(() =>
      expect(toggle()).toHaveAccessibleName("Expand sidebar"),
    );
    expect(held.count()).toBe(1);
    const inPane = paneButton();
    act(() => inPane.focus());
    const expand = toggle();
    fireEvent.pointerDown(expand);
    fireEvent.click(expand);
    await waitFor(expanded);
    expect(held.count()).toBe(2);
    held.run();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Collapse sidebar" }),
    );
  });
});

// Under Side a strip press that expands arms no hand-off of its own, and its
// commit takes no record, so a collapse's frame still pending keeps running.
describe("a bar press over a pending collapse under Side", () => {
  let frames: ReturnType<typeof holdFrames> | undefined;
  afterEach(() => {
    try {
      frames?.run();
    } finally {
      frames?.restore();
      frames = undefined;
    }
  });

  /** Collapses from a button inside the panels box with frames held, then
   *  runs `press` on the Tags bar button and waits for the expanded sidebar. */
  async function pressOverCollapse(press: (tags: HTMLElement) => void) {
    mount({ position: "side" });
    const panels = document.getElementById(
      toggle().getAttribute("aria-controls") ?? "",
    );
    const inside = document.createElement("button");
    panels?.append(inside);
    act(() => inside.focus());
    const held = holdFrames();
    frames = held;
    act(() => {
      dispatchAction("toggle-sidebar");
    });
    await waitFor(() =>
      expect(toggle()).toHaveAccessibleName("Expand sidebar"),
    );
    expect(held.count()).toBe(1);
    const tags = barButton("tags");
    press(tags);
    await waitFor(() =>
      expect(toggle()).toHaveAccessibleName("Collapse sidebar"),
    );
    expect(held.count()).toBe(1);
    held.run();
    return tags;
  }

  it("leaves focus on the pressed tab", async () => {
    const tags = await pressOverCollapse((button) => {
      fireEvent.pointerDown(button);
      act(() => button.focus());
      fireEvent.click(button);
    });
    expect(document.activeElement).toBe(tags);
  });

  // The click assistive technology sends comes with no pointer or key event.
  it("hands focus to the toggle after a click with no press", async () => {
    await pressOverCollapse((button) => {
      fireEvent.click(button);
    });
    expect(document.activeElement).toBe(toggle());
  });
});

// Collapse and expand hand focus to the toggle, so an Enter held from the press
// that moved it there arrives as a repeat.
describe.each([
  ["the row", "top" as const],
  ["the bar", "side" as const],
])("the sidebar toggle in %s", (_where, position) => {
  it("ignores a held Enter; a fresh Enter and a click still toggle", async () => {
    const { user } = mount({ position, repoTab: "changes" });
    const collapse = screen.getByRole("button", { name: "Collapse sidebar" });
    act(() => collapse.focus());
    const held = fireEvent.keyDown(collapse, { key: "Enter", repeat: true });
    expect(held).toBe(false);
    expect(saves()).toEqual([]);
    await user.keyboard("{Enter}");
    expect(saves()).toEqual([{ sidebarCollapsed: true }]);
    await user.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(saves()).toEqual([
      { sidebarCollapsed: true },
      { sidebarCollapsed: false },
    ]);
  });
});

describe("a resize of the bar", () => {
  const observed: {
    target: Element;
    notify: () => void;
    disconnected: () => boolean;
  }[] = [];
  beforeEach(() => {
    observed.length = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        cb: ResizeObserverCallback;
        off = false;
        constructor(cb: ResizeObserverCallback) {
          this.cb = cb;
        }
        observe(target: Element) {
          observed.push({
            target,
            notify: () => this.cb([], this as unknown as ResizeObserver),
            disconnected: () => this.off,
          });
        }
        unobserve = () => undefined;
        disconnect = () => {
          this.off = true;
        };
      },
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const resizeBar = () =>
    act(() => {
      for (const o of observed) if (o.target === bar()) o.notify();
    });

  it("brings the focused tab button back into view", () => {
    mount({ position: "side", repoTab: "changes" });
    act(() => barButton("insights").focus());
    scrollIntoView.mockClear();
    resizeBar();
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      block: "nearest",
    });
    expect(scrollIntoView.mock.contexts).toHaveLength(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(barButton("insights"));
  });

  it("disconnects the bar's observer when the bar leaves", async () => {
    mount({ position: "side", repoTab: "changes" });
    const nav = bar();
    const own = observed.filter((o) => o.target === nav);
    expect(own).toHaveLength(1);
    expect(own[0].disconnected()).toBe(false);
    // Open under Top, the bar is not drawn.
    await patchSettings({ sidebarTabPosition: "top" });
    expect(
      screen.queryByRole("navigation", { name: "Repository tabs" }),
    ).toBeNull();
    expect(own[0].disconnected()).toBe(true);
  });

  it("brings the open tab back into view with focus outside the bar or on its toggle", () => {
    mount({ position: "side", repoTab: "insights" });
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => outside.focus());
    scrollIntoView.mockClear();
    resizeBar();
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      block: "nearest",
    });
    expect(scrollIntoView.mock.contexts).toHaveLength(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(barButton("insights"));
    act(() => toggle().focus());
    scrollIntoView.mockClear();
    resizeBar();
    expect(scrollIntoView.mock.contexts).toHaveLength(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(barButton("insights"));
    outside.remove();
  });

  // Tells the two predicates apart: the tab attribute alone is not enough.
  it("reveals the open tab, not a focused tab-attributed element outside the bar", () => {
    mount({ position: "side", repoTab: "changes" });
    const stray = document.createElement("button");
    stray.setAttribute("data-rail-tab", "insights");
    document.body.append(stray);
    act(() => stray.focus());
    scrollIntoView.mockClear();
    resizeBar();
    expect(scrollIntoView.mock.contexts).toHaveLength(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(barButton("changes"));
    stray.remove();
  });

  it("reveals the tab a switch from outside the bar opened, not the mount's", () => {
    mount({ position: "side", repoTab: "changes" });
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => outside.focus());
    act(() => dispatchAction(sidebarTabDef("insights").action));
    expect(useUiStore.getState().repoTab).toBe("insights");
    scrollIntoView.mockClear();
    resizeBar();
    expect(scrollIntoView.mock.contexts).toHaveLength(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(barButton("insights"));
    outside.remove();
  });

  it("scrolls nothing on a scroll event alone", () => {
    mount({ position: "side", repoTab: "changes" });
    act(() => barButton("insights").focus());
    scrollIntoView.mockClear();
    const scroller = barButton("insights").closest(".overflow-y-auto");
    if (scroller === null) throw new Error("no scroll area");
    fireEvent.scroll(scroller);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe("the open tab's reveal", () => {
  it.each([
    ["Side, open", { position: "side" as const }],
    ["Top, collapsed", { position: "top" as const, collapsed: true }],
    ["Side, collapsed", { position: "side" as const, collapsed: true }],
  ])("brings the open tab into view as the bar mounts (%s)", (_n, layout) => {
    scrollIntoView.mockClear();
    mount({ ...layout, repoTab: "insights" });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(scrollIntoView.mock.contexts).toHaveLength(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(barButton("insights"));
    expect(document.activeElement).toBe(document.body);
  });

  it("brings the open tab into view when a shortcut switches tabs from outside the bar", () => {
    mount({ position: "side", repoTab: "changes" });
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => outside.focus());
    scrollIntoView.mockClear();
    act(() => dispatchAction(sidebarTabDef("insights").action));
    expect(useUiStore.getState().repoTab).toBe("insights");
    expect(scrollIntoView.mock.contexts).toHaveLength(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(barButton("insights"));
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("brings the open tab's new button into view when a pin change moves it", async () => {
    mount({ position: "side", repoTab: "tags" });
    const before = barButton("tags");
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => outside.focus());
    scrollIntoView.mockClear();
    await patchSettings({ sidebarTabs: ["changes", "tags", "pulls"] });
    expect(groupTabs("Pinned")).toEqual(["changes", "tags", "pulls"]);
    const after = barButton("tags");
    expect(after).not.toBe(before);
    expect(scrollIntoView.mock.contexts).toHaveLength(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(after);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("leaves the bar's scroll alone while another tab button holds focus", () => {
    mount({ position: "side", repoTab: "changes" });
    act(() => barButton("tags").focus());
    scrollIntoView.mockClear();
    act(() => dispatchAction(sidebarTabDef("insights").action));
    expect(useUiStore.getState().repoTab).toBe("insights");
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(barButton("tags"));
  });

  // The click focuses without a scroll; the switch it makes adds none.
  it("scrolls nothing when a click opens a tab", async () => {
    const { user } = mount({ position: "side", repoTab: "changes" });
    scrollIntoView.mockClear();
    await user.click(barButton("insights"));
    expect(useUiStore.getState().repoTab).toBe("insights");
    expect(document.activeElement).toBe(barButton("insights"));
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("never scrolls the open tab back over an arrow move", async () => {
    const { user } = mount({ position: "side", repoTab: "changes" });
    act(() => barButton("changes").focus());
    scrollIntoView.mockClear();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(barButton("pulls"));
    expect(scrollIntoView.mock.contexts).not.toContain(barButton("changes"));
  });
});

describe("hiding the open tab under Side", () => {
  it("lands focus on the tab the view moves to, marked open", async () => {
    mount({ position: "side", repoTab: "agent", pushes: true });
    act(() => barButton("agent").focus());
    await patchSettings({ hideAi: true });
    expect(drawn()).not.toContain("agent");
    expect(document.activeElement).toBe(barButton("changes"));
    expect(currentTabs()).toEqual(["changes"]);
    expect(useUiStore.getState().repoTab).toBe("changes");
  });

  it("lands on the stand-in in its group when it isn't the first shown pin", async () => {
    const tabs: SidebarTabs = ["agent", "tags", "issues"];
    const standIn = shownSidebarTabs(tabs, hiddenSidebarTabs(false))[0];
    expect(standIn).toBe("changes");
    mount({ position: "side", repoTab: "agent", tabs, pushes: true });
    act(() => barButton("agent").focus());
    await patchSettings({ hideAi: true });
    expect(groupTabs("Pinned")).toEqual(["tags", "issues"]);
    expect(groupTabs("Repository")).toContain(standIn);
    expect(document.activeElement).toBe(barButton(standIn));
    expect(currentTabs()).toEqual([standIn]);
    expect(useUiStore.getState().repoTab).toBe(standIn);
  });

  // Without the store pushes the render before the store moves stays on
  // screen: the bar marks Tasks open, so it draws no running dot there.
  it("draws no running dot on a replacement Tasks the bar marks open", () => {
    setRunning(true);
    mount({
      position: "side",
      repoTab: "agent",
      tabs: ["tasks", "agent", "issues"],
      ai: false,
    });
    expect(useUiStore.getState().repoTab).toBe("agent");
    expect(currentTabs()).toEqual(["tasks"]);
    expect(hasDot(barButton("tasks"))).toBe(false);
  });
});

describe("a position flip under focus", () => {
  it("lands on the bar's open tab when the row leaves (Top to Side)", async () => {
    mount({ position: "top", repoTab: "history" });
    act(() => screen.getByRole("tab", { name: "Changes" }).focus());
    await patchSettings({ sidebarTabPosition: "side" });
    expect(document.activeElement).toBe(barButton("history"));
  });

  // The row is a roving composite: the landed trigger must hold its one tab
  // stop, and its arrows move focus without opening a tab.
  it("lands on the row's trigger for the open tab when the bar leaves", async () => {
    const { user } = mount({ position: "side", repoTab: "history" });
    act(() => barButton("tags").focus());
    await patchSettings({ sidebarTabPosition: "top" });
    const history = rowTab("History");
    expect(document.activeElement).toBe(history);
    expect(rowStops()).toEqual([history]);
    await user.tab();
    expect(document.activeElement).not.toBe(history);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(history);
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(rowTab("Changes"));
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(document.activeElement).toBe(rowTab("PRs"));
    expect(rowStops()).toEqual([rowTab("PRs")]);
    expect(useUiStore.getState().repoTab).toBe("history");
  });

  it("lands on More when the open tab is outside the row", async () => {
    mount({ position: "side", repoTab: "tags" });
    act(() => barButton("tags").focus());
    await patchSettings({ sidebarTabPosition: "top" });
    expect(document.activeElement).toHaveAccessibleName("Tags, more tabs");
  });

  // The flip lands focus on More, and the Enter that flipped (a rebound
  // shortcut) can still be held: its repeats arrive there.
  it("ignores a held Enter on the landed More; a fresh Enter opens it", async () => {
    const { user } = mount({ position: "side", repoTab: "tags" });
    act(() => barButton("tags").focus());
    await patchSettings({ sidebarTabPosition: "top" });
    const more = document.activeElement as HTMLElement;
    expect(more).toHaveAccessibleName("Tags, more tabs");
    for (let i = 0; i < 2; i++) {
      const target = document.activeElement as HTMLElement;
      const unprevented = fireEvent.keyDown(target, {
        key: "Enter",
        repeat: true,
      });
      // A browser activates a button on an Enter keydown left unprevented.
      if (unprevented) fireEvent.click(target);
      expect(unprevented, `repeat ${i}`).toBe(false);
    }
    expect(screen.queryByRole("menu")).toBeNull();
    expect(useUiStore.getState().repoTab).toBe("tags");
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  // Inside the row's composite, Base UI clicks More on a Space keydown itself.
  it("ignores a held Space on the landed More; a fresh Space opens it", async () => {
    const { user } = mount({ position: "side", repoTab: "tags" });
    act(() => barButton("tags").focus());
    await patchSettings({ sidebarTabPosition: "top" });
    const more = document.activeElement as HTMLElement;
    expect(more).toHaveAccessibleName("Tags, more tabs");
    // Checked per repeat: a second click would close what the first opened.
    for (let i = 0; i < 3; i++) {
      fireEvent.keyDown(more, { key: " ", repeat: true });
      expect(more, `repeat ${i}`).not.toHaveAttribute("aria-expanded", "true");
    }
    fireEvent.keyUp(more, { key: " " });
    await frame();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(useUiStore.getState().repoTab).toBe("tags");
    await user.keyboard(" ");
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it.each([
    ["top", "side"],
    ["side", "top"],
  ] as const)(
    "takes no focus on a mount under %s, only on a flip",
    async (from, to) => {
      mount({ position: from, repoTab: "history" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(document.body);
      await patchSettings({ sidebarTabPosition: to });
      expect(document.activeElement).not.toBe(document.body);
    },
  );

  // A mutation observer's callback runs after the flip's commit and before
  // the landing, the window in which the user can move focus.
  it("leaves focus the user moved before the landing", async () => {
    mount({ position: "side", repoTab: "history" });
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => barButton("tags").focus());
    const observer = new MutationObserver(() => {
      observer.disconnect();
      outside.focus();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await patchSettings({ sidebarTabPosition: "top" });
      expect(rowTab("History")).toBeInTheDocument();
      expect(document.activeElement).toBe(outside);
    } finally {
      observer.disconnect();
      outside.remove();
    }
  });

  // More is no composite item, so landing on it leaves the row's stop where
  // a fresh mount puts it.
  it("keeps the row's default stop when landing on More", async () => {
    const { user } = mount({ position: "side", repoTab: "tags" });
    act(() => barButton("tags").focus());
    await patchSettings({ sidebarTabPosition: "top" });
    expect(document.activeElement).toHaveAccessibleName("Tags, more tabs");
    expect(rowStops()).toEqual([rowTab("Changes")]);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(rowTab("Changes"));
  });

  // The row stays mounted in the hidden panels box; the expand shows it and
  // mounts its toggle, which is no composite item and takes focus after the
  // row is shown, so the row keeps its existing stop on the open tab.
  it("keeps the open tab's stop when an expand hands focus to the row's toggle", async () => {
    const { user } = mount({
      position: "top",
      collapsed: true,
      repoTab: "history",
    });
    act(() => toggle().focus());
    await user.keyboard("{Enter}");
    await frame();
    const rowToggle = screen.getByRole("button", { name: "Collapse sidebar" });
    expect(document.activeElement).toBe(rowToggle);
    expect(rowToggle.closest('[role="tablist"]')).not.toBeNull();
    expect(rowStops()).toEqual([rowTab("History")]);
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

  // Tags is outside the chosen three, so the hidden row's More (which names
  // the open tab under Top) can't be where focus lands.
  it.each([
    ["top", "side"],
    ["side", "top"],
  ] as const)(
    "lands on the bar's open tab from <body> while collapsed (%s to %s)",
    async (from, to) => {
      mount({ position: from, collapsed: true, repoTab: "tags" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(document.body);
      await patchSettings({ sidebarTabPosition: to });
      expect(document.activeElement).toBe(barButton("tags"));
    },
  );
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
