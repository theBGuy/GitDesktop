// A clicked OS notification, from the payload `emitNotification` sends to the
// navigation its click makes, compared with a click on the same row in the bell.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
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
import { useNotificationClicks } from "@/features/notifications/useNotificationClicks";
import { openAutomationResult } from "@/lib/automations/results";
import { pathIsDir, validateRepo } from "@/lib/git/api";
import { repoIdentity } from "@/lib/git/repo-identity";
import type { RepoInfo } from "@/lib/git/types";
import { emitNotification } from "@/lib/notifications/emit";
import { applyRepoLens } from "@/lib/repo-lens/queries";
import {
  type AppSettings,
  loadSettings,
  type NotificationOutcome,
  type NotificationSource,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetNavHistoryForTests } from "@/lib/stores/nav-history";
import {
  type AppNotification,
  clearAllNotifications,
  clearNotification,
  type NotificationClick,
  type NotificationKind,
  type NotificationTarget,
  useNotifications,
} from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

interface SentNotification {
  title: string;
  body?: string;
  extra?: { click?: NotificationClick };
}
type ActionListener = (event: unknown) => void;

// The plugin: what was sent, and every listener registered and not removed yet.
// `gate` holds a subscribe open; `fail` rejects it.
const os = vi.hoisted(() => ({
  sent: [] as SentNotification[],
  listeners: new Set<ActionListener>(),
  registered: 0,
  gate: null as Promise<void> | null,
  fail: false,
}));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: async () => true,
  requestPermission: async () => "granted",
  sendNotification: (options: SentNotification) => {
    os.sent.push(options);
  },
  onAction: async (cb: ActionListener) => {
    if (os.gate) await os.gate;
    if (os.fail) throw new Error("no listener");
    os.registered++;
    os.listeners.add(cb);
    return {
      unregister: async () => {
        os.listeners.delete(cb);
      },
    };
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  pathIsDir: vi.fn(),
  validateRepo: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: vi.fn(),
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
vi.mock("@/lib/repo-lens/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/queries")>()),
  applyRepoLens: vi.fn(),
}));
vi.mock("@/lib/automations/results", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automations/results")>()),
  openAutomationResult: vi.fn(),
}));
// The real module registers the app's repo-shell warm-up on import; the routes
// need only its claim.
vi.mock("@/features/repository/useOpenRepoByPath", async () => {
  const { createOpenClaims } = await import(
    "@/features/repository/open-claims"
  );
  const { useUiStore: store } = await import("@/lib/stores/ui");
  return {
    claimRepoOpen: createOpenClaims(() => store.getState().interactionEpoch)
      .claim,
  };
});

const REPO = "C:/repos/alpha";
const OTHER = "C:/repos/beta";
const st = () => useUiStore.getState();
const NAVS = ["openPr", "openRun", "openAgentTab", "openRepoView"] as const;
type Nav = (typeof NAVS)[number];
let navs: Record<Nav, ReturnType<typeof vi.fn>>;
let settings: AppSettings;
let client: QueryClient;
let info: ReturnType<typeof vi.spyOn>;
let rows: AppNotification[] = [];

const ROUTE: Partial<
  Record<
    NotificationKind,
    { source: NotificationSource; outcome?: NotificationOutcome }
  >
> = {
  "pr-opened": { source: "prActivity" },
  "pr-approved": { source: "prReviews" },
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
  dedupeKey?: string;
  focus?: "always" | "unfocused";
}

/** Settles the emit gate's reads and the permission check behind a ping. */
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });

async function emit(row: RowSpec) {
  const route = ROUTE[row.kind];
  if (!route) throw new Error(`no source routed for ${row.kind}`);
  emitNotification({
    ...route,
    row: {
      kind: row.kind,
      tone: "info",
      title: row.title,
      repoPath: row.repoPath ?? OTHER,
      repoName: "beta",
      target: row.target,
      dedupeKey: row.dedupeKey,
    },
    os: { title: row.title, body: "body", focus: row.focus ?? "always" },
  } as Parameters<typeof emitNotification>[0]);
  await flush();
}

