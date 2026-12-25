import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
import { ActivityDock } from "@/features/activity/ActivityDock";
import {
  OPEN_IN_NEW_TAB,
  OPEN_IN_NEW_TAB_HELD,
} from "@/features/repo-tabs/strings";
import { NEW_TAB_DEPARTURE } from "@/features/repo-tabs/use-tab-open";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import {
  TASK_STOP_LABEL,
  TASK_STOP_REASON,
} from "@/features/terminal/task-stop-copy";
import { openAutomationResult } from "@/lib/automations/results";
import { forgeStatus, gitRemotes, validateRepo } from "@/lib/git/api";
import type { ForgeStatus, RepoInfo } from "@/lib/git/types";
import { emitNotification } from "@/lib/notifications/emit";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";
import type { TaskDef } from "@/lib/scripts/types";
import {
  loadSettings,
  type NotificationOutcome,
  type NotificationSource,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetNavHistoryForTests } from "@/lib/stores/nav-history";
import {
  clearAllNotifications,
  clearNotification,
  type NotificationKind,
  type NotificationTarget,
  useNotifications,
} from "@/lib/stores/notifications";
import type { ReviewTask } from "@/lib/stores/reviews";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

type AddOutcome = RepoTabEntry | "late" | "failed";

// The keep-then-add is mocked: its own behaviour is pinned with the real tab
// store in repo-tab-open.test.tsx. A mocked add never raises the real busy
// counter, so both busy reads are mocked beside it.
const nt = vi.hoisted(() => ({
  keep: vi.fn<(repo: { path: string; name: string }) => Promise<AddOutcome>>(),
  busy: false,
  reviews: [] as ReviewTask[],
  clears: [] as { id: string; menuShown: boolean }[],
  // While set, every menu's close-settle wait is this promise.
  closeHeld: null as Promise<void> | null,
  /** Called as anything claims an open. */
  claimed: vi.fn(),
}));
vi.mock("@/features/repository/publish-confirm", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/repository/publish-confirm")
    >();
  return {
    ...actual,
    useCloseSettled: (open: boolean) => {
      const real = actual.useCloseSettled(open);
      const held = nt.closeHeld;
      return held === null ? real : { ...real, waitClosed: () => held };
    },
  };
});
vi.mock("@/features/repo-tabs/use-tab-open", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repo-tabs/use-tab-open")
  >()),
  keepThenAddTab: (repo: { path: string; name: string }) => nt.keep(repo),
  newTabAddBusy: () => nt.busy,
  useNewTabAddBusy: () => nt.busy,
}));
// The dock suites' mock set: git reads, settings and plugin stores, and the
// dock's open claim (a call-through spy) without the app's repo-shell warm-up.
// Its store reads the disk as soon as it loads.
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: () => undefined }) },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitRemotes: vi.fn(),
  pathIsDir: vi.fn(async () => false),
  repoOriginPath: vi.fn(async () => ({ path: "up/one", provider: "github" })),
  validateRepo: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: vi.fn(async (path: string) => path),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => {
  const store = {
    get: async () => undefined,
    set: async () => undefined,
    save: async () => undefined,
  };
  return {
    ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
    memoizedStoreLoader: () => async () => store,
  };
});
vi.mock("@/lib/automations/results", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automations/results")>()),
  openAutomationResult: vi.fn(),
}));
vi.mock("@/features/repository/useOpenRepoByPath", async () => {
  const { createOpenClaims } = await import(
    "@/features/repository/open-claims"
  );
  const { useUiStore: store } = await import("@/lib/stores/ui");
  const claims = createOpenClaims(() => store.getState().interactionEpoch);
  return {
    claimRepoOpen: () => {
      nt.claimed();
      return claims.claim();
    },
    repoOpenWatermark: claims.watermark,
    reserveRepoOpenOrder: () => {
      const place = claims.reserveOrder();
      return {
        ...place,
        claim: () => {
          nt.claimed();
          return place.claim();
        },
      };
    },
  };
});
vi.mock("@/features/terminal/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/terminal/sessions")>()),
  startTerminalSession: vi.fn(() => true),
  attachTerminalSession: vi.fn(() => () => undefined),
  stopTerminalSession: vi.fn(async () => ({ ok: true })),
  disposeTerminalSession: vi.fn(async () => undefined),
  disposeTerminalSessionsUnder: vi.fn(async () => undefined),
  requestTerminalFocus: vi.fn(),
}));
// A call-through record of each single-row clear and whether a menu was still
// in the document at that moment: the menu's Clear must run after its close.
vi.mock("@/lib/stores/notifications", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/stores/notifications")>();
  return {
    ...actual,
    clearNotification: (id: string) => {
      nt.clears.push({
        id,
        menuShown: document.querySelector('[role="menu"]') !== null,
      });
      actual.clearNotification(id);
    },
  };
});
vi.mock("@/lib/stores/reviews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/reviews")>()),
  useReviewTasks: () => nt.reviews,
  cancelReview: vi.fn(),
}));

const REPO = "C:/repos/alpha";
const OTHER = "C:/repos/beta";
const st = () => useUiStore.getState();
const NAVS = ["openPr", "openRun", "openAgentTab", "openRepoView"] as const;
type Nav = (typeof NAVS)[number];
let navs: Record<Nav, ReturnType<typeof vi.fn>>;

const ROUTE: Partial<
  Record<
    NotificationKind,
    { source: NotificationSource; outcome?: NotificationOutcome }
  >
> = {
  "pr-opened": { source: "prActivity" },
  "ci-run": { source: "actionRuns", outcome: "success" },
  "agent-done": { source: "agents" },
  "checks-passed": { source: "prChecks", outcome: "success" },
  "checks-failed": { source: "prChecks", outcome: "failure" },
  "review-posted": { source: "reviews" },
};

interface RowSpec {
  kind: NotificationKind;
  title: string;
  target?: NotificationTarget;
  repoPath?: string;
  action?: { label: string; run: () => void };
  detail?: boolean;
}