function Rows() {
  rows = useNotifications();
  return null;
}
function Clicks({ ready }: { ready: boolean }) {
  useNotificationClicks({ ready });
  return null;
}

/** The dock and the click listener mounted as App mounts them, alpha on screen
 *  and every navigator a spy. */
async function mount({ ready = true } = {}) {
  act(() => {
    st().openRepo({ root: REPO, name: "alpha" });
    navs = Object.fromEntries(NAVS.map((n) => [n, vi.fn()])) as typeof navs;
    useUiStore.setState(
      navs as unknown as Parameters<typeof useUiStore.setState>[0],
    );
  });
  const view = render(
    <QueryClientProvider client={client}>
      <ActivityDock />
      <Rows />
      <Clicks ready={ready} />
    </QueryClientProvider>,
  );
  await flush();
  return view;
}

/** The OS reporting an action; the payload goes through JSON, as over IPC. */
async function report(event: unknown) {
  const wire = JSON.parse(JSON.stringify(event));
  act(() => {
    for (const cb of [...os.listeners]) cb(wire);
  });
  await flush();
}
const tap = (sent: SentNotification | undefined) =>
  report({ actionId: "tap", inputValue: null, notification: sent });

const rowOf = (title: string) => rows.find((r) => r.title === title);
const bellRow = (title: string) =>
  screen.findByRole("button", { name: new RegExp(`^${title}`) });
const openBell = () => act(() => st().setActivityOpen(true));
const navCalls = () =>
  NAVS.flatMap((n) => navs[n].mock.calls.map(([arg]) => [n, arg] as const));

/** A navigator argument without its closures and its capture. */
const plainArgs = (arg: unknown) =>
  Object.fromEntries(
    Object.entries(arg as Record<string, unknown>).filter(
      ([k, v]) => typeof v !== "function" && k !== "departure",
    ),
  );

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function openModal() {
  const el = document.createElement("div");
  el.setAttribute("data-slot", "dialog-content");
  el.setAttribute("data-open", "");
  document.body.append(el);
  return el;
}