let seq = 0;
function makeRun(name: string, folder: string, repoName: string): ActiveRun {
  seq++;
  const task: TaskDef = {
    id: `t${seq}`,
    name,
    description: "",
    interpreter: "bash",
    source: { kind: "inline", body: "echo hi" },
    args: "",
    argDocs: [],
    confirmBeforeRun: false,
    scope: "global",
    runConfirmedIn: [],
  };
  return {
    task,
    args: "",
    token: seq,
    status: "running",
    code: null,
    folder,
    repoName,
    startedAt: 0,
    seen: true,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The keep-then-add answers what the case resolves it with. */
function pendingAdd() {
  const d = deferred<AddOutcome>();
  nt.keep.mockImplementation(() => d.promise);
  return d;
}

const tabOf = (path: string, name: string): RepoTabEntry => ({
  identity: path,
  path,
  name,
});

function emitRow(row: RowSpec) {
  const route = ROUTE[row.kind];
  if (!route) throw new Error(`no source routed for ${row.kind}`);
  emitNotification({
    ...route,
    row: {
      kind: row.kind,
      tone: "info",
      title: row.title,
      subtitle: row.detail ? "short" : undefined,
      detail: row.detail ? "the long detail" : undefined,
      repoPath: row.repoPath ?? OTHER,
      repoName: row.repoPath === REPO ? "alpha" : "beta",
      target: row.target,
      action: row.action,
    },
  } as Parameters<typeof emitNotification>[0]);
}

/** Alpha open on History; the dock open over these notification rows and task
 *  runs. Every navigator is a spy, so no jump lands. */
async function mountDock(
  rows: RowSpec[],
  runs: ActiveRun[] = [],
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  await act(async () => {
    st().openRepo({ root: REPO, name: "alpha" });
    st().setRepoTab("history");
    navs = Object.fromEntries(NAVS.map((n) => [n, vi.fn()])) as Record<
      Nav,
      ReturnType<typeof vi.fn>
    >;
    useUiStore.setState(
      navs as unknown as Parameters<typeof useUiStore.setState>[0],
    );
    useTaskRunStore.setState({
      runs: Object.fromEntries(runs.map((r) => [taskFolderKey(r.folder), r])),
    });
    for (const row of rows) emitRow(row);
    st().setActivityOpen(true);
    await new Promise((r) => setTimeout(r, 0));
  });
  const view = render(
    <QueryClientProvider client={client}>
      <ActivityDock />
    </QueryClientProvider>,
  );
  // The popover's own opening focus lands a little later; a focus case that
  // started before it would read that landing as its own.
  await waitFor(() =>
    expect(
      document
        .querySelector('[data-slot="popover-content"]')
        ?.contains(document.activeElement),
    ).toBe(true),
  );
  return view;
}

const notifRow = (title: string) =>
  screen.findByRole("button", { name: new RegExp(`^${title}`) });
const taskRow = (name: string) =>
  screen.findByRole("button", { name: new RegExp(`^Open “${name}” in`) });
/** The list `<div>` a row's button sits in (button, its flex line, the row). */
const listOf = (button: HTMLElement) => {
  const list = button.parentElement?.parentElement?.parentElement;
  if (!list) throw new Error("no list");
  return list;
};

/** A middle press, release and auxclick on `el`; answers whether the press was
 *  default-prevented. */
function middleClick(el: Element, button = 1): boolean {
  const down = new MouseEvent("mousedown", {
    bubbles: true,
    cancelable: true,
    button,
    buttons: button === 1 ? 4 : 2,
  });
  act(() => {
    el.dispatchEvent(down);
    el.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, cancelable: true, button }),
    );
    el.dispatchEvent(
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button }),
    );
  });
  return down.defaultPrevented;
}

function middlePress(el: Element, button = 1): boolean {
  const down = new MouseEvent("mousedown", {
    bubbles: true,
    cancelable: true,
    button,
  });
  act(() => {
    el.dispatchEvent(down);
  });
  return down.defaultPrevented;
}

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

/** A navigator argument without its closures and its capture. */
const plainArgs = (arg: unknown) =>
  Object.fromEntries(
    Object.entries(arg as Record<string, unknown>).filter(
      ([k, v]) => typeof v !== "function" && k !== "departure" && k !== "place",
    ),
  );

beforeEach(() => {
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetNavHistoryForTests();
    clearAllNotifications();
    useTaskRunStore.setState(useTaskRunStore.getInitialState(), true);
  });
  nt.keep.mockReset();
  nt.keep.mockImplementation(() => new Promise<AddOutcome>(() => undefined));
  nt.busy = false;
  nt.reviews = [];
  nt.clears = [];
  nt.closeHeld = null;
  nt.claimed.mockClear();
  vi.mocked(openAutomationResult).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(validateRepo).mockReset();
  vi.mocked(validateRepo).mockImplementation(
    async (path: string) =>
      ({ root: path, name: path.split("/").pop() }) as RepoInfo,
  );
});

afterEach(() => {
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    clearAllNotifications();
    useTaskRunStore.setState(useTaskRunStore.getInitialState(), true);
  });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const TYPES = [
  ["pr", "pr-opened", { type: "pr", kind: "remote", ref: "7" }, "openPr"],
  ["run", "ci-run", { type: "run", runId: 42 }, "openRun"],
  ["agent", "agent-done", { type: "agent" }, "openAgentTab"],
  ["repo", "checks-passed", { type: "repo", tab: "issues" }, "openRepoView"],
] as const;

describe("N2: a middle-click jumps to a notification's target in its own tab", () => {
  it.each(TYPES)("%s", async (_n, kind, target, nav) => {
    await mountDock([
      { kind, title: "the beta event", target: target as NotificationTarget },
    ]);
    const add = pendingAdd();
    middleClick(await notifRow("the beta event"));
    expect(st().activityOpen).toBe(false);
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    expect(nt.keep).toHaveBeenCalledWith({ path: OTHER, name: "beta" });
    await flush();
    expect(navs[nav]).not.toHaveBeenCalled();
    await act(async () => add.resolve(tabOf(OTHER, "beta")));
    await waitFor(() => expect(navs[nav]).toHaveBeenCalledTimes(1));
    const jump = navs[nav].mock.calls[0][0] as {
      repoPath: string;
      departure: unknown;
    };
    expect(jump.departure).toBe(NEW_TAB_DEPARTURE);
    expect(jump.repoPath).toBe(nt.keep.mock.calls[0][0].path);
    // The plain click on the same row: the same navigator and arguments.
    act(() => st().setActivityOpen(true));
    fireEvent.click(await notifRow("the beta event"));
    await waitFor(() => expect(navs[nav]).toHaveBeenCalledTimes(2));
    const plain = navs[nav].mock.calls[1][0] as { departure: unknown };
    expect(plain.departure).not.toBe(NEW_TAB_DEPARTURE);
    expect(plainArgs(jump)).toEqual(plainArgs(plain));
    expect(nt.keep).toHaveBeenCalledTimes(1);
  });

  it("a task row", async () => {
    await mountDock([], [makeRun("build", OTHER, "beta")]);
    const add = pendingAdd();
    middleClick(await taskRow("build"));
    expect(st().activityOpen).toBe(false);
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    expect(nt.keep).toHaveBeenCalledWith({ path: OTHER, name: "beta" });
    await flush();
    expect(navs.openRepoView).not.toHaveBeenCalled();
    await act(async () => add.resolve(tabOf(OTHER, "beta")));
    await waitFor(() => expect(navs.openRepoView).toHaveBeenCalledTimes(1));
    const jump = navs.openRepoView.mock.calls[0][0] as {
      repoPath: string;
      departure: unknown;
    };
    expect(jump.departure).toBe(NEW_TAB_DEPARTURE);
    expect(jump.repoPath).toBe(nt.keep.mock.calls[0][0].path);
    act(() => st().setActivityOpen(true));
    fireEvent.click(await taskRow("build"));
    await waitFor(() => expect(navs.openRepoView).toHaveBeenCalledTimes(2));
    const plain = navs.openRepoView.mock.calls[1][0] as { departure: unknown };
    expect(plain.departure).not.toBe(NEW_TAB_DEPARTURE);
    expect(plainArgs(jump)).toEqual(plainArgs(plain));
  });
});

describe("N4: a late or failed add opens nothing", () => {
  it.each(["late", "failed"] as const)("notification, %s", async (outcome) => {
    await mountDock([
      { kind: "pr-opened", title: "the beta event", target: TYPES[0][2] },
    ]);
    const add = pendingAdd();
    middleClick(await notifRow("the beta event"));
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    await act(async () => add.resolve(outcome));
    await flush();
    for (const nav of NAVS) expect(navs[nav]).not.toHaveBeenCalled();
  });

  it.each(["late", "failed"] as const)("task row, %s", async (outcome) => {
    await mountDock([], [makeRun("build", OTHER, "beta")]);
    const add = pendingAdd();
    middleClick(await taskRow("build"));
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    await act(async () => add.resolve(outcome));
    await flush();
    expect(navs.openRepoView).not.toHaveBeenCalled();
  });
});

describe("a refused jump adds no tab", () => {
  it("an upstream pull request whose checkout lost its upstream remote", async () => {
    vi.mocked(gitRemotes).mockResolvedValueOnce(["origin"]);
    vi.mocked(forgeStatus).mockResolvedValueOnce({
      provider: "github",
      authenticated: true,
    } as ForgeStatus);
    await mountDock([
      {
        kind: "pr-opened",
        title: "the beta event",
        target: { type: "pr", kind: "remote", ref: "7", lens: "upstream" },
      },
    ]);
    middleClick(await notifRow("the beta event"));
    await waitFor(() => expect(gitRemotes).toHaveBeenCalledWith(OTHER));
    await flush();
    expect(nt.keep).not.toHaveBeenCalled();
    for (const nav of NAVS) expect(navs[nav]).not.toHaveBeenCalled();
  });

  it("an AI notification whose features were hidden during its folder check", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await mountDock(
      [{ kind: "agent-done", title: "the agent", target: TYPES[2][2] }],
      [],
      client,
    );
    const check = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => check.promise);
    middleClick(await notifRow("the agent"));
    act(() => {
      client.setQueryData(settingsKeys.settings, {
        ...structuredClone(DEFAULT_SETTINGS),
        hideAi: true,
      });
    });
    await act(async () =>
      check.resolve({ root: OTHER, name: "beta" } as RepoInfo),
    );
    await flush();
    expect(nt.keep).not.toHaveBeenCalled();
    expect(navs.openAgentTab).not.toHaveBeenCalled();
  });
});

describe("a dialog opened while a middle-click resolves", () => {
  it.each(TYPES)("%s: no tab is added", async (_n, kind, target) => {
    const info = vi.spyOn(toast, "info");
    await mountDock([
      { kind, title: "the beta event", target: target as NotificationTarget },
    ]);
    const check = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => check.promise);
    middleClick(await notifRow("the beta event"));
    const modal = document.createElement("div");
    modal.setAttribute("data-slot", "dialog-content");
    modal.setAttribute("data-open", "");
    document.body.append(modal);
    await act(async () =>
      check.resolve({ root: OTHER, name: "beta" } as RepoInfo),
    );
    await flush();
    modal.remove();
    expect(nt.keep).not.toHaveBeenCalled();
    for (const nav of NAVS) expect(navs[nav]).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([
      [
        "A dialog is open, so the notification wasn't opened. Close the dialog, then open it from the bell.",
      ],
    ]);
    info.mockRestore();
  });
});

describe("N5: a newer open inside the add retires the jump", () => {
  it("notification", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the beta event", target: TYPES[0][2] },
    ]);
    const add = pendingAdd();
    middleClick(await notifRow("the beta event"));
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    act(() => {
      claimRepoOpen();
    });
    await act(async () => add.resolve(tabOf(OTHER, "beta")));
    await flush();
    expect(navs.openPr).not.toHaveBeenCalled();
  });

  it("task row", async () => {
    await mountDock([], [makeRun("build", OTHER, "beta")]);
    const add = pendingAdd();
    middleClick(await taskRow("build"));
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    act(() => {
      claimRepoOpen();
    });
    await act(async () => add.resolve(tabOf(OTHER, "beta")));
    await flush();
    expect(navs.openRepoView).not.toHaveBeenCalled();
  });
});

describe("N12: a target on screen whose add is late or failed opens nothing", () => {
  it.each(["late", "failed"] as const)("notification, %s", async (outcome) => {
    await mountDock([
      {
        kind: "pr-opened",
        title: "the alpha event",
        target: TYPES[0][2],
        repoPath: REPO,
      },
    ]);
    const add = pendingAdd();
    middleClick(await notifRow("the alpha event"));
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    expect(nt.keep).toHaveBeenCalledWith({ path: REPO, name: "alpha" });
    await act(async () => add.resolve(outcome));
    await flush();
    for (const nav of NAVS) expect(navs[nav]).not.toHaveBeenCalled();
    expect(st().repoPath).toBe(REPO);
    expect(st().repoTab).toBe("history");
  });

  it.each(["late", "failed"] as const)("task row, %s", async (outcome) => {
    await mountDock([], [makeRun("build", REPO, "alpha")]);
    const add = pendingAdd();
    middleClick(await taskRow("build"));
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    expect(nt.keep).toHaveBeenCalledWith({ path: REPO, name: "alpha" });
    await act(async () => add.resolve(outcome));
    await flush();
    expect(navs.openRepoView).not.toHaveBeenCalled();
    expect(st().repoTab).toBe("history");
  });
});

describe("N7: the middle-click acts on an admitted row's body only", () => {
  it("inner buttons of a notification do nothing; every middle press in the list is prevented", async () => {
    const run = vi.fn();
    await mountDock([
      {
        kind: "checks-failed",
        title: "the beta event",
        target: TYPES[0][2],
        action: { label: "Re-run", run },
        detail: true,
      },
      { kind: "pr-opened", title: "the second event", target: TYPES[0][2] },
    ]);
    const row = await notifRow("the beta event");
    const inner = [
      screen.getByRole("button", { name: "Full text — the beta event" }),
      screen.getByRole("button", { name: "Re-run — the beta event" }),
      screen.getByRole("button", { name: 'Clear "the beta event"' }),
    ];
    for (const button of inner) expect(middleClick(button)).toBe(true);
    expect(st().activityOpen).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    // Between rows: the list itself; a left press there is left alone.
    expect(middlePress(listOf(row))).toBe(true);
    expect(middlePress(listOf(row), 0)).toBe(false);
    // A secondary auxclick on the row does nothing either.
    middleClick(row, 2);
    expect(st().activityOpen).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(middleClick(row)).toBe(true);
    expect(st().activityOpen).toBe(false);
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
  });

  it("a task row's action button does nothing; presses in the live list are prevented", async () => {
    await mountDock([], [makeRun("build", OTHER, "beta")]);
    const row = await taskRow("build");
    const live = row.closest("[data-live-row]");
    if (!live) throw new Error("no live row");
    const action = [...live.querySelectorAll("button")].find((b) => b !== row);
    if (!action) throw new Error("no action button");
    expect(middleClick(action)).toBe(true);
    expect(middlePress(listOf(row))).toBe(true);
    expect(st().activityOpen).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(middleClick(row)).toBe(true);
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
  });

  it("rows the item doesn't show on do nothing: an automation result, no target, a review row", async () => {
    nt.reviews = [
      {
        key: "r-1",
        phase: "running",
        status: "",
        mode: "general",
        model: "m",
        local: true,
        title: "a review",
        target: {
          kind: "remote",
          repoPath: REPO,
          repoName: "alpha",
          lens: "origin",
          ref: "7",
        },
        seq: 1,
        error: "",
      },
    ];
    await mountDock([
      {
        kind: "review-posted",
        title: "the result",
        target: { type: "automation-result", id: "r1" },
      },
      { kind: "checks-failed", title: "the bare event" },
    ]);
    // A review row is its own `[data-row]` element, a group with no open.
    const reviewRow = document.querySelector('[data-live-row^="review-"]');
    if (!reviewRow) throw new Error("no review row");
    for (const el of [
      await notifRow("the result"),
      await notifRow("the bare event"),
      reviewRow,
    ]) {
      expect(middleClick(el)).toBe(true);
    }
    await flush();
    expect(st().activityOpen).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(openAutomationResult).not.toHaveBeenCalled();
    expect(nt.claimed).not.toHaveBeenCalled();
  });

  it("does nothing while a tab add runs", async () => {
    nt.busy = true;
    await mountDock(
      [{ kind: "pr-opened", title: "the beta event", target: TYPES[0][2] }],
      [makeRun("build", OTHER, "beta")],
    );
    expect(middleClick(await notifRow("the beta event"))).toBe(true);
    expect(middleClick(await taskRow("build"))).toBe(true);
    await flush();
    expect(st().activityOpen).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(nt.claimed).not.toHaveBeenCalled();
  });
});