beforeEach(() => {
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetNavHistoryForTests();
    clearAllNotifications();
  });
  os.sent = [];
  os.listeners.clear();
  os.registered = 0;
  os.gate = null;
  os.fail = false;
  settings = structuredClone(DEFAULT_SETTINGS);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  info = vi.spyOn(toast, "info");
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(settings),
  );
  vi.mocked(pathIsDir).mockImplementation(async () => false);
  vi.mocked(repoIdentity).mockImplementation(async (path: string) => path);
  vi.mocked(validateRepo).mockReset();
  vi.mocked(validateRepo).mockImplementation(
    async (path: string) =>
      ({ root: path, name: path.split("/").pop() }) as RepoInfo,
  );
  vi.mocked(applyRepoLens).mockClear();
  vi.mocked(openAutomationResult).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const el of document.querySelectorAll("body > [data-slot]")) el.remove();
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    clearAllNotifications();
  });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("an OS click makes the bell row's own jump", () => {
  it.each<[string, NotificationKind, NotificationTarget, Nav]>([
    ["pr", "pr-opened", { type: "pr", kind: "remote", ref: "7" }, "openPr"],
    [
      "a fork's pr with a lens and a review",
      "pr-approved",
      {
        type: "pr",
        kind: "remote",
        ref: "12",
        lens: "upstream",
        reviewId: "PRR_1",
      },
      "openPr",
    ],
    ["run", "ci-run", { type: "run", runId: 42 }, "openRun"],
    ["agent", "agent-done", { type: "agent" }, "openAgentTab"],
    ["repo", "checks-passed", { type: "repo", tab: "issues" }, "openRepoView"],
  ])("%s", async (_n, kind, target, nav) => {
    await mount();
    await emit({ kind, title: "the beta event", target });
    openBell();
    await tap(os.sent[0]);
    expect(st().activityOpen).toBe(false);
    expect(navCalls().map(([n]) => n)).toEqual([nav]);
    const fromOs = navs[nav].mock.calls[0][0] as {
      onApplied: () => void;
      beforeSelect?: () => void;
    };
    expect(plainArgs(fromOs)).toMatchObject({
      repoPath: OTHER,
      repoName: "beta",
    });
    // Read only once the landing applies.
    expect(rowOf("the beta event")?.read).toBe(false);
    act(() => fromOs.onApplied());
    expect(rowOf("the beta event")?.read).toBe(true);
    fromOs.beforeSelect?.();
    const lensFromOs = vi.mocked(applyRepoLens).mock.calls.splice(0);

    openBell();
    fireEvent.click(await bellRow("the beta event"));
    await waitFor(() => expect(navs[nav]).toHaveBeenCalledTimes(2));
    const fromBell = navs[nav].mock.calls[1][0] as typeof fromOs;
    expect(plainArgs(fromOs)).toEqual(plainArgs(fromBell));
    fromBell.beforeSelect?.();
    expect(lensFromOs).toEqual(vi.mocked(applyRepoLens).mock.calls);
    expect(lensFromOs.map((c) => c[2])).toEqual(
      target.type === "pr" && target.lens ? ["upstream"] : [],
    );
  });

  it("automation-result opens the same result and reads its row at once", async () => {
    await mount();
    await emit({
      kind: "review-posted",
      title: "the result",
      target: { type: "automation-result", id: "r1" },
    });
    await tap(os.sent[0]);
    expect(rowOf("the result")?.read).toBe(true);
    openBell();
    fireEvent.click(await bellRow("the result"));
    const [fromOs, fromBell] = vi.mocked(openAutomationResult).mock.calls;
    expect(fromOs).toEqual([OTHER, "r1", undefined]);
    expect(fromBell).toEqual(fromOs);
    expect(navCalls()).toEqual([]);
  });

  it("a notification with no target reads its row and navigates nowhere", async () => {
    await mount();
    await emit({ kind: "checks-failed", title: "no route" });
    await tap(os.sent[0]);
    expect(rowOf("no route")?.read).toBe(true);
    expect(navCalls()).toEqual([]);
    expect(validateRepo).not.toHaveBeenCalled();
  });

  it("a removed worktree opens the live checkout its identity names", async () => {
    const gone = "C:/worktrees/beta-fix";
    const id = "C:/repos/beta/.git";
    vi.mocked(pathIsDir).mockImplementation(async () => true);
    vi.mocked(repoIdentity).mockImplementation(async (path: string) =>
      path === REPO ? "C:/repos/alpha/.git" : id,
    );
    await mount();
    await emit({
      kind: "ci-run",
      title: "from a worktree",
      target: { type: "run", runId: 9 },
      repoPath: gone,
    });
    expect(os.sent[0].extra?.click?.repoId).toBe(id);
    vi.mocked(validateRepo).mockImplementation(async (path: string) => {
      if (path === gone) throw new Error("not a directory");
      return { root: path, name: path.split("/").pop() } as RepoInfo;
    });
    await tap(os.sent[0]);
    expect(navs.openRun.mock.calls.map(([a]) => plainArgs(a))).toEqual([
      { repoPath: OTHER, repoName: "beta", runId: 9, carryHistory: true },
    ]);
  });

  it("a folder gone with no identity says so and leaves the row unread", async () => {
    await mount();
    await emit({
      kind: "ci-run",
      title: "gone",
      target: { type: "run", runId: 9 },
    });
    expect(os.sent[0].extra?.click?.repoId).toBeUndefined();
    vi.mocked(validateRepo).mockRejectedValue(new Error("not a directory"));
    await tap(os.sent[0]);
    expect(info.mock.calls).toEqual([
      [
        "The checkout for beta no longer exists, and no other copy was found — nothing was opened.",
      ],
    ]);
    expect(rowOf("gone")?.read).toBe(false);
    expect(navCalls()).toEqual([]);
  });
});