describe("N11: the middle-click acts exactly where a plain click opens a repository", () => {
  it.each([
    ["pr", "pr-opened", TYPES[0][2], true],
    ["run", "ci-run", TYPES[1][2], true],
    ["agent", "agent-done", TYPES[2][2], true],
    ["repo", "checks-passed", TYPES[3][2], true],
    [
      "automation-result",
      "review-posted",
      { type: "automation-result", id: "r1" },
      false,
    ],
    ["no target", "checks-failed", undefined, false],
    ["an unrouted type", "checks-failed", { type: "elsewhere" }, false],
  ] as const)("%s", async (_n, kind, target, opens) => {
    await mountDock([
      {
        kind,
        title: "the event",
        target: target as NotificationTarget | undefined,
      },
    ]);
    fireEvent.click(await notifRow("the event"));
    await flush();
    const plainClaims = nt.claimed.mock.calls.length > 0;
    act(() => st().setActivityOpen(true));
    middleClick(await notifRow("the event"));
    const middleActs = !st().activityOpen;
    expect([plainClaims, middleActs]).toEqual([opens, opens]);
  });
});

// jsdom lays nothing out, so it has no scrollIntoView for the list nav to call.
Element.prototype.scrollIntoView ??= () => undefined;

/** Opens `el`'s menu by right-click; answers its item names, top to bottom. */
async function openMenu(el: HTMLElement) {
  fireEvent.contextMenu(el);
  const menu = await screen.findByRole("menu");
  return within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
}
/** Escape from wherever focus sits in the open menu; waits for it to leave. */
async function closeMenu() {
  const menu = screen.getByRole("menu");
  const at = document.activeElement;
  fireEvent.keyDown(
    at instanceof HTMLElement && menu.contains(at) ? at : menu,
    { key: "Escape" },
  );
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}
/** A touch held on `el`: the touchstart whose 500 ms hold Base UI times
 *  itself. No pointerdown and no `contextmenu` is dispatched. */
function touchStart(el: Element) {
  const hold = new Event("touchstart", { bubbles: true, cancelable: true });
  Object.defineProperty(hold, "touches", {
    value: [{ clientX: 10, clientY: 10 }],
  });
  act(() => {
    el.dispatchEvent(hold);
  });
}
const outlastHold = () => act(() => new Promise((r) => setTimeout(r, 600)));
/** A touch long press on `el`, held past Base UI's timer. */
async function longPress(el: Element) {
  touchStart(el);
  await outlastHold();
}
const menuItem = (name: string) => screen.getByRole("menuitem", { name });
const popup = () => document.querySelector('[data-slot="popover-content"]');
/** The notification rows' own buttons, top to bottom. */
const notifButtons = () =>
  [...document.querySelectorAll<HTMLElement>("button[data-row]")].filter(
    (b) => b.closest("[data-live-row]") === null,
  );
/** Outlasts a menu's settled close (bounded at 500 ms) and the frame after. */
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 600));
  });
const exited = (run: ActiveRun): ActiveRun => ({
  ...run,
  status: "exited",
  code: 0,
  seen: false,
});
const PR = TYPES[0][2];
const reviewTask = (key: string, phase: ReviewTask["phase"]): ReviewTask => ({
  key,
  phase,
  status: "",
  mode: "general",
  model: "m",
  local: true,
  title: `review ${key}`,
  target: {
    kind: "remote",
    repoPath: REPO,
    repoName: "alpha",
    lens: "origin",
    ref: "7",
  },
  seq: 1,
  error: "",
  rerun: () => undefined,
});