describe("the payload an OS notification carries", () => {
  it("names the row that was delivered, on both focus rules", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    await mount();
    const target: NotificationTarget = { type: "run", runId: 1 };
    await emit({ kind: "ci-run", title: "one", target, focus: "always" });
    await emit({ kind: "ci-run", title: "two", target, focus: "unfocused" });
    expect(os.sent).toEqual(
      ["one", "two"].map((title) => ({
        title,
        body: "body",
        extra: {
          click: {
            id: rowOf(title)?.id,
            kind: "ci-run",
            target,
            repoPath: OTHER,
            repoName: "beta",
            repoId: undefined,
          },
        },
      })),
    );
    expect(rowOf("one")?.id).toEqual(expect.any(String));
  });

  it("names the existing row when the inbox collapses the push into it", async () => {
    await mount();
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    // The gate stamps the emit and the inbox stamps the row a second later, so
    // an emit 8.5 s on is past the gate's window and inside the inbox's.
    const held = deferred<AppSettings>();
    vi.mocked(loadSettings).mockImplementationOnce(() => held.promise);
    await emit({ kind: "ci-run", title: "twice", dedupeKey: "k" });
    expect(os.sent).toEqual([]);
    vi.setSystemTime(start + 1_000);
    held.resolve(structuredClone(settings));
    await flush();
    vi.setSystemTime(start + 8_500);
    await emit({ kind: "ci-run", title: "twice", dedupeKey: "k" });
    expect(rows).toHaveLength(1);
    expect(os.sent.map((s) => s.extra?.click?.id)).toEqual([
      rows[0].id,
      rows[0].id,
    ]);
  });

  it("with the in-app channel off, the click still navigates and reads nothing", async () => {
    await mount();
    await emit({ kind: "pr-opened", title: "a bystander row" });
    settings.notifications.sources.actionRuns.inApp = false;
    await emit({
      kind: "ci-run",
      title: "os only",
      target: { type: "run", runId: 5 },
    });
    expect(rowOf("os only")).toBeUndefined();
    const click = os.sent[1].extra?.click;
    expect(click).toBeDefined();
    expect(click?.id).toBeUndefined();
    await tap(os.sent[1]);
    expect(navCalls().map(([n]) => n)).toEqual(["openRun"]);
    act(() => navs.openRun.mock.calls[0][0].onApplied());
    expect(rows.map((r) => r.read)).toEqual([false]);
  });
});

describe("an OS click that opens nothing", () => {
  const RUN: RowSpec = {
    kind: "ci-run",
    title: "a run",
    target: { type: "run", runId: 3 },
  };

  it("before the app is ready", async () => {
    await mount({ ready: false });
    await emit(RUN);
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(rowOf("a run")?.read).toBe(false);
  });

  it("while a dialog is open: the row stays unread and the toast points at it", async () => {
    await mount();
    await emit(RUN);
    const modal = openModal();
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      [
        "A dialog is open, so the notification wasn't opened. Close the dialog, then open it from the bell.",
      ],
    ]);
    expect(rowOf("a run")?.read).toBe(false);
    modal.remove();
    await tap(os.sent[0]);
    expect(navCalls().map(([n]) => n)).toEqual(["openRun"]);
  });

  it("while a dialog is open, with no row to point at", async () => {
    settings.notifications.sources.actionRuns.inApp = false;
    await mount();
    await emit(RUN);
    openModal();
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      ["A dialog is open, so the notification wasn't opened."],
    ]);
  });

  it("while a dialog is open, its row cleared before the click", async () => {
    await mount();
    await emit({ kind: "pr-opened", title: "a bystander row" });
    await emit(RUN);
    const id = os.sent[1].extra?.click?.id;
    if (id === undefined) throw new Error("no row was delivered");
    act(() => clearNotification(id));
    openModal();
    await tap(os.sent[1]);
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      ["A dialog is open, so the notification wasn't opened."],
    ]);
  });

  it("while AI features are hidden, for an AI notification only", async () => {
    await mount();
    await emit({
      kind: "agent-done",
      title: "agent",
      target: { type: "agent" },
    });
    await emit(RUN);
    settings.hideAi = true;
    act(() => {
      client.setQueryData(settingsKeys.settings, structuredClone(settings));
    });
    await flush();
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      ["AI features are hidden, so nothing was opened."],
    ]);
    expect(rowOf("agent")?.read).toBe(false);
    await tap(os.sent[1]);
    expect(navCalls().map(([n]) => n)).toEqual(["openRun"]);
  });

  it("while AI features are hidden and a dialog is open: the toast never names the bell, which hides the row", async () => {
    settings.hideAi = true;
    client.setQueryData(settingsKeys.settings, structuredClone(settings));
    await mount();
    // Hidden AI mutes this ping at the gate, so the click is one sent before.
    settings.hideAi = false;
    await emit({
      kind: "agent-done",
      title: "agent",
      target: { type: "agent" },
    });
    expect(rowOf("agent")).toBeDefined();
    openModal();
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      ["AI features are hidden, so nothing was opened."],
    ]);
  });

  it("another action, or a payload that isn't a click", async () => {
    await mount();
    await emit(RUN);
    const good = os.sent[0];
    const click = good.extra?.click;
    await report({ actionId: "dismiss", notification: good });
    for (const notification of [
      null,
      {},
      { extra: {} },
      { extra: { click: null } },
      { extra: { click: "tap" } },
      { extra: { click: { ...click, kind: 1 } } },
      { extra: { click: { ...click, repoPath: undefined } } },
      { extra: { click: { ...click, repoName: null } } },
    ])
      await report({ actionId: "tap", notification });
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(rowOf("a run")?.read).toBe(false);
    await tap(good);
    expect(navCalls().map(([n]) => n)).toEqual(["openRun"]);
  });
});

describe("an OS click and a bell click share one generation", () => {
  const BELL: RowSpec = {
    kind: "pr-opened",
    title: "from the bell",
    target: { type: "pr", kind: "remote", ref: "7" },
  };

  /** A bell click held on its folder check; answers the hold. */
  async function pendingBellClick() {
    const held = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => held.promise);
    openBell();
    fireEvent.click(await bellRow("from the bell"));
    expect(validateRepo).toHaveBeenCalledTimes(1);
    return () => held.resolve({ root: OTHER, name: "beta" } as RepoInfo);
  }

  it("a later OS click wins and the bell click never navigates", async () => {
    await mount();
    await emit(BELL);
    await emit({
      kind: "ci-run",
      title: "from the OS",
      target: { type: "run", runId: 8 },
    });
    const answer = await pendingBellClick();
    await tap(os.sent[1]);
    answer();
    await flush();
    expect(navCalls().map(([n]) => n)).toEqual(["openRun"]);
  });

  // Such a click takes no open claim, so only the shared generation retires the
  // bell's.
  it("so does one that opens no repository", async () => {
    await mount();
    await emit(BELL);
    await emit({ kind: "checks-failed", title: "no route" });
    const answer = await pendingBellClick();
    await tap(os.sent[1]);
    answer();
    await flush();
    expect(navCalls()).toEqual([]);
    expect(rowOf("from the bell")?.read).toBe(false);
  });
});

describe("the click subscription", () => {
  const tree = (strict: boolean) => {
    const inner = (
      <QueryClientProvider client={client}>
        <Clicks ready />
      </QueryClientProvider>
    );
    return strict ? <StrictMode>{inner}</StrictMode> : inner;
  };

  it("a StrictMode double mount leaves exactly one live listener", async () => {
    const gate = deferred<void>();
    os.gate = gate.promise;
    const { unmount } = render(tree(true));
    await flush();
    expect(os.listeners.size).toBe(0);
    gate.resolve();
    await flush();
    expect(os.registered).toBe(2);
    expect(os.listeners.size).toBe(1);
    unmount();
    expect(os.listeners.size).toBe(0);
  });

  it("an unmount before it resolves unsubscribes on arrival", async () => {
    const gate = deferred<void>();
    os.gate = gate.promise;
    const { unmount } = render(tree(false));
    unmount();
    gate.resolve();
    await flush();
    expect(os.registered).toBe(1);
    expect(os.listeners.size).toBe(0);
  });

  it("a failed subscribe is swallowed", async () => {
    os.fail = true;
    const { unmount } = render(tree(false));
    await flush();
    expect(os.registered).toBe(0);
    unmount();
  });
});