describe("N1: each row's menu, the item first where a plain click opens a repository", () => {
  it.each(TYPES)("notification, %s", async (_n, kind, target) => {
    await mountDock([
      {
        kind,
        title: "the beta event",
        target: target as NotificationTarget,
        action: { label: "Re-run", run: vi.fn() },
      },
    ]);
    expect(await openMenu(await notifRow("the beta event"))).toEqual([
      OPEN_IN_NEW_TAB,
      "Re-run",
      "Clear",
    ]);
  });

  it.each([
    [
      "an automation result",
      "review-posted",
      { type: "automation-result", id: "r1" },
    ],
    ["no target", "checks-failed", undefined],
  ] as const)("notification, %s: Clear only", async (_n, kind, target) => {
    await mountDock([
      {
        kind,
        title: "the event",
        target: target as NotificationTarget | undefined,
      },
    ]);
    expect(await openMenu(await notifRow("the event"))).toEqual(["Clear"]);
  });

  it.each([
    ["running", (run: ActiveRun) => run, TASK_STOP_LABEL.stop],
    ["exited", exited, "Dismiss"],
  ] as const)("task row, %s", async (_n, shape, action) => {
    await mountDock([], [shape(makeRun("build", OTHER, "beta"))]);
    expect(await openMenu(await taskRow("build"))).toEqual([
      OPEN_IN_NEW_TAB,
      action,
    ]);
  });

  it("no menu on a review row, a stopped row, or between rows", async () => {
    nt.reviews = [reviewTask("r-1", "running"), reviewTask("r-2", "cancelled")];
    await mountDock(
      [{ kind: "pr-opened", title: "the beta event", target: PR }],
      [makeRun("build", OTHER, "beta")],
    );
    const reviewRow = document.querySelector<HTMLElement>(
      '[data-live-row^="review-"]',
    );
    const stopped = (await screen.findByText("Stopped")).closest(".border-b")
      ?.lastElementChild?.firstElementChild;
    if (!reviewRow || !(stopped instanceof HTMLElement))
      throw new Error("no review or stopped row");
    // Suppressed: no app menu and no native one.
    for (const el of [
      reviewRow,
      listOf(await notifRow("the beta event")),
      listOf(await taskRow("build")),
    ])
      expect(fireEvent.contextMenu(el)).toBe(false);
    // Outside both lists: the native menu, as today.
    expect(fireEvent.contextMenu(stopped)).toBe(true);
    await flush();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("a long press opens the pressed notification's menu, not the one right-clicked before", async () => {
    await mountDock([
      { kind: "checks-failed", title: "the first event" },
      { kind: "agent-done", title: "the second event" },
    ]);
    const [first, second] = notifButtons();
    await openMenu(first);
    await closeMenu();
    await longPress(second);
    fireEvent.click(menuItem("Clear"));
    await waitFor(() => expect(second.isConnected).toBe(false));
    expect(nt.clears.map((c) => c.id)).toEqual([
      second.getAttribute("data-row"),
    ]);
    expect(first.isConnected).toBe(true);
  });

  it("a long press opens the pressed task's menu, not the one right-clicked before", async () => {
    await mountDock(
      [],
      [
        exited(makeRun("build", OTHER, "beta")),
        exited(makeRun("lint", REPO, "alpha")),
      ],
    );
    await openMenu(await taskRow("build"));
    await closeMenu();
    await longPress(await taskRow("lint"));
    fireEvent.click(menuItem("Dismiss"));
    await settle();
    expect(
      screen.queryByRole("button", { name: /^Open “lint” in/ }),
    ).toBeNull();
    expect(await taskRow("build")).toBeTruthy();
  });

  it.each(["task", "notification"] as const)(
    "a mouse press on another %s row while a touch is held: the held row's menu opens",
    async (where) => {
      const live = where === "task";
      await mountDock(
        live
          ? []
          : [
              { kind: "checks-failed", title: "the first event" },
              { kind: "agent-done", title: "the second event" },
            ],
        live
          ? [
              exited(makeRun("build", OTHER, "beta")),
              exited(makeRun("lint", REPO, "alpha")),
            ]
          : [],
      );
      const held = live
        ? await taskRow("build")
        : await notifRow("the first event");
      const pressed = live
        ? await taskRow("lint")
        : await notifRow("the second event");
      touchStart(held);
      fireEvent.pointerDown(pressed, { pointerType: "mouse", button: 0 });
      await outlastHold();
      fireEvent.click(menuItem(live ? "Dismiss" : "Clear"));
      await settle();
      expect(held.isConnected).toBe(false);
      expect(pressed.isConnected).toBe(true);
    },
  );

  // Each press follows a right-click on a valid row of its own list, so a
  // menu reading a stale row would open.
  it.each([
    "on a review row",
    "between task rows",
    "between notification rows",
    "in an expanded detail",
  ] as const)("a long press opens no menu %s", async (where) => {
    nt.reviews = [reviewTask("r-1", "running")];
    await mountDock(
      [
        { kind: "pr-opened", title: "the beta event", target: PR },
        { kind: "ci-run", title: "the detail event", detail: true },
      ],
      [makeRun("build", OTHER, "beta")],
    );
    fireEvent.keyDown(await notifRow("the detail event"), {
      key: "ArrowRight",
    });
    const detail = document.querySelector("[data-notification-detail]");
    const reviewRow = document.querySelector('[data-live-row^="review-"]');
    if (!detail || !reviewRow) throw new Error("no detail or review row");
    const live = where === "on a review row" || where === "between task rows";
    await openMenu(
      live ? await taskRow("build") : await notifRow("the beta event"),
    );
    await closeMenu();
    const target = {
      "on a review row": reviewRow,
      "between task rows": listOf(await taskRow("build")),
      "between notification rows": listOf(await notifRow("the beta event")),
      "in an expanded detail": detail,
    }[where];
    await longPress(target);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("N2: the menu item makes the middle-click's jump", () => {
  it("notification", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the beta event", target: PR },
    ]);
    const add = pendingAdd();
    await openMenu(await notifRow("the beta event"));
    fireEvent.click(menuItem(OPEN_IN_NEW_TAB));
    expect(st().activityOpen).toBe(false);
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    expect(nt.keep).toHaveBeenCalledWith({ path: OTHER, name: "beta" });
    await act(async () => add.resolve(tabOf(OTHER, "beta")));
    await waitFor(() => expect(navs.openPr).toHaveBeenCalledTimes(1));
    const jump = navs.openPr.mock.calls[0][0] as {
      repoPath: string;
      departure: unknown;
    };
    expect(jump.departure).toBe(NEW_TAB_DEPARTURE);
    expect(jump.repoPath).toBe(OTHER);
  });

  it("task row", async () => {
    await mountDock([], [makeRun("build", OTHER, "beta")]);
    const add = pendingAdd();
    await openMenu(await taskRow("build"));
    fireEvent.click(menuItem(OPEN_IN_NEW_TAB));
    expect(st().activityOpen).toBe(false);
    await waitFor(() => expect(nt.keep).toHaveBeenCalledTimes(1));
    expect(nt.keep).toHaveBeenCalledWith({ path: OTHER, name: "beta" });
    await act(async () => add.resolve(tabOf(OTHER, "beta")));
    await waitFor(() => expect(navs.openRepoView).toHaveBeenCalledTimes(1));
    const jump = navs.openRepoView.mock.calls[0][0] as {
      repoPath: string;
      departure: unknown;
    };
    expect(jump.departure).toBe(NEW_TAB_DEPARTURE);
    expect(jump.repoPath).toBe(OTHER);
  });
});

describe("N6: while a tab add runs the item is held and says why", () => {
  it.each(["notification", "task row"] as const)("%s", async (where) => {
    nt.busy = true;
    await mountDock(
      [{ kind: "pr-opened", title: "the beta event", target: PR }],
      [makeRun("build", OTHER, "beta")],
    );
    const row = {
      notification: () => notifRow("the beta event"),
      "task row": () => taskRow("build"),
    }[where];
    expect((await openMenu(await row()))[0]).toBe(OPEN_IN_NEW_TAB_HELD);
    const held = menuItem(OPEN_IN_NEW_TAB_HELD);
    expect(held).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(held);
    await flush();
    expect(st().activityOpen).toBe(true);
    expect(nt.keep).not.toHaveBeenCalled();
    expect(nt.claimed).not.toHaveBeenCalled();
  });
});

describe("N9: the menu keys, the list's own keys, and focus after the menu", () => {
  it("the Menu key on a notification row opens its menu", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the beta event", target: PR },
    ]);
    const row = await notifRow("the beta event");
    act(() => row.focus());
    expect(fireEvent.keyDown(row, { key: "ContextMenu" })).toBe(false);
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((i) => i.textContent),
    ).toEqual([OPEN_IN_NEW_TAB, "Clear"]);
  });

  it("Shift+F10 on a task row opens its menu", async () => {
    await mountDock([], [makeRun("build", OTHER, "beta")]);
    const row = await taskRow("build");
    act(() => row.focus());
    expect(fireEvent.keyDown(row, { key: "F10", shiftKey: true })).toBe(false);
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((i) => i.textContent),
    ).toEqual([OPEN_IN_NEW_TAB, TASK_STOP_LABEL.stop]);
  });

  // The field is built from the name: a spelled-out modifier field reads as a
  // hand-rolled mod-key check to the src-wide guard.
  it.each(["ctrl", "alt", "meta"])("%s+Shift+F10 is not taken", async (mod) => {
    await mountDock(
      [{ kind: "pr-opened", title: "the beta event", target: PR }],
      [makeRun("build", OTHER, "beta")],
    );
    for (const row of [
      await notifRow("the beta event"),
      await taskRow("build"),
    ])
      expect(
        fireEvent.keyDown(row, {
          key: "F10",
          shiftKey: true,
          [`${mod}Key`]: true,
        }),
      ).toBe(true);
    await flush();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("with the menu closed the rows' keys work as before", async () => {
    await mountDock(
      [
        { kind: "pr-opened", title: "the first event", target: PR },
        { kind: "ci-run", title: "the second event", detail: true },
        { kind: "agent-done", title: "the third event" },
      ],
      [makeRun("build", OTHER, "beta"), makeRun("lint", REPO, "alpha")],
    );
    const rows = notifButtons();
    act(() => rows[0].focus());
    expect(fireEvent.keyDown(rows[0], { key: "ArrowDown" })).toBe(false);
    // The list's cursor starts unset, so the first press lands on the top row.
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(rows[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    const withDetail = await notifRow("the second event");
    fireEvent.keyDown(withDetail, { key: "ArrowRight" });
    expect(
      screen.getByRole("button", { name: "Full text — the second event" }),
    ).toHaveAttribute("aria-expanded", "true");
    const task = await taskRow("build");
    act(() => task.focus());
    expect(fireEvent.keyDown(task, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(await taskRow("lint"));
    act(() => rows[0].focus());
    fireEvent.keyDown(rows[0], { key: "Delete" });
    expect(notifButtons()).toHaveLength(2);
    await waitFor(() => expect(document.activeElement).toBe(rows[1]));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("Escape with the menu open closes the menu only", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the beta event", target: PR },
    ]);
    const row = await notifRow("the beta event");
    act(() => row.focus());
    fireEvent.keyDown(row, { key: "ContextMenu" });
    const menu = await screen.findByRole("menu");
    const at = document.activeElement;
    fireEvent.keyDown(
      at instanceof HTMLElement && menu.contains(at) ? at : menu,
      {
        key: "Escape",
      },
    );
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await flush();
    expect(st().activityOpen).toBe(true);
    expect(popup()).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  it("Clear from the menu lands focus on the neighbour, then on the popup", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the first event", target: PR },
      { kind: "ci-run", title: "the second event" },
    ]);
    const [top, next] = notifButtons();
    act(() => top.focus());
    fireEvent.keyDown(top, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    await waitFor(() => expect(document.activeElement).toBe(next));
    expect(top.isConnected).toBe(false);
    fireEvent.keyDown(next, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    await waitFor(() => expect(document.activeElement).toBe(popup()));
    expect(notifButtons()).toHaveLength(0);
  });

  it("the menu's Clear clears its row only once its menu has left the document", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the first event", target: PR },
      { kind: "ci-run", title: "the second event" },
    ]);
    const top = await notifRow("the first event");
    act(() => top.focus());
    fireEvent.keyDown(top, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    await waitFor(() => expect(top.isConnected).toBe(false));
    expect(nt.clears).toEqual([
      { id: top.getAttribute("data-row"), menuShown: false },
    ]);
  });

  it("a stopping task's item is held and reads the stop's reason", async () => {
    await mountDock(
      [],
      [{ ...makeRun("build", OTHER, "beta"), stopping: true }],
    );
    expect(await openMenu(await taskRow("build"))).toEqual([
      OPEN_IN_NEW_TAB,
      TASK_STOP_REASON,
    ]);
    expect(menuItem(TASK_STOP_REASON)).toHaveAttribute("aria-disabled", "true");
  });
});

describe("N14: Delete on the last notification row lands focus on the popup", () => {
  // jsdom sends no `focusout` for a removed node, so only the dock's fallback
  // can land this. The popover's own focusout check runs a microtask after the
  // focus move and refocuses its popup when it sees `<body>`: yield before the key.
  it.each(["Delete", "Backspace"])("%s on the only row", async (key) => {
    await mountDock([{ kind: "checks-failed", title: "the event" }]);
    const row = await notifRow("the event");
    act(() => row.focus());
    await flush();
    fireEvent.keyDown(row, { key });
    await flush();
    await waitFor(() => expect(document.activeElement).toBe(popup()));
  });

  it("with two rows the neighbour takes it and the popup does not", async () => {
    await mountDock([
      { kind: "checks-failed", title: "the first event" },
      { kind: "agent-done", title: "the second event" },
    ]);
    const [top, next] = notifButtons();
    act(() => top.focus());
    fireEvent.keyDown(top, { key: "Delete" });
    await waitFor(() => expect(document.activeElement).toBe(next));
    await flush();
    expect(document.activeElement).toBe(next);
  });

  it("focus moved elsewhere inside that frame is left alone", async () => {
    await mountDock(
      [{ kind: "checks-failed", title: "the event" }],
      [makeRun("build", OTHER, "beta")],
    );
    const row = await notifRow("the event");
    const task = await taskRow("build");
    act(() => row.focus());
    act(() => {
      fireEvent.keyDown(row, { key: "Delete" });
      task.focus();
    });
    await settle();
    expect(notifButtons()).toHaveLength(0);
    expect(document.activeElement).toBe(task);
  });
});

describe("N15: the menu's Clear re-checks its row once the menu has closed", () => {
  it("a row its own Clear button cleared meanwhile: nothing more, no focus move", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the cleared event", target: PR },
      { kind: "ci-run", title: "the other event" },
    ]);
    const cleared = await notifRow("the cleared event");
    const clearedId = cleared.getAttribute("data-row");
    act(() => cleared.focus());
    fireEvent.keyDown(cleared, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    fireEvent.click(
      screen.getByRole("button", { name: 'Clear "the cleared event"' }),
    );
    await settle();
    const other = await notifRow("the other event");
    expect(notifButtons()).toEqual([other]);
    expect(document.activeElement).not.toBe(other);
    // The row's own button cleared it once; the continuation cleared nothing.
    expect(nt.clears.map((c) => c.id)).toEqual([clearedId]);
    // Still listed: the menu's Clear clears it.
    act(() => other.focus());
    fireEvent.keyDown(other, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    await waitFor(() => expect(notifButtons()).toHaveLength(0));
    expect(nt.clears.map((c) => c.id)).toEqual([
      clearedId,
      other.getAttribute("data-row"),
    ]);
  });

  it("Clear all meanwhile, then a new row: the new row is not focused", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the first event", target: PR },
      { kind: "ci-run", title: "the second event" },
    ]);
    const first = await notifRow("the first event");
    act(() => first.focus());
    fireEvent.keyDown(first, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    act(() => emitRow({ kind: "agent-done", title: "the new event" }));
    await settle();
    const fresh = await notifRow("the new event");
    expect(notifButtons()).toEqual([fresh]);
    expect(document.activeElement).not.toBe(fresh);
    // "Clear all" clears in one batch; the continuation cleared no row.
    expect(nt.clears).toEqual([]);
  });

  it.each([
    ["both clear, focus lands on the third row", 3],
    ["both clear, none left: focus lands on the popup", 2],
  ] as const)("two Clears settling in one frame: %s", async (_n, count) => {
    const specs: RowSpec[] = [
      { kind: "checks-failed", title: "the first event" },
      { kind: "agent-done", title: "the second event" },
      { kind: "ci-run", title: "the third event" },
    ];
    await mountDock(specs.slice(0, count));
    const [a, b, c] = notifButtons();
    act(() => a.focus());
    await flush();
    fireEvent.keyDown(a, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    // B's menu opens before A's close has settled, so one frame ends both waits.
    fireEvent.contextMenu(b);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Clear" }));
    await settle();
    expect(nt.clears).toEqual([
      { id: a.getAttribute("data-row"), menuShown: false },
      { id: b.getAttribute("data-row"), menuShown: false },
    ]);
    await waitFor(() => expect(document.activeElement).toBe(c ?? popup()));
  });

  /** Opens `first`'s menu from the keyboard and presses Clear, then opens
   *  `second`'s by right-click before the first close settles and presses
   *  Clear: one frame ends both waits. */
  async function clearTwo(first: HTMLElement, second: HTMLElement) {
    act(() => first.focus());
    await flush();
    fireEvent.keyDown(first, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    fireEvent.contextMenu(second);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Clear" }));
  }

  it("two Clears apart, rows left on both sides: one focus move, to the first row after the last", async () => {
    await mountDock([
      { kind: "checks-failed", title: "event a" },
      { kind: "agent-done", title: "event b" },
      { kind: "ci-run", title: "event c" },
      { kind: "checks-passed", title: "event d" },
      { kind: "pr-opened", title: "event e" },
    ]);
    const [a, b, c, d, e] = notifButtons();
    const realFocus = HTMLElement.prototype.focus;
    // Focus calls on the rows left: the menu's own focus return lands on b
    // as its popup unmounts, before any clear.
    const moves: HTMLElement[] = [];
    const spy = vi
      .spyOn(HTMLElement.prototype, "focus")
      .mockImplementation(function (this: HTMLElement, opts) {
        if ([a, c, e].includes(this)) moves.push(this);
        realFocus.call(this, opts);
      });
    try {
      await clearTwo(b, d);
      await waitFor(() => expect(notifButtons()).toEqual([a, c, e]), {
        timeout: 1500,
      });
      await settle();
    } finally {
      spy.mockRestore();
    }
    expect(nt.clears.map((x) => x.id)).toEqual([
      b.getAttribute("data-row"),
      d.getAttribute("data-row"),
    ]);
    expect(notifButtons()).toEqual([a, c, e]);
    expect(document.activeElement).toBe(e);
    expect(moves.map((m) => "ace"[[a, c, e].indexOf(m)])).toEqual(["e"]);
  });

  it("two Clears with nothing after the last: focus lands on the nearest row before it", async () => {
    await mountDock([
      { kind: "checks-failed", title: "event a" },
      { kind: "agent-done", title: "event b" },
      { kind: "ci-run", title: "event c" },
    ]);
    const [a, b, c] = notifButtons();
    await clearTwo(a, c);
    await waitFor(() => expect(notifButtons()).toEqual([b]), {
      timeout: 1500,
    });
    await settle();
    await waitFor(() => expect(document.activeElement).toBe(b));
  });

  it("a mouse-opened Clear leaves focus where it is", async () => {
    await mountDock(
      [
        { kind: "checks-failed", title: "the first event" },
        { kind: "agent-done", title: "the second event" },
      ],
      [makeRun("build", OTHER, "beta")],
    );
    const task = await taskRow("build");
    const [first, second] = notifButtons();
    act(() => task.focus());
    await flush();
    await openMenu(first);
    fireEvent.click(menuItem("Clear"));
    await waitFor(() => expect(notifButtons()).toEqual([second]), {
      timeout: 1500,
    });
    await settle();
    expect(task.isConnected).toBe(true);
    expect(document.activeElement).toBe(task);
  });

  it("a row queued twice clears once", async () => {
    await mountDock([
      { kind: "checks-failed", title: "the first event" },
      { kind: "agent-done", title: "the second event" },
    ]);
    const [first, second] = notifButtons();
    await clearTwo(first, first);
    await waitFor(() => expect(notifButtons()).toEqual([second]), {
      timeout: 1500,
    });
    await settle();
    expect(nt.clears.map((x) => x.id)).toEqual([
      first.getAttribute("data-row"),
    ]);
  });
});

describe("N19: the menu's Clear outlives the dock", () => {
  it("a Clear whose dock closed before its menu settled still clears", async () => {
    await mountDock([
      { kind: "pr-opened", title: "the first event", target: PR },
      { kind: "ci-run", title: "the second event" },
    ]);
    const inbox = renderHook(() => useNotifications());
    const top = await notifRow("the first event");
    const id = top.getAttribute("data-row");
    const ids = () => inbox.result.current.map((n) => n.id);
    expect(ids()).toContain(id);
    act(() => top.focus());
    fireEvent.keyDown(top, { key: "ContextMenu" });
    await screen.findByRole("menu");
    act(() => {
      fireEvent.click(menuItem("Clear"));
      st().setActivityOpen(false);
    });
    await waitFor(() => expect(popup()).toBeNull());
    await waitFor(() => expect(ids()).not.toContain(id), { timeout: 2000 });
    expect(ids()).toHaveLength(1);
    expect(nt.clears).toEqual([{ id, menuShown: false }]);
  });

  it("a Clear the open panel accepted still clears when it unmounts before its queue runs", async () => {
    const settled = deferred<void>();
    nt.closeHeld = settled.promise;
    const view = await mountDock([
      { kind: "pr-opened", title: "the first event", target: PR },
      { kind: "ci-run", title: "the second event" },
    ]);
    const inbox = renderHook(() => useNotifications());
    const top = await notifRow("the first event");
    const id = top.getAttribute("data-row");
    const ids = () => inbox.result.current.map((n) => n.id);
    act(() => top.focus());
    fireEvent.keyDown(top, { key: "ContextMenu" });
    await screen.findByRole("menu");
    fireEvent.click(menuItem("Clear"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(ids()).toContain(id);
    // The continuation queues the Clear on the mounted panel; the panel goes
    // before React renders that update.
    settled.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Nothing cleared yet: the queue still waits on its render.
    expect(nt.clears).toEqual([]);
    view.unmount();
    await waitFor(() => expect(ids()).not.toContain(id));
    expect(ids()).toHaveLength(1);
    expect(nt.clears.map((c) => c.id)).toEqual([id]);
  });
});

describe("N16: the menu's Dismiss acts on the run it was pressed on", () => {
  it("a re-run in the same folder meanwhile is not dismissed", async () => {
    const first = exited(makeRun("build", OTHER, "beta"));
    await mountDock([], [first]);
    await openMenu(await taskRow("build"));
    const rec = recordDismiss();
    fireEvent.click(menuItem("Dismiss"));
    const rerun = exited(makeRun("build", OTHER, "beta"));
    act(() =>
      useTaskRunStore.setState({ runs: { [taskFolderKey(OTHER)]: rerun } }),
    );
    await settle();
    rec.restore();
    // It asked once the menu had closed, with the token the click read, while
    // the re-run already held the folder; the store ignored it.
    expect(rec.dismissed).toEqual([
      { folder: first.folder, token: first.token, menuShown: false },
    ]);
    expect(useTaskRunStore.getState().runs[taskFolderKey(OTHER)]).toEqual(
      rerun,
    );
    expect(await taskRow("build")).toBeTruthy();
  });

  it("dismisses the row it was pressed on; one whose run left asks the store with what the click read", async () => {
    await mountDock(
      [],
      [
        exited(makeRun("build", OTHER, "beta")),
        exited(makeRun("lint", REPO, "alpha")),
      ],
    );
    await openMenu(await taskRow("build"));
    fireEvent.click(menuItem("Dismiss"));
    await settle();
    expect(
      screen.queryByRole("button", { name: /^Open “build” in/ }),
    ).toBeNull();
    const { dismissed, restore } = recordDismiss();
    const rebuilt = exited(makeRun("build", OTHER, "beta"));
    act(() =>
      useTaskRunStore.setState({
        runs: {
          ...useTaskRunStore.getState().runs,
          [taskFolderKey(OTHER)]: rebuilt,
        },
      }),
    );
    const lint = useTaskRunStore.getState().runs[taskFolderKey(REPO)];
    expect(lint).toBeDefined();
    await openMenu(await taskRow("lint"));
    fireEvent.click(menuItem("Dismiss"));
    // The pressed run leaves while the menu closes; the other folder's stays.
    act(() =>
      useTaskRunStore.setState({ runs: { [taskFolderKey(OTHER)]: rebuilt } }),
    );
    await settle();
    restore();
    expect(dismissed).toEqual([
      { folder: lint?.folder, token: lint?.token, menuShown: false },
    ]);
    expect(useTaskRunStore.getState().runs).toEqual({
      [taskFolderKey(OTHER)]: rebuilt,
    });
  });
});

describe("N17: a menu whose row leaves while it is open closes", () => {
  // Yield after each focus move: N14's comment says why.
  async function openFromKey(row: HTMLElement) {
    act(() => row.focus());
    await flush();
    fireEvent.keyDown(row, { key: "ContextMenu" });
    await screen.findByRole("menu");
    await flush();
  }
  async function expectClosedWithFocusKept() {
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settle();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(popup()?.contains(document.activeElement)).toBe(true);
  }
  /** Asserts before the row is looked up: an open menu hides it from roles. */
  async function expectNoMenuThenOpens(row: () => Promise<HTMLElement>) {
    await settle();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(await openMenu(await row())).not.toEqual([]);
  }
  const GAMMA = "C:/repos/gamma";

  it.each([
    ["another live row stays", true],
    ["it was the only live row", false],
  ] as const)("a task that exits and leaves: %s", async (_n, withOther) => {
    const build = makeRun("build", OTHER, "beta");
    const lint = makeRun("lint", REPO, "alpha");
    await mountDock(
      [{ kind: "checks-failed", title: "the event" }],
      withOther ? [build, lint] : [build],
    );
    await openFromKey(await taskRow("build"));
    // Exited and already seen: its folder's Tasks tab showed it.
    act(() =>
      useTaskRunStore.setState({
        runs: {
          ...useTaskRunStore.getState().runs,
          [taskFolderKey(OTHER)]: { ...exited(build), seen: true },
        },
      }),
    );
    if (!withOther) {
      // The block left with its menu, whose close never reports: the popup
      // takes focus long before the close wait's 500 ms bound.
      await act(() => new Promise((r) => setTimeout(r, 100)));
      expect(popup()?.contains(document.activeElement)).toBe(true);
    }
    await expectClosedWithFocusKept();
    if (withOther) return;
    // The menu's root left with its list: a new row's menu opens only when asked.
    act(() =>
      useTaskRunStore.setState({
        runs: {
          ...useTaskRunStore.getState().runs,
          [taskFolderKey(GAMMA)]: makeRun("test", GAMMA, "gamma"),
        },
      }),
    );
    await expectNoMenuThenOpens(() => taskRow("test"));
  });

  it.each([
    ["another row stays", true],
    ["it was the only row", false],
  ] as const)("a row cleared by another route: %s", async (_n, withOther) => {
    const specs: RowSpec[] = [{ kind: "checks-failed", title: "the event" }];
    if (withOther) specs.push({ kind: "agent-done", title: "the other event" });
    await mountDock(specs);
    const row = await notifRow("the event");
    await openFromKey(row);
    act(() => clearNotification(row.getAttribute("data-row") ?? ""));
    await expectClosedWithFocusKept();
    if (withOther) return;
    act(() => emitRow({ kind: "agent-done", title: "the new event" }));
    await expectNoMenuThenOpens(() => notifRow("the new event"));
  });
});

describe("N18: a middle row cleared from the keyboard hands focus to its neighbour", () => {
  /** The webview's half of a focused row's removal, which jsdom skips: the
   *  removed button's `focusout` reaches the popover, whose own handler then
   *  refocuses its popup. Answers every element that took focus. */
  function popoverSeesRemoval() {
    const landings: Element[] = [];
    let focused: Element | null = null;
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof Element) {
        focused = e.target;
        landings.push(e.target);
      }
    };
    document.addEventListener("focusin", onFocusIn);
    const observer = new MutationObserver(() => {
      const gone = focused;
      const at = popup();
      if (gone === null || gone.isConnected || at === null) return;
      focused = null;
      const out = new FocusEvent("focusout", { bubbles: true });
      Object.defineProperty(out, "composedPath", { value: () => [gone] });
      at.dispatchEvent(out);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const restore = () => {
      observer.disconnect();
      document.removeEventListener("focusin", onFocusIn);
    };
    return { landings, restore };
  }
  const THREE: RowSpec[] = [
    { kind: "checks-failed", title: "event a" },
    { kind: "agent-done", title: "event b" },
    { kind: "ci-run", title: "event c" },
  ];

  it("the Delete key", async () => {
    await mountDock(THREE);
    const [a, b, c] = notifButtons();
    const { landings, restore } = popoverSeesRemoval();
    try {
      act(() => b.focus());
      await flush();
      fireEvent.keyDown(b, { key: "Delete" });
      await waitFor(() => expect(notifButtons()).toEqual([a, c]));
      await settle();
    } finally {
      restore();
    }
    expect(landings).toEqual([b, c]);
    expect(document.activeElement).toBe(c);
  });

  it("the menu's Clear opened from the keyboard", async () => {
    await mountDock(THREE);
    const [a, b, c] = notifButtons();
    const { landings, restore } = popoverSeesRemoval();
    try {
      act(() => b.focus());
      await flush();
      fireEvent.keyDown(b, { key: "ContextMenu" });
      await screen.findByRole("menu");
      fireEvent.click(menuItem("Clear"));
      await waitFor(() => expect(notifButtons()).toEqual([a, c]), {
        timeout: 1500,
      });
      await settle();
    } finally {
      restore();
    }
    expect(landings.slice(landings.indexOf(c))).toEqual([c]);
    expect(landings).not.toContain(popup());
    expect(document.activeElement).toBe(c);
  });
});

/** A call-through record of the store's dismiss, and whether a menu was still
 *  in the document when it ran. */
function recordDismiss() {
  const realDismiss = useTaskRunStore.getState().dismiss;
  const dismissed: { folder: string; token: unknown; menuShown: boolean }[] =
    [];
  act(() =>
    useTaskRunStore.setState({
      dismiss: (folder, token) => {
        dismissed.push({
          folder,
          token,
          menuShown: document.querySelector('[role="menu"]') !== null,
        });
        realDismiss(folder, token);
      },
    }),
  );
  const restore = () =>
    act(() => useTaskRunStore.setState({ dismiss: realDismiss }));
  return { dismissed, restore };
}
