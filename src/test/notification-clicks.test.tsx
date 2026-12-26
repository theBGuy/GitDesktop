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
import { refusedByHiddenAi } from "@/features/activity/open-notification";
import { useNotificationClicks } from "@/features/notifications/useNotificationClicks";
import { keepThenAddTab } from "@/features/repo-tabs/use-tab-open";
import { OpenRepoLensKeeper } from "@/features/repository/OpenRepoLensKeeper";
import { openAutomationResult } from "@/lib/automations/results";
import {
  forgeStatus,
  gitRemotes,
  pathIsDir,
  repoOriginPath,
  validateRepo,
} from "@/lib/git/api";
import { forgeStatusOptions, remotesOptions } from "@/lib/git/queries";
import {
  peekRepoIdentity,
  repoIdentity,
  repoIdentityUnmemoized,
} from "@/lib/git/repo-identity";
import type {
  ForgeStatus,
  RemoteLens,
  RepoInfo,
  RepoOrigin,
} from "@/lib/git/types";
import { LEAVE_PROMPT_ATTR } from "@/lib/hotkeys/open-modal";
import { emitNotification } from "@/lib/notifications/emit";
import { overrideForRepo } from "@/lib/notifications/overrides";
import {
  applyRepoLens,
  cachedRepoLens,
  lensKey,
} from "@/lib/repo-lens/queries";
import { loadRepoLens } from "@/lib/repo-lens/store";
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
import { registerRepoShellWarmup, useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

interface SentNotification {
  title: string;
  body?: string;
  extra?: { click?: NotificationClick };
}
type ActionListener = (event: unknown) => void;

// The plugin: what was sent, and every listener registered and not removed yet.
// `gate` holds a subscribe open, `offGate` an unsubscribe; `fail` rejects a
// subscribe.
const os = vi.hoisted(() => ({
  sent: [] as SentNotification[],
  listeners: new Set<ActionListener>(),
  registered: 0,
  gate: null as Promise<void> | null,
  offGate: null as Promise<void> | null,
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
        if (os.offGate) await os.offGate;
        os.listeners.delete(cb);
      },
    };
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitRemotes: vi.fn(),
  pathIsDir: vi.fn(),
  repoOriginPath: vi.fn(),
  validateRepo: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: vi.fn(),
  repoIdentity: vi.fn(),
  repoIdentityUnmemoized: vi.fn(),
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
// A call-through spy: which key the settings were looked up under.
vi.mock("@/lib/notifications/overrides", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/notifications/overrides")>();
  return { ...real, overrideForRepo: vi.fn(real.overrideForRepo) };
});
// A call-through spy: the lens write still lands.
vi.mock("@/lib/repo-lens/queries", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-lens/queries")>();
  return { ...real, applyRepoLens: vi.fn(real.applyRepoLens) };
});
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(),
}));
vi.mock("@/lib/automations/results", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automations/results")>()),
  openAutomationResult: vi.fn(),
}));
// Opening in a new tab stops at the add, which only a click past every refusal
// reaches.
vi.mock("@/features/repo-tabs/use-tab-open", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repo-tabs/use-tab-open")
  >()),
  keepThenAddTab: vi.fn(),
}));
// The real module registers the app's repo-shell warm-up on import; the routes
// need only its claim.
vi.mock("@/features/repository/useOpenRepoByPath", async () => {
  const { createOpenClaims } = await import(
    "@/features/repository/open-claims"
  );
  const { useUiStore: store } = await import("@/lib/stores/ui");
  const claims = createOpenClaims(() => store.getState().interactionEpoch);
  return {
    claimRepoOpen: claims.claim,
    repoOpenWatermark: claims.watermark,
    reserveRepoOpenOrder: claims.reserveOrder,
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
  "review-ready": { source: "reviews" },
};

interface RowSpec {
  kind: NotificationKind;
  title: string;
  target?: NotificationTarget;
  repoPath?: string;
  repoId?: string;
  dedupeKey?: string;
  focus?: "always" | "unfocused";
}

/** Settles the emit gate's reads and the permission check behind a ping. */
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });

function send(row: RowSpec) {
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
      repoId: row.repoId,
      target: row.target,
      dedupeKey: row.dedupeKey,
    },
    os: { title: row.title, body: "body", focus: row.focus ?? "always" },
  } as Parameters<typeof emitNotification>[0]);
}
async function emit(row: RowSpec) {
  send(row);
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

/** The dock, the click listener and the lens keeper mounted as App mounts them,
 *  alpha on screen and every navigator a spy, or the store's own under
 *  `realNavs`. */
async function mount({ ready = true, realNavs = false } = {}) {
  act(() => {
    st().openRepo({ root: REPO, name: "alpha" });
    if (realNavs) return;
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
      <OpenRepoLensKeeper />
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
      ([k, v]) => typeof v !== "function" && k !== "departure" && k !== "place",
    ),
  );

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A read that never answers. It fails once its test is over, since the emit gate's
 *  sends join a read of the same folder that is still running. */
const hung = new Set<(e: Error) => void>();
const never = () =>
  new Promise<never>((_resolve, reject) => {
    hung.add(reject);
  });
/** The `upstream` read's answer, every axis "" for a missing remote. */
const upstreamAt = (path: string): RepoOrigin => {
  const host = path && "github.com";
  return { host, path, authority: host, provider: path && "github" };
};
const FORK = { provider: "github", authenticated: true } as ForgeStatus;

/** An open dialog, Settings' unsaved-changes prompt when `leavePrompt`. */
function openModal({ leavePrompt = false } = {}) {
  const el = document.createElement("div");
  el.setAttribute("data-slot", "dialog-content");
  el.setAttribute("data-open", "");
  if (leavePrompt) el.setAttribute(LEAVE_PROMPT_ATTR, "");
  document.body.append(el);
  return el;
}

/** The user hiding AI features, as a Settings save leaves the cache. */
const hideAi = () =>
  act(() => {
    client.setQueryData(settingsKeys.settings, {
      ...structuredClone(settings),
      hideAi: true,
    });
  });
const AI_HIDDEN = [["AI features are hidden, so nothing was opened."]];
const DIALOG_OPEN = [
  [
    "A dialog is open, so the notification wasn't opened. Close the dialog, then open it from the bell.",
  ],
];

let unregisterWarmup: () => void = () => undefined;
/** Registers a repository warm-up that holds every cross-repository jump, and
 *  answers the release. */
function holdJumps() {
  const gates: (() => void)[] = [];
  unregisterWarmup = registerRepoShellWarmup(() => ({
    settled: new Promise<void>((r) => gates.push(r)),
    stillCurrent: () => true,
  }));
  return {
    held: () => gates.length,
    release: async () => {
      act(() => {
        for (const open of gates.splice(0)) open();
      });
      await flush();
    },
  };
}

/** A click's jump, for the row titled "held", held by Settings' leave guard while
 *  Settings is on screen; answers the resume. */
async function heldBySettings(
  kind: NotificationKind,
  target: NotificationTarget | undefined,
  click: "OS" | "bell" = "OS",
) {
  await mount({ realNavs: true });
  await emit({ kind, title: "held", target });
  await emit({ kind: "checks-failed", title: "no route" });
  let resume: (() => void) | undefined;
  act(() => {
    st().openSettings();
    st().setSettingsLeaveGuard((held) => {
      resume = held;
    });
  });
  if (click === "OS") await tap(os.sent[0]);
  else {
    openBell();
    fireEvent.click(await bellRow("held"));
    await flush();
  }
  expect(resume).toBeDefined();
  expect(st().view).toBe("settings");
  return () =>
    act(() => {
      st().setSettingsLeaveGuard(null);
      resume?.();
    });
}

/** One row per navigator, each for beta. */
const JUMPS: [Nav, NotificationKind, NotificationTarget][] = [
  ["openPr", "pr-opened", { type: "pr", kind: "remote", ref: "7" }],
  ["openRun", "ci-run", { type: "run", runId: 42 }],
  ["openAgentTab", "agent-done", { type: "agent" }],
  ["openRepoView", "checks-passed", { type: "repo", tab: "issues" }],
];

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
  os.offGate = null;
  os.fail = false;
  settings = structuredClone(DEFAULT_SETTINGS);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  info = vi.spyOn(toast, "info");
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(settings),
  );
  vi.mocked(pathIsDir).mockImplementation(async () => false);
  vi.mocked(repoIdentity).mockImplementation(async (path: string) => path);
  vi.mocked(peekRepoIdentity)
    .mockReset()
    .mockImplementation(() => undefined);
  vi.mocked(loadRepoLens)
    .mockReset()
    .mockImplementation(async () => "origin");
  vi.mocked(repoOriginPath)
    .mockReset()
    .mockImplementation(async () => upstreamAt("up/one"));
  vi.mocked(overrideForRepo).mockClear();
  // Git agrees with the memo unless a case says otherwise.
  vi.mocked(repoIdentityUnmemoized)
    .mockReset()
    .mockImplementation((path: string) => repoIdentity(path));
  vi.mocked(forgeStatus)
    .mockReset()
    .mockImplementation(async () => FORK);
  vi.mocked(gitRemotes)
    .mockReset()
    .mockImplementation(async () => ["origin", "upstream"]);
  vi.mocked(validateRepo).mockReset();
  vi.mocked(validateRepo).mockImplementation(
    async (path: string) =>
      ({ root: path, name: path.split("/").pop() }) as RepoInfo,
  );
  vi.mocked(applyRepoLens).mockClear();
  vi.mocked(keepThenAddTab)
    .mockReset()
    .mockImplementation(async () => "failed");
  // Shows at once, as a result this session already holds does.
  vi.mocked(openAutomationResult)
    .mockReset()
    .mockImplementation(async (_repo, _id, _repoId, mayShow) => {
      mayShow?.();
    });
});

afterEach(() => {
  for (const fail of hung) fail(new Error("the test is over"));
  hung.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  unregisterWarmup();
  Reflect.deleteProperty(document, "startViewTransition");
  for (const el of document.querySelectorAll("body > [data-slot]")) el.remove();
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    clearAllNotifications();
  });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("an OS click makes the bell row's own jump", () => {
  it.each<
    [string, NotificationKind, NotificationTarget, Nav, Record<string, unknown>]
  >([
    [
      "pr",
      "pr-opened",
      { type: "pr", kind: "remote", ref: "7" },
      "openPr",
      { ref: "7", section: "conversation", reviewId: null },
    ],
    [
      "a ready review",
      "review-ready",
      { type: "pr", kind: "remote", ref: "8" },
      "openPr",
      { ref: "8", section: "review", reviewId: null },
    ],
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
      { ref: "12", section: "conversation", reviewId: "PRR_1" },
    ],
    ["run", "ci-run", { type: "run", runId: 42 }, "openRun", { runId: 42 }],
    ["agent", "agent-done", { type: "agent" }, "openAgentTab", {}],
    [
      "repo",
      "checks-passed",
      { type: "repo", tab: "issues" },
      "openRepoView",
      { tab: "issues" },
    ],
  ])("%s", async (_n, kind, target, nav, landing) => {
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
      ...landing,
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

  it("automation-result opens the same result and reads its row as it shows", async () => {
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
    expect(fromOs).toEqual([OTHER, "r1", undefined, expect.any(Function)]);
    expect(fromBell).toEqual([...fromOs.slice(0, 3), expect.any(Function)]);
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

describe("a click opens only a folder git still says is that repository", () => {
  const STAMP = "C:/main/beta/.git";
  const STORED = "C:/wt/beta";
  const RUN: RowSpec = {
    kind: "ci-run",
    title: "stamped",
    target: { type: "run", runId: 9 },
    repoPath: STORED,
  };

  /** Mounts over a row stamped with {@link STAMP}, then leaves `live` the only
   *  folder that validates besides the one on screen, the memo still answering
   *  the stamp for it. */
  async function stampedAt(live: string) {
    settings.recentRepos = [
      { path: "C:/clones/beta", name: "beta" },
    ] as AppSettings["recentRepos"];
    vi.mocked(pathIsDir).mockImplementation(async () => true);
    vi.mocked(repoIdentity).mockImplementation(async (path: string) =>
      path === REPO ? "C:/repos/alpha/.git" : STAMP,
    );
    await mount();
    await emit(RUN);
    expect(os.sent[0].extra?.click?.repoId).toBe(STAMP);
    vi.mocked(validateRepo).mockImplementation(async (path: string) => {
      if (path !== live && path !== REPO) throw new Error("not a directory");
      return { root: path, name: path.split("/").pop() } as RepoInfo;
    });
  }

  it.each([
    ["the stored folder", STORED],
    ["the main checkout", "C:/main/beta"],
    ["a repository list entry", "C:/clones/beta"],
  ])("not %s once another repository took it over", async (_n, live) => {
    await stampedAt(live);
    vi.mocked(repoIdentityUnmemoized).mockImplementation(
      async () => "C:/someone/else/.git",
    );
    await tap(os.sent[0]);
    expect(repoIdentityUnmemoized).toHaveBeenCalledWith(live);
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      [expect.stringMatching(/^The checkout for beta no longer exists/)],
    ]);
    expect(rowOf("stamped")?.read).toBe(false);
    // The same folder opens while git still names the stamp, in either spelling.
    vi.mocked(repoIdentityUnmemoized).mockImplementation(async (path) =>
      path === REPO ? "C:/repos/alpha/.git" : String.raw`C:\main\beta\.git`,
    );
    await tap(os.sent[0]);
    expect(navs.openRun.mock.calls.map(([a]) => a.repoPath)).toEqual([live]);
  });

  it("when git's own read fails, only the stored folder still opens", async () => {
    await stampedAt(STORED);
    vi.mocked(repoIdentityUnmemoized).mockRejectedValue(
      new Error("git timed out"),
    );
    await tap(os.sent[0]);
    expect(navs.openRun.mock.calls.map(([a]) => a.repoPath)).toEqual([STORED]);
    vi.mocked(validateRepo).mockImplementation(async (path: string) => {
      if (path === STORED) throw new Error("not a directory");
      return { root: path, name: path.split("/").pop() } as RepoInfo;
    });
    await tap(os.sent[0]);
    expect(navs.openRun).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it.each<[string, string, Nav[]]>([
    ["another repository there", "C:/someone/else/.git", []],
    ["the stamp", STAMP, ["openRun"]],
    ["only the folder itself", STORED, ["openRun"]],
  ])(
    "with git silent and the memo naming %s (%s), the stored folder opens: %j",
    async (_n, known, opened) => {
      await stampedAt(STORED);
      vi.mocked(repoIdentityUnmemoized).mockRejectedValue(
        new Error("git timed out"),
      );
      vi.mocked(peekRepoIdentity).mockImplementation((path) =>
        path === STORED ? known : undefined,
      );
      await tap(os.sent[0]);
      expect(navCalls().map(([n]) => n)).toEqual(opened);
      expect(info).toHaveBeenCalledTimes(opened.length ? 0 : 1);
    },
  );

  it("a live main checkout takes the click when git finds no repository at the stored folder", async () => {
    await stampedAt(STORED);
    vi.mocked(repoIdentityUnmemoized).mockImplementation(async (path) => path);
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info).toHaveBeenCalledTimes(1);
    vi.mocked(validateRepo).mockImplementation(
      async (path: string) =>
        ({ root: path, name: path.split("/").pop() }) as RepoInfo,
    );
    vi.mocked(repoIdentityUnmemoized).mockImplementation(async (path) =>
      path === "C:/main/beta" ? STAMP : path,
    );
    await tap(os.sent[0]);
    expect(navs.openRun.mock.calls.map(([a]) => a.repoPath)).toEqual([
      "C:/main/beta",
    ]);
  });
});

describe("what a notification is stamped with as it is sent", () => {
  const FOLDER = "C:/wt/beta";
  const MEMO = "C:/main/beta/.git";
  const NOW = "C:/someone/else/.git";
  const RUN: RowSpec = {
    kind: "ci-run",
    title: "sent",
    target: { type: "run", runId: 9 },
    repoPath: FOLDER,
  };
  const UPSTREAM: RowSpec = {
    kind: "pr-opened",
    title: "sent",
    target: { type: "pr", kind: "remote", ref: "7", lens: "upstream" },
    repoPath: FOLDER,
  };

  // The memo still answers the repository the folder held before.
  beforeEach(() => {
    vi.mocked(pathIsDir).mockImplementation(async () => true);
    vi.mocked(repoIdentity).mockImplementation(async () => MEMO);
    vi.mocked(repoIdentityUnmemoized).mockImplementation(async () => NOW);
  });

  /** How often the settings had been looked up shortly before the budget's end. */
  let settingsReads = 0;
  /** The stamps the delivered row and the OS payload share. */
  function stamps() {
    const row = rowOf("sent");
    const click = os.sent[0]?.extra?.click;
    if (!row || !click) throw new Error("not delivered on both channels");
    expect(click.repoId).toBe(row.repoId);
    expect(click.target).toEqual(row.target);
    return { repoId: row.repoId, target: row.target };
  }
  const sent = async (row: RowSpec) => {
    await mount();
    await emit(row);
    return stamps();
  };
  /** Sends `row` with a read hanging: nothing ships before the budget is spent. */
  async function sentAtTheBudget(row: RowSpec) {
    await mount();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    send(row);
    await act(() => vi.advanceTimersByTimeAsync(1_400));
    settingsReads = vi.mocked(overrideForRepo).mock.calls.length;
    expect(rowOf("sent")).toBeUndefined();
    expect(os.sent).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    return stamps();
  }

  it("the repository git names now, its settings still the memo's", async () => {
    expect((await sent(RUN)).repoId).toBe(NOW);
    expect(overrideForRepo).toHaveBeenCalledExactlyOnceWith(FOLDER, MEMO);
  });

  it.each<[string, (path: string) => Promise<string>]>([
    ["git's own read fails", () => Promise.reject(new Error("git timed out"))],
    ["git finds no repository there", async (path) => path],
  ])("the memo's when %s", async (_n, answer) => {
    vi.mocked(repoIdentityUnmemoized).mockImplementation(answer);
    expect((await sent(RUN)).repoId).toBe(MEMO);
  });

  it("what the memo last held for a folder that is gone, read without git", async () => {
    vi.mocked(pathIsDir).mockImplementation(async () => false);
    vi.mocked(peekRepoIdentity).mockImplementation(() => MEMO);
    expect(await sent(UPSTREAM)).toEqual({
      repoId: MEMO,
      target: UPSTREAM.target,
    });
    expect(repoIdentity).not.toHaveBeenCalled();
    expect(repoIdentityUnmemoized).not.toHaveBeenCalled();
    expect(repoOriginPath).not.toHaveBeenCalled();
  });

  it("what the memo last held once the budget is spent", async () => {
    vi.mocked(pathIsDir).mockImplementation(never);
    vi.mocked(peekRepoIdentity).mockImplementation(() => MEMO);
    expect((await sentAtTheBudget(RUN)).repoId).toBe(MEMO);
  });

  it("git's answer without the project, when only the project is late", async () => {
    vi.mocked(repoOriginPath).mockImplementation(never);
    expect(await sentAtTheBudget(UPSTREAM)).toEqual({
      repoId: NOW,
      target: UPSTREAM.target,
    });
    expect(settingsReads).toBe(1);
  });

  it("the memo's with the project, when only git is late", async () => {
    vi.mocked(repoIdentityUnmemoized).mockImplementation(never);
    expect(await sentAtTheBudget(UPSTREAM)).toEqual({
      repoId: MEMO,
      target: { ...UPSTREAM.target, upstreamProject: "up/one" },
    });
    expect(settingsReads).toBe(1);
  });

  const clicks: [string, () => Promise<unknown>][] = [
    ["an OS click", () => tap(os.sent[0])],
    [
      "a bell click",
      async () => {
        openBell();
        fireEvent.click(await bellRow("sent"));
        await flush();
      },
    ],
  ];

  it.each(clicks)(
    "so %s opens the folder, not the old main checkout",
    async (_n, click) => {
      vi.mocked(repoIdentityUnmemoized).mockImplementation(async (path) => {
        if (path === FOLDER) return NOW;
        return path === REPO ? "C:/repos/alpha/.git" : MEMO;
      });
      expect((await sent(RUN)).repoId).toBe(NOW);
      await click();
      expect(navs.openRun.mock.calls.map(([a]) => a.repoPath)).toEqual([
        FOLDER,
      ]);
      expect(validateRepo).not.toHaveBeenCalledWith("C:/main/beta");
      expect(info).not.toHaveBeenCalled();
    },
  );

  describe("the identity its producer read as the work began", () => {
    const START = "C:/start/beta/.git";
    const PR: RowSpec = {
      kind: "review-ready",
      title: "sent",
      target: { type: "pr", kind: "remote", ref: "7", lens: "origin" },
      repoPath: FOLDER,
      repoId: START,
    };

    it("over git's answer now, with no read of its own, the settings still the memo's", async () => {
      vi.mocked(peekRepoIdentity).mockImplementation(() => MEMO);
      expect((await sent(PR)).repoId).toBe(START);
      expect(repoIdentityUnmemoized).not.toHaveBeenCalled();
      expect(validateRepo).not.toHaveBeenCalled();
      expect(overrideForRepo).toHaveBeenCalledExactlyOnceWith(FOLDER, MEMO);
    });

    it.each(clicks)(
      "so %s opens that repository's pull request, not the folder's new one",
      async (_n, click) => {
        vi.mocked(repoIdentityUnmemoized).mockImplementation(async (path) => {
          if (path === FOLDER) return NOW;
          return path === "C:/start/beta" ? START : "C:/repos/alpha/.git";
        });
        await sent(PR);
        await click();
        expect(navCalls().map(([nav, a]) => [nav, a.repoPath, a.ref])).toEqual([
          ["openPr", "C:/start/beta", "7"],
        ]);
        expect(info).not.toHaveBeenCalled();
      },
    );

    it.each<[string, string, string | undefined]>([
      ["the memo's key", MEMO, MEMO],
      ["none when the memo has only the path", FOLDER, undefined],
    ])("never on an automation result: %s", async (_n, memo, repoId) => {
      vi.mocked(repoIdentity).mockImplementation(async () => memo);
      const stamped = await sent({
        ...PR,
        target: { type: "automation-result", id: "r1" },
      });
      expect(stamped.repoId).toBe(repoId);
    });
  });

  describe("where the memo held another repository before the send", () => {
    const INSIDE = "C:/wt";
    const rootAt = (root: string) => async () => ({ root, name: "x" });
    beforeEach(() => {
      vi.mocked(peekRepoIdentity).mockImplementation(() => MEMO);
    });

    it.each<[string, () => Promise<RepoInfo>, string | undefined]>([
      ["an enclosing repository's", rootAt(INSIDE), MEMO],
      ["its own", rootAt(FOLDER), NOW],
      ["its own, spelled git's other way", rootAt(String.raw`c:\wt\BETA`), NOW],
      [
        "unreadable, which settles neither",
        () => Promise.reject(new Error("not one")),
        undefined,
      ],
    ])("the folder's root being %s", async (_n, root, repoId) => {
      vi.mocked(validateRepo).mockImplementation(root);
      expect((await sent(RUN)).repoId).toBe(repoId);
      expect(validateRepo).toHaveBeenCalledExactlyOnceWith(FOLDER);
    });

    it("compares with what it held before the send's own reads replaced it", async () => {
      let memo = MEMO;
      vi.mocked(peekRepoIdentity).mockImplementation(() => memo);
      vi.mocked(repoIdentity).mockImplementation(async () => {
        memo = NOW;
        return NOW;
      });
      vi.mocked(validateRepo).mockImplementation(rootAt(INSIDE));
      expect((await sent(RUN)).repoId).toBe(MEMO);
      expect(memo).toBe(NOW);
    });

    it("names no repository when the root is late, at the same deadline", async () => {
      vi.mocked(validateRepo).mockImplementation(never);
      expect((await sentAtTheBudget(RUN)).repoId).toBeUndefined();
    });

    describe.each([
      ["the folder its own repository", FOLDER, [FOLDER]],
      ["the folder inside another", INSIDE, []],
    ])("then, with the root unread and %s", (_l, root, opened) => {
      it.each(clicks)(
        "%s never opens the old main checkout",
        async (_n, click) => {
          vi.mocked(validateRepo).mockRejectedValue(new Error("git timed out"));
          await sent(RUN);
          vi.mocked(repoIdentityUnmemoized).mockImplementation(async (path) => {
            if (path === REPO) return "C:/repos/alpha/.git";
            return path === "C:/main/beta" ? MEMO : NOW;
          });
          vi.mocked(validateRepo).mockImplementation(
            async (path) =>
              ({
                root: path === FOLDER ? root : path,
                name: "beta",
              }) as RepoInfo,
          );
          await click();
          expect(navs.openRun.mock.calls.map(([a]) => a.repoPath)).toEqual(
            opened,
          );
          expect(info).toHaveBeenCalledTimes(opened.length ? 0 : 1);
        },
      );
    });
  });

  it.each<[string, string | undefined, string]>([
    ["git agrees with the memo", MEMO, MEMO],
    ["git agrees in the other spelling", MEMO, String.raw`C:\main\beta\.git`],
    ["the memo held nothing", undefined, NOW],
  ])("asks for no root when %s", async (_n, held, now) => {
    vi.mocked(peekRepoIdentity).mockImplementation(() => held);
    vi.mocked(repoIdentityUnmemoized).mockImplementation(async () => now);
    expect((await sent(RUN)).repoId).toBe(now);
    expect(validateRepo).not.toHaveBeenCalled();
  });

  it("one read, and the order sent, for two events in one tick with git slow", async () => {
    await mount();
    const first = deferred<string>();
    vi.mocked(repoIdentityUnmemoized)
      .mockReset()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(async () => NOW);
    send({ ...RUN, title: "one" });
    send({ ...RUN, title: "two" });
    await flush();
    expect(rows).toEqual([]);
    expect(repoIdentityUnmemoized).toHaveBeenCalledExactlyOnceWith(FOLDER);
    first.resolve(NOW);
    await flush();
    expect(os.sent.map((n) => n.title)).toEqual(["one", "two"]);
    // The inbox lists the newest first.
    expect(rows.map((r) => r.title)).toEqual(["two", "one"]);
    expect(rows.map((r) => r.repoId)).toEqual([NOW, NOW]);
    await emit({ ...RUN, title: "three" });
    expect(repoIdentityUnmemoized).toHaveBeenCalledTimes(2);
  });

  it("the order sent as well when the first root answers slowly", async () => {
    await mount();
    vi.mocked(peekRepoIdentity).mockImplementation(() => MEMO);
    const root = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => root.promise);
    send({ ...RUN, title: "one" });
    send({ ...RUN, title: "two" });
    await flush();
    root.resolve({ root: FOLDER, name: "beta" });
    await flush();
    expect(validateRepo).toHaveBeenCalledTimes(1);
    expect(os.sent.map((n) => n.title)).toEqual(["one", "two"]);
  });

  it("one folder probe, and the order sent, when the first of two in one tick is slow", async () => {
    await mount();
    const first = deferred<boolean>();
    vi.mocked(pathIsDir)
      .mockReset()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(async () => true);
    send({ ...RUN, title: "one" });
    send({ ...RUN, title: "two" });
    await flush();
    first.resolve(true);
    await flush();
    expect(os.sent.map((n) => n.title)).toEqual(["one", "two"]);
    expect(rows.map((r) => r.title)).toEqual(["two", "one"]);
    expect(pathIsDir).toHaveBeenCalledExactlyOnceWith(FOLDER);
    await emit({ ...RUN, title: "three" });
    expect(pathIsDir).toHaveBeenCalledTimes(2);
  });

  describe("a probe that outlives the budget of the send that made it", () => {
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    /** Sends "one" with `probe` in flight, until past its budget. */
    async function spent(probe: Promise<boolean>) {
      await mount();
      vi.mocked(pathIsDir)
        .mockReset()
        .mockImplementationOnce(() => probe);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      send({ ...RUN, title: "one" });
      await pass(1_600);
      expect(rowOf("one")).toBeDefined();
    }

    it("is not joined by a later send, which reads for itself", async () => {
      await spent(never());
      vi.mocked(pathIsDir).mockImplementation(async () => true);
      send({ ...RUN, title: "two" });
      await pass(10);
      expect(pathIsDir).toHaveBeenCalledTimes(2);
      expect(rowOf("two")?.repoId).toBe(NOW);
    });

    it("leaves the read that replaced it to be joined when it settles", async () => {
      const first = deferred<boolean>();
      const second = deferred<boolean>();
      await spent(first.promise);
      vi.mocked(pathIsDir).mockImplementation(() => second.promise);
      send({ ...RUN, title: "two" });
      await pass(0);
      first.resolve(true);
      await pass(0);
      send({ ...RUN, title: "three" });
      await pass(0);
      expect(pathIsDir).toHaveBeenCalledTimes(2);
      second.resolve(true);
      await pass(10);
      expect(rows.map((r) => r.title)).toEqual(["three", "two", "one"]);
    });
  });

  it("no identity for either of two events sharing a probe that fails", async () => {
    await mount();
    vi.mocked(pathIsDir)
      .mockReset()
      .mockRejectedValueOnce(new Error("no answer"));
    send({ ...RUN, title: "one" });
    send({ ...RUN, title: "two" });
    await flush();
    expect(rows.map((r) => r.repoId)).toEqual([undefined, undefined]);
    expect(pathIsDir).toHaveBeenCalledTimes(1);
    expect(repoIdentityUnmemoized).not.toHaveBeenCalled();
  });

  it("a probe and a read of its own for each folder", async () => {
    await mount();
    vi.mocked(pathIsDir).mockClear();
    vi.mocked(repoIdentityUnmemoized).mockImplementation(
      async (path) => `${path}/.git`,
    );
    send({ ...RUN, title: "one" });
    send({ ...RUN, title: "two", repoPath: "C:/wt/gamma" });
    await flush();
    expect(rowOf("one")?.repoId).toBe("C:/wt/beta/.git");
    expect(rowOf("two")?.repoId).toBe("C:/wt/gamma/.git");
    expect(vi.mocked(pathIsDir).mock.calls).toEqual([
      [FOLDER],
      ["C:/wt/gamma"],
    ]);
  });

  it("the memo's, within one budget, when the folder answers late and git never does", async () => {
    vi.mocked(pathIsDir).mockImplementation(
      () => new Promise((r) => setTimeout(() => r(true), 1_000)),
    );
    vi.mocked(repoIdentityUnmemoized).mockImplementation(never);
    expect((await sentAtTheBudget(RUN)).repoId).toBe(MEMO);
  });

  it("the memo's for an automation result, which is saved under it", async () => {
    const { repoId } = await sent({
      kind: "review-posted",
      title: "sent",
      target: { type: "automation-result", id: "r1" },
      repoPath: FOLDER,
    });
    expect(repoId).toBe(MEMO);
  });

  it("the project its upstream remote names", async () => {
    expect((await sent(UPSTREAM)).target).toEqual({
      ...UPSTREAM.target,
      upstreamProject: "up/one",
    });
    expect(repoOriginPath).toHaveBeenCalledExactlyOnceWith(FOLDER, "upstream");
  });

  it("the project its producer already named, the remote unread", async () => {
    const target = {
      ...UPSTREAM.target,
      upstreamProject: "up/zero",
    } as NotificationTarget;
    expect((await sent({ ...UPSTREAM, target })).target).toEqual(target);
    expect(repoOriginPath).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<RepoOrigin>]>([
    ["there is no upstream remote", async () => upstreamAt("")],
    ["the read fails", () => Promise.reject(new Error("git is locked"))],
  ])("no project when %s", async (_n, answer) => {
    vi.mocked(repoOriginPath).mockImplementation(answer);
    const { target } = await sent(UPSTREAM);
    expect(target).not.toHaveProperty("upstreamProject");
    expect(target).toEqual(UPSTREAM.target);
  });

  it.each<[string, NotificationTarget]>([
    [
      "an origin pull request",
      { type: "pr", kind: "remote", ref: "7", lens: "origin" },
    ],
    ["one with no lens", { type: "pr", kind: "remote", ref: "7" }],
    ["a local one", { type: "pr", kind: "local", ref: "7", lens: "upstream" }],
  ])("no project for %s, read or stamped", async (_n, target) => {
    expect((await sent({ ...UPSTREAM, target })).target).toEqual(target);
    expect(repoOriginPath).not.toHaveBeenCalled();
  });
});

describe("an upstream pull request opens only where its view resolves upstream", () => {
  const UPSTREAM: RowSpec = {
    kind: "pr-opened",
    title: "upstream pr",
    target: { type: "pr", kind: "remote", ref: "7", lens: "upstream" },
  };
  const clicks: [string, () => Promise<unknown>][] = [
    ["an OS click", () => tap(os.sent[0])],
    [
      "a bell click",
      async () => {
        openBell();
        fireEvent.click(await bellRow("upstream pr"));
        await flush();
      },
    ],
  ];

  it.each(clicks)("%s with the remote gone", async (_n, click) => {
    await mount();
    await emit(UPSTREAM);
    // Cached before the remote was removed: only the fresh read can tell.
    client.setQueryData(remotesOptions(OTHER).queryKey, ["origin", "upstream"]);
    vi.mocked(gitRemotes).mockImplementation(async () => ["origin"]);
    await click();
    expect(gitRemotes).toHaveBeenCalledExactlyOnceWith(OTHER);
    expect(navCalls()).toEqual([]);
    expect(applyRepoLens).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([
      [
        "This pull request is in the upstream repository, and beta has no upstream remote now, so nothing was opened.",
      ],
    ]);
    expect(rowOf("upstream pr")?.read).toBe(false);
  });

  const REFUSED = {
    rateLimited:
      "This pull request is in the upstream repository, and beta can't be checked while GitHub's API rate limit is in effect, so nothing was opened. Try again later.",
    unconfirmed:
      "This pull request is in the upstream repository, and GitDesktop couldn't confirm access to GitHub for beta, so nothing was opened. Check your GitHub sign-in.",
    notGitHub:
      "This pull request is in the upstream repository, and beta isn't a GitHub repository now, so nothing was opened.",
    late: "This pull request is in the upstream repository, and beta couldn't be checked in time, so nothing was opened. Try again.",
    noRemote:
      "This pull request is in the upstream repository, and beta has no upstream remote now, so nothing was opened.",
    unread:
      "This pull request is in the upstream repository, and beta has to be checked with GitHub again, so nothing was opened. Try again.",
  };

  it("waits for a cold forge status, then lands with the view on upstream", async () => {
    await mount({ realNavs: true });
    await emit(UPSTREAM);
    const status = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockImplementation(() => status.promise);
    await tap(os.sent[0]);
    expect(forgeStatus).toHaveBeenCalledExactlyOnceWith(OTHER);
    expect(st()).toMatchObject({ repoPath: REPO, selectedPr: null });
    expect(info).not.toHaveBeenCalled();
    const atLanding: string[] = [];
    const stop = useUiStore.subscribe((s, prev) => {
      if (s.repoPath === OTHER && prev.repoPath !== OTHER)
        atLanding.push(cachedRepoLens(client, OTHER));
    });
    status.resolve(FORK);
    await flush();
    stop();
    expect(atLanding).toEqual(["upstream"]);
    expect(st()).toMatchObject({
      repoPath: OTHER,
      selectedPr: { kind: "remote", id: "7" },
    });
    expect(rowOf("upstream pr")?.read).toBe(true);
  });

  it.each<[keyof typeof REFUSED, Partial<ForgeStatus>]>([
    ["unconfirmed", { provider: "github", authenticated: false }],
    ["unconfirmed", { provider: null, authenticated: false }],
    ["unconfirmed", { provider: null, installed: false, authenticated: false }],
    [
      "rateLimited",
      { provider: null, authenticated: true, probeError: "rateLimited" },
    ],
    ["notGitHub", { provider: "gitlab", authenticated: true }],
  ])("refuses %s for a status of %j", async (reason, status) => {
    await mount();
    await emit(UPSTREAM);
    vi.mocked(forgeStatus).mockResolvedValue(status as ForgeStatus);
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([[REFUSED[reason]]]);
    expect(rowOf("upstream pr")?.read).toBe(false);
  });

  it("refuses with the error when the forge status can't be read", async () => {
    const error = vi.spyOn(toast, "error");
    await mount();
    await emit(UPSTREAM);
    vi.mocked(forgeStatus).mockRejectedValue(new Error("no route to host"));
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(error.mock.calls.map(([title]) => title)).toEqual([
      "no route to host",
    ]);
    expect(rowOf("upstream pr")?.read).toBe(false);
  });

  it("gives up after five seconds, and a second click finds the late answer", async () => {
    await mount();
    await emit(UPSTREAM);
    const status = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockImplementation(() => status.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    act(() => {
      for (const cb of [...os.listeners])
        cb({ actionId: "tap", inputValue: null, notification: os.sent[0] });
    });
    await act(() => vi.advanceTimersByTimeAsync(4_900));
    expect(forgeStatus).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(info.mock.calls).toEqual([[REFUSED.late]]);
    vi.useRealTimers();
    status.resolve(FORK);
    await flush();
    expect(navCalls()).toEqual([]);
    expect(rowOf("upstream pr")?.read).toBe(false);
    await tap(os.sent[0]);
    expect(navCalls().map(([n]) => n)).toEqual(["openPr"]);
    expect(forgeStatus).toHaveBeenCalledTimes(1);
  });

  it("gives up on slow remotes too, with a passing status cached", async () => {
    await mount();
    await emit(UPSTREAM);
    client.setQueryData(forgeStatusOptions(OTHER).queryKey, FORK);
    vi.mocked(gitRemotes).mockImplementation(
      () => new Promise(() => undefined),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    act(() => {
      for (const cb of [...os.listeners])
        cb({ actionId: "tap", inputValue: null, notification: os.sent[0] });
    });
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(forgeStatus).not.toHaveBeenCalled();
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([[REFUSED.late]]);
    expect(rowOf("upstream pr")?.read).toBe(false);
  });

  it("asks the forge again only when the cached status shuts the gate", async () => {
    await mount();
    await emit(UPSTREAM);
    // Cached long ago: a passing status is used at any age.
    client.setQueryData(forgeStatusOptions(OTHER).queryKey, FORK, {
      updatedAt: 1,
    });
    await tap(os.sent[0]);
    expect(navs.openPr).toHaveBeenCalledTimes(1);
    expect(forgeStatus).not.toHaveBeenCalled();
    client.setQueryData(forgeStatusOptions(OTHER).queryKey, {
      ...FORK,
      authenticated: false,
    });
    await tap(os.sent[0]);
    expect(forgeStatus).toHaveBeenCalledExactlyOnceWith(OTHER);
    expect(navs.openPr).toHaveBeenCalledTimes(2);
    expect(info).not.toHaveBeenCalled();
  });

  it.each<["noRemote" | "unread", () => void]>([
    [
      "noRemote",
      () => client.setQueryData(remotesOptions(OTHER).queryKey, ["origin"]),
    ],
    [
      "unread",
      () =>
        client.removeQueries({ queryKey: forgeStatusOptions(OTHER).queryKey }),
    ],
  ])(
    "refuses %s once when it changes while a warm-up holds the jump",
    async (reason, change) => {
      await mount({ realNavs: true });
      await emit(UPSTREAM);
      const jumps = holdJumps();
      await tap(os.sent[0]);
      expect(jumps.held()).toBe(1);
      change();
      await jumps.release();
      expect(st()).toMatchObject({ repoPath: REPO, selectedPr: null });
      expect(info.mock.calls).toEqual([[REFUSED[reason]]]);
      expect(applyRepoLens).not.toHaveBeenCalled();
      expect(rowOf("upstream pr")?.read).toBe(false);
    },
  );

  it("refuses once when the remote goes while Settings holds the jump", async () => {
    const resume = await heldBySettings("pr-opened", UPSTREAM.target);
    client.setQueryData(remotesOptions(OTHER).queryKey, ["origin"]);
    resume();
    expect(st()).toMatchObject({ view: "settings", repoPath: REPO });
    expect(info.mock.calls).toEqual([[REFUSED.noRemote]]);
    expect(applyRepoLens).not.toHaveBeenCalled();
    expect(rowOf("held")?.read).toBe(false);
  });

  it.each(clicks)("%s whose remotes read fails", async (_n, click) => {
    const error = vi.spyOn(toast, "error");
    await mount();
    await emit(UPSTREAM);
    vi.mocked(gitRemotes).mockRejectedValue(new Error("git is locked"));
    await click();
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(error.mock.calls.map(([title]) => title)).toEqual(["git is locked"]);
    expect(rowOf("upstream pr")?.read).toBe(false);
  });

  it.each(clicks)("%s with the remote present lands", async (_n, click) => {
    await mount();
    await emit(UPSTREAM);
    await click();
    expect(gitRemotes).toHaveBeenCalledExactlyOnceWith(OTHER);
    expect(navCalls().map(([n]) => n)).toEqual(["openPr"]);
    navs.openPr.mock.calls[0][0].beforeSelect();
    expect(vi.mocked(applyRepoLens).mock.calls.map((c) => c[2])).toEqual([
      "upstream",
    ]);
  });

  const stamped = (upstreamProject: unknown) =>
    ({
      ...UPSTREAM,
      target: { ...UPSTREAM.target, upstreamProject },
    }) as RowSpec;

  it.each(clicks)("%s in the project it was sent for", async (_n, click) => {
    await mount();
    await emit(stamped("up/one"));
    vi.mocked(repoOriginPath).mockImplementation(async () =>
      upstreamAt("Up/ONE"),
    );
    await click();
    // The project comes from `upstream`, the provider from `origin`, in either order.
    const reads = vi.mocked(repoOriginPath).mock.calls;
    expect(reads).toHaveLength(2);
    expect(reads).toContainEqual([OTHER, "upstream"]);
    expect(reads).toContainEqual([OTHER]);
    expect(navCalls().map(([n]) => n)).toEqual(["openPr"]);
    expect(info).not.toHaveBeenCalled();
  });

  it.each(clicks)("%s once the remote names another", async (_n, click) => {
    await mount();
    await emit(stamped("up/one"));
    vi.mocked(repoOriginPath).mockImplementation(async () =>
      upstreamAt("up/two"),
    );
    await click();
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      [
        "This notification is about up/one, and beta's upstream remote now points to up/two, so nothing was opened.",
      ],
    ]);
    expect(rowOf("upstream pr")?.read).toBe(false);
  });

  it.each([
    ["no stamp", undefined],
    ["an empty stamp", ""],
    ["a stamp that is no string", 7],
    ["a null stamp", null],
  ])(
    "a click with %s lands whatever project the remote names",
    async (_n, stamp) => {
      await mount();
      await emit(stamped(stamp));
      vi.mocked(repoOriginPath).mockImplementation(async () =>
        upstreamAt("up/two"),
      );
      await tap(os.sent[0]);
      expect(navCalls().map(([n]) => n)).toEqual(["openPr"]);
      expect(info).not.toHaveBeenCalled();
    },
  );

  describe.each([
    ["gitlab", "up/one"],
    ["gitlab", undefined],
    ["bitbucket", "up/one"],
    ["bitbucket", undefined],
  ])("with origin on %s now and the project stamped %s", (provider, stamp) => {
    it.each(clicks)("%s is refused", async (_n, click) => {
      await mount();
      await emit(stamped(stamp));
      // The cached status can still be from before the move.
      client.setQueryData(forgeStatusOptions(OTHER).queryKey, FORK);
      vi.mocked(repoOriginPath).mockImplementation(async () => ({
        ...upstreamAt("up/two"),
        provider,
      }));
      await click();
      expect(forgeStatus).not.toHaveBeenCalled();
      expect(navCalls()).toEqual([]);
      expect(info.mock.calls).toEqual([[REFUSED.notGitHub]]);
      expect(rowOf("upstream pr")?.read).toBe(false);
    });
  });

  it.each([
    ["gitlab", 0],
    ["bitbucket", 0],
    ["github", 1],
  ])(
    "a middle-click with origin on %s adds %i tabs",
    async (provider, added) => {
      await mount();
      await emit(UPSTREAM);
      vi.mocked(repoOriginPath).mockImplementation(async () => ({
        ...upstreamAt("up/one"),
        provider,
      }));
      openBell();
      const row = await bellRow("upstream pr");
      act(() => {
        row.dispatchEvent(
          new MouseEvent("auxclick", {
            bubbles: true,
            cancelable: true,
            button: 1,
          }),
        );
      });
      await flush();
      expect(keepThenAddTab).toHaveBeenCalledTimes(added);
      expect(info.mock.calls).toEqual(added ? [] : [[REFUSED.notGitHub]]);
      expect(rowOf("upstream pr")?.read).toBe(false);
    },
  );

  /** An `upstream` that names a local folder rejects its own read alone. */
  const upstreamUnread =
    (provider: string) =>
    async (_repo: string, remote?: string): Promise<RepoOrigin> => {
      if (remote === "upstream") throw new Error("git is locked");
      return { ...upstreamAt("me/fork"), provider };
    };

  it.each(clicks)(
    "%s with upstream unreadable and origin on GitLab is refused",
    async (_n, click) => {
      await mount();
      await emit(UPSTREAM);
      client.setQueryData(forgeStatusOptions(OTHER).queryKey, FORK);
      vi.mocked(repoOriginPath).mockImplementation(upstreamUnread("gitlab"));
      await click();
      expect(navCalls()).toEqual([]);
      expect(info.mock.calls).toEqual([[REFUSED.notGitHub]]);
      expect(rowOf("upstream pr")?.read).toBe(false);
    },
  );

  it.each<[string, () => Promise<RepoOrigin>]>([
    ["fails", () => Promise.reject(new Error("git is locked"))],
    ["answers no provider", async () => upstreamAt("")],
    ["never answers", never],
  ])(
    "the upstream read's GitLab is refused when the origin read %s",
    async (_n, origin) => {
      await mount();
      await emit(UPSTREAM);
      client.setQueryData(forgeStatusOptions(OTHER).queryKey, FORK);
      vi.mocked(repoOriginPath).mockImplementation(async (_repo, remote) =>
        remote === "upstream"
          ? { ...upstreamAt("up/one"), provider: "gitlab" }
          : origin(),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      act(() => {
        for (const cb of [...os.listeners])
          cb({ actionId: "tap", inputValue: null, notification: os.sent[0] });
      });
      await act(() => vi.advanceTimersByTimeAsync(5_100));
      expect(navCalls()).toEqual([]);
      expect(info.mock.calls).toEqual([[REFUSED.notGitHub]]);
      expect(rowOf("upstream pr")?.read).toBe(false);
    },
  );

  it("an origin that answers no provider stops nothing", async () => {
    await mount();
    await emit(UPSTREAM);
    vi.mocked(repoOriginPath).mockImplementation(upstreamUnread(""));
    await tap(os.sent[0]);
    expect(navCalls().map(([n]) => n)).toEqual(["openPr"]);
  });

  it("with no project stamped, a failed remote read stops nothing", async () => {
    await mount();
    await emit(UPSTREAM);
    vi.mocked(repoOriginPath).mockImplementation(upstreamUnread("github"));
    await tap(os.sent[0]);
    expect(navCalls().map(([n]) => n)).toEqual(["openPr"]);
    expect(info).not.toHaveBeenCalled();
  });

  it("with no project stamped, a remote that never answers is waited for, then ignored", async () => {
    await mount();
    await emit(UPSTREAM);
    vi.mocked(repoOriginPath).mockImplementation(never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    act(() => {
      for (const cb of [...os.listeners])
        cb({ actionId: "tap", inputValue: null, notification: os.sent[0] });
    });
    await act(() => vi.advanceTimersByTimeAsync(4_900));
    expect(navCalls()).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(navCalls().map(([n]) => n)).toEqual(["openPr"]);
    expect(info).not.toHaveBeenCalled();
  });

  describe.each([
    ["gone from the list too", ["origin"]],
    ["still listed", ["origin", "upstream"]],
  ])("stamped, with no upstream address and the remote %s", (_l, remotes) => {
    it.each(clicks)("%s", async (_n, click) => {
      await mount();
      await emit(stamped("up/one"));
      vi.mocked(gitRemotes).mockImplementation(async () => remotes);
      vi.mocked(repoOriginPath).mockImplementation(async () => upstreamAt(""));
      await click();
      expect(navCalls()).toEqual([]);
      expect(info.mock.calls).toEqual([[REFUSED.noRemote]]);
      expect(rowOf("upstream pr")?.read).toBe(false);
    });
  });

  it("gives up on a slow project read in the same five seconds", async () => {
    await mount();
    await emit(stamped("up/one"));
    vi.mocked(repoOriginPath).mockImplementation(never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    act(() => {
      for (const cb of [...os.listeners])
        cb({ actionId: "tap", inputValue: null, notification: os.sent[0] });
    });
    await act(() => vi.advanceTimersByTimeAsync(4_900));
    expect(info).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([[REFUSED.late]]);
    expect(rowOf("upstream pr")?.read).toBe(false);
  });

  it("refuses with the error when the project can't be read", async () => {
    const error = vi.spyOn(toast, "error");
    await mount();
    await emit(stamped("up/one"));
    vi.mocked(repoOriginPath).mockImplementation(upstreamUnread("github"));
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(error.mock.calls.map(([title]) => title)).toEqual(["git is locked"]);
    expect(rowOf("upstream pr")?.read).toBe(false);
  });

  it("keeps its lens when the stored one, still being read, answers later", async () => {
    const error = vi.spyOn(toast, "error");
    const stored = deferred<RemoteLens>();
    vi.mocked(loadRepoLens).mockImplementation(() => stored.promise);
    await mount({ realNavs: true });
    await emit({ ...UPSTREAM, repoPath: REPO });
    expect(loadRepoLens).toHaveBeenCalledExactlyOnceWith(REPO);
    await tap(os.sent[0]);
    expect(st().selectedPr).toEqual({ kind: "remote", id: "7" });
    expect(cachedRepoLens(client, REPO)).toBe("upstream");
    stored.resolve("origin");
    await flush();
    expect(cachedRepoLens(client, REPO)).toBe("upstream");
    expect(st().selectedPr).toEqual({ kind: "remote", id: "7" });
    expect(loadRepoLens).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it("lands on upstream and stays there over a lens entry marked for a re-read", async () => {
    await mount({ realNavs: true });
    await emit(UPSTREAM);
    client.setQueryData(lensKey(OTHER), "upstream");
    vi.mocked(loadRepoLens).mockClear();
    await act(() =>
      client.invalidateQueries({ queryKey: lensKey(OTHER), exact: true }),
    );
    expect(client.getQueryState(lensKey(OTHER))?.isInvalidated).toBe(true);
    await tap(os.sent[0]);
    await flush();
    expect(st()).toMatchObject({
      repoPath: OTHER,
      selectedPr: { kind: "remote", id: "7" },
    });
    // The keeper observes the entry as a mounted view does.
    expect(
      client
        .getQueryCache()
        .find({ queryKey: lensKey(OTHER) })
        ?.getObserversCount(),
    ).toBe(1);
    expect(loadRepoLens).not.toHaveBeenCalled();
    expect(cachedRepoLens(client, OTHER)).toBe("upstream");
  });

  it("says nothing for a click the user moved on from during the read", async () => {
    await mount();
    await emit(UPSTREAM);
    const held = deferred<string[]>();
    vi.mocked(gitRemotes).mockImplementation(() => held.promise);
    await tap(os.sent[0]);
    expect(gitRemotes).toHaveBeenCalledTimes(1);
    act(() => st().noteUserInteraction());
    held.resolve(["origin"]);
    await flush();
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });

  it.each<[string, NotificationKind, NotificationTarget]>([
    [
      "an origin pull request",
      "pr-opened",
      { type: "pr", kind: "remote", ref: "7", lens: "origin" },
    ],
    [
      "a pull request with no lens",
      "pr-opened",
      { type: "pr", kind: "remote", ref: "7" },
    ],
    [
      "a local pull request",
      "pr-opened",
      { type: "pr", kind: "local", ref: "7", lens: "upstream" },
    ],
    ...JUMPS.slice(1).map(
      ([nav, kind, target]) =>
        [nav, kind, target] as [string, NotificationKind, NotificationTarget],
    ),
  ])("%s reads neither the remotes nor the forge", async (_n, kind, target) => {
    await mount();
    await emit({ kind, title: "no read", target });
    await tap(os.sent[0]);
    expect(navCalls()).toHaveLength(1);
    expect(gitRemotes).not.toHaveBeenCalled();
    expect(forgeStatus).not.toHaveBeenCalled();
    expect(repoOriginPath).not.toHaveBeenCalled();
  });
});

describe("a stored row whose kind is a name every object inherits", () => {
  /** A row as a stored one hydrates, its kind any string. */
  const stored = (kind: string) =>
    emitNotification({
      source: "prActivity",
      row: {
        kind: kind as NotificationKind,
        tone: "info",
        title: `a ${kind} row`,
        repoPath: OTHER,
        repoName: "beta",
        target: { type: "pr", kind: "remote", ref: "7" },
      },
    });
  const icon = async (kind: string) =>
    (await bellRow(`a ${kind} row`)).querySelector("svg")?.outerHTML;

  it("lands with no section, under its tone's icon", async () => {
    await mount();
    for (const kind of ["constructor", "no-such-kind", "pr-opened"])
      stored(kind);
    await flush();
    openBell();
    expect(await icon("constructor")).toBe(await icon("no-such-kind"));
    expect(await icon("constructor")).not.toBe(await icon("pr-opened"));
    fireEvent.click(await bellRow("a constructor row"));
    await flush();
    openBell();
    fireEvent.click(await bellRow("a pr-opened row"));
    await flush();
    expect(navs.openPr.mock.calls.map(([a]) => a.section)).toEqual([
      null,
      "conversation",
    ]);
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
    const inbox = rows;
    await tap(os.sent[1]);
    expect(navCalls().map(([n]) => n)).toEqual(["openRun"]);
    act(() => navs.openRun.mock.calls[0][0].onApplied());
    expect(rows.map((r) => r.read)).toEqual([false]);
    expect(rows).toBe(inbox);
  });

  it("a click whose row is already read, or cleared, still navigates and leaves the inbox alone", async () => {
    await mount();
    await emit({ kind: "pr-opened", title: "a bystander row" });
    await emit({
      kind: "ci-run",
      title: "clicked twice",
      target: { type: "run", runId: 5 },
    });
    const land = async () => {
      await tap(os.sent[1]);
      act(() => navs.openRun.mock.lastCall?.[0].onApplied());
    };
    await land();
    expect(rowOf("clicked twice")?.read).toBe(true);
    const read = rows;
    await land();
    expect(rows).toBe(read);
    const id = rowOf("clicked twice")?.id;
    if (id === undefined) throw new Error("no row was delivered");
    act(() => clearNotification(id));
    const cleared = rows;
    expect(cleared.map((r) => r.title)).toEqual(["a bystander row"]);
    act(() => clearNotification(id));
    expect(rows).toBe(cleared);
    await land();
    expect(rows).toBe(cleared);
    expect(navs.openRun).toHaveBeenCalledTimes(3);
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
    // Refused at the click, ahead of the folder check.
    expect(validateRepo).not.toHaveBeenCalled();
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

  // A failed commit review with nothing saved has a row and no target.
  it("while a dialog is open, with nothing to open: it reads its row and says nothing", async () => {
    await mount();
    await emit({ kind: "checks-failed", title: "no route" });
    openModal();
    await tap(os.sent[0]);
    expect(rowOf("no route")?.read).toBe(true);
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });

  it("while a dialog is open, for an automation result", async () => {
    await mount();
    await emit({
      kind: "review-posted",
      title: "the result",
      target: { type: "automation-result", id: "r1" },
    });
    openModal();
    await tap(os.sent[0]);
    expect(openAutomationResult).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    expect(rowOf("the result")?.read).toBe(false);
  });

  it("while settings are still loading, when hidden AI isn't known yet", async () => {
    await mount();
    await emit({
      kind: "agent-done",
      title: "agent",
      target: { type: "agent" },
    });
    // The webview reloaded: nothing cached, and the read still running.
    const held = deferred<AppSettings>();
    vi.mocked(loadSettings).mockImplementation(() => held.promise);
    act(() => {
      void client.resetQueries({ queryKey: settingsKeys.settings });
    });
    await flush();
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(rowOf("agent")?.read).toBe(false);
    held.resolve(structuredClone(settings));
    await flush();
    await tap(os.sent[0]);
    expect(navCalls().map(([n]) => n)).toEqual(["openAgentTab"]);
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

describe("a dialog opened while a click is still resolving", () => {
  const RUN: RowSpec = {
    kind: "ci-run",
    title: "a run",
    target: { type: "run", runId: 3 },
  };

  /** Makes `click` with its folder check held, opens a dialog under it, then
   *  answers the check. */
  async function dialogDuring(click: () => Promise<unknown>) {
    const held = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => held.promise);
    await click();
    expect(validateRepo).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
    openModal();
    held.resolve({ root: OTHER, name: "beta" } as RepoInfo);
    await flush();
  }

  it("refuses an OS click once, and its row stays unread", async () => {
    await mount();
    await emit(RUN);
    await dialogDuring(() => tap(os.sent[0]));
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      [
        "A dialog is open, so the notification wasn't opened. Close the dialog, then open it from the bell.",
      ],
    ]);
    expect(rowOf("a run")?.read).toBe(false);
  });

  it("refuses an OS click with no row", async () => {
    settings.notifications.sources.actionRuns.inApp = false;
    await mount();
    await emit(RUN);
    await dialogDuring(() => tap(os.sent[0]));
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual([
      ["A dialog is open, so the notification wasn't opened."],
    ]);
  });

  it("says nothing for an OS click the user has moved on from", async () => {
    await mount();
    await emit(RUN);
    await dialogDuring(async () => {
      await tap(os.sent[0]);
      act(() => st().noteUserInteraction());
    });
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });

  it("refuses a bell click once as well, before any jump", async () => {
    await mount();
    await emit(RUN);
    openBell();
    const row = await bellRow("a run");
    await dialogDuring(async () => fireEvent.click(row));
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual(DIALOG_OPEN);
    expect(rowOf("a run")?.read).toBe(false);
  });

  it("lands a bell click whose dialog opened and closed while its jump was held", async () => {
    await mount({ realNavs: true });
    await emit(RUN);
    const jumps = holdJumps();
    openBell();
    fireEvent.click(await bellRow("a run"));
    await flush();
    expect(jumps.held()).toBe(1);
    openModal().remove();
    await jumps.release();
    expect(st().repoPath).toBe(OTHER);
    expect(info).not.toHaveBeenCalled();
  });

  it("refuses an automation result, an OS click's and a bell click's", async () => {
    // Held on its disk read: the test asks for it.
    vi.mocked(openAutomationResult).mockImplementation(async () => undefined);
    await mount();
    await emit({
      kind: "review-posted",
      title: "the result",
      target: { type: "automation-result", id: "r1" },
    });
    await tap(os.sent[0]);
    const modal = openModal();
    const shows = (i: number) => {
      let answer: boolean | undefined;
      act(() => {
        answer = vi.mocked(openAutomationResult).mock.calls[i][3]?.();
      });
      return answer;
    };
    expect(shows(0)).toBe(false);
    expect(info).toHaveBeenCalledTimes(1);
    expect(rowOf("the result")?.read).toBe(false);
    openBell();
    fireEvent.click(await bellRow("the result"));
    // The bell's click retired it, so it no longer reaches the dialog's toast.
    expect(shows(0)).toBe(false);
    expect(info).toHaveBeenCalledTimes(1);
    expect(shows(1)).toBe(false);
    expect(info.mock.calls).toEqual([...DIALOG_OPEN, ...DIALOG_OPEN]);
    expect(rowOf("the result")?.read).toBe(false);
    modal.remove();
    expect(shows(1)).toBe(true);
    expect(rowOf("the result")?.read).toBe(true);
  });
});

describe("a dialog opened while the navigator holds a click's jump", () => {
  it.each(JUMPS)("refuses %s once", async (_nav, kind, target) => {
    await mount({ realNavs: true });
    await emit({ kind, title: "held", target });
    const jumps = holdJumps();
    await tap(os.sent[0]);
    expect(jumps.held()).toBe(1);
    const modal = openModal();
    await jumps.release();
    expect(info.mock.calls).toEqual(DIALOG_OPEN);
    expect(st().repoPath).toBe(REPO);
    expect(rowOf("held")?.read).toBe(false);
    // The same click lands with the dialog gone.
    modal.remove();
    await tap(os.sent[0]);
    await jumps.release();
    expect(st().repoPath).toBe(OTHER);
    expect(rowOf("held")?.read).toBe(true);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("refuses once when it opens between the hold and the landing", async () => {
    await mount({ realNavs: true });
    await emit({ kind: "ci-run", title: "held", target: JUMPS[1][2] });
    const jumps = holdJumps();
    const landings: (() => void)[] = [];
    Object.assign(document, {
      startViewTransition: (update: () => void) => {
        landings.push(update);
        return {
          ready: Promise.resolve(),
          finished: Promise.resolve(),
          skipTransition: () => undefined,
        };
      },
    });
    await tap(os.sent[0]);
    await jumps.release();
    expect(landings).toHaveLength(1);
    expect(info).not.toHaveBeenCalled();
    openModal();
    act(() => landings[0]());
    expect(info.mock.calls).toEqual(DIALOG_OPEN);
    expect(st().repoPath).toBe(REPO);
    expect(rowOf("held")?.read).toBe(false);
  });

  it("says nothing for a jump the user moved on from", async () => {
    await mount({ realNavs: true });
    await emit({ kind: "ci-run", title: "held", target: JUMPS[1][2] });
    const jumps = holdJumps();
    await tap(os.sent[0]);
    openModal();
    act(() => st().noteUserInteraction());
    await jumps.release();
    expect(st().repoPath).toBe(REPO);
    expect(info).not.toHaveBeenCalled();
  });

  it("refuses a bell click's jump once too", async () => {
    await mount({ realNavs: true });
    await emit({ kind: "ci-run", title: "held", target: JUMPS[1][2] });
    const jumps = holdJumps();
    openBell();
    fireEvent.click(await bellRow("held"));
    await flush();
    openModal();
    await jumps.release();
    expect(st().repoPath).toBe(REPO);
    expect(info.mock.calls).toEqual(DIALOG_OPEN);
    expect(rowOf("held")?.read).toBe(false);
  });
});

describe("a click's jump Settings held", () => {
  // The prompt's answer resumes the jump in the tick it closes, so its element is
  // still open as the jump lands.
  it.each(JUMPS)(
    "lands %s while the answered prompt is still on screen",
    async (_nav, kind, target) => {
      const resume = await heldBySettings(kind, target);
      openModal({ leavePrompt: true });
      resume();
      expect(info).not.toHaveBeenCalled();
      expect(st()).toMatchObject({ view: "repo", repoPath: OTHER });
      expect(rowOf("held")?.read).toBe(true);
    },
  );

  it("lands a bell click's as well", async () => {
    const resume = await heldBySettings("ci-run", JUMPS[1][2], "bell");
    openModal({ leavePrompt: true });
    resume();
    expect(info).not.toHaveBeenCalled();
    expect(st()).toMatchObject({ view: "repo", repoPath: OTHER });
  });

  // Settings holds a jump in silence while a save is writing.
  it.each<["OS" | "bell", string, boolean]>([
    ["OS", "in silence, under another dialog", false],
    ["bell", "in silence, under another dialog", false],
    ["OS", "behind the prompt, with another dialog open too", true],
  ])("refuses a jump from the %s once, %s", async (click, _n, leavePrompt) => {
    const resume = await heldBySettings("ci-run", JUMPS[1][2], click);
    if (leavePrompt) openModal({ leavePrompt });
    openModal();
    resume();
    expect(info.mock.calls).toEqual(DIALOG_OPEN);
    expect(st()).toMatchObject({ view: "settings", repoPath: REPO });
    expect(rowOf("held")?.read).toBe(false);
  });

  it("outlives a later OS click with nothing to open", async () => {
    const resume = await heldBySettings("ci-run", JUMPS[1][2]);
    openModal({ leavePrompt: true });
    await tap(os.sent[1]);
    expect(rowOf("no route")?.read).toBe(true);
    expect(info).not.toHaveBeenCalled();
    resume();
    expect(st().repoPath).toBe(OTHER);
  });

  it("opens nothing once the save it waited for hid AI features", async () => {
    const resume = await heldBySettings("agent-done", { type: "agent" });
    openModal({ leavePrompt: true });
    hideAi();
    resume();
    expect(info.mock.calls).toEqual(AI_HIDDEN);
    expect(st()).toMatchObject({ view: "settings", repoPath: REPO });
    expect(rowOf("held")?.read).toBe(false);
  });

  it("a click made under the prompt is refused, at once or once it resolved", async () => {
    await mount();
    await emit({ kind: "ci-run", title: "held", target: JUMPS[1][2] });
    const prompt = openModal({ leavePrompt: true });
    await tap(os.sent[0]);
    expect(info.mock.calls).toEqual(DIALOG_OPEN);
    expect(validateRepo).not.toHaveBeenCalled();
    prompt.remove();
    const check = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => check.promise);
    await tap(os.sent[0]);
    openModal({ leavePrompt: true });
    check.resolve({ root: OTHER, name: "beta" } as RepoInfo);
    await flush();
    expect(info.mock.calls).toEqual([...DIALOG_OPEN, ...DIALOG_OPEN]);
    expect(navCalls()).toEqual([]);
  });
});

describe("AI features hidden while a click waits", () => {
  const AGENT: RowSpec = {
    kind: "agent-done",
    title: "agent",
    target: { type: "agent" },
  };
  const clicks: [string, (title: string) => Promise<unknown>][] = [
    ["an OS click", () => tap(os.sent[0])],
    [
      "a bell click",
      async (title) => {
        openBell();
        fireEvent.click(await bellRow(title));
        await flush();
      },
    ],
  ];

  it.each(clicks)("%s's folder check", async (_n, click) => {
    await mount();
    await emit(AGENT);
    const held = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => held.promise);
    await click("agent");
    expect(validateRepo).toHaveBeenCalledTimes(1);
    hideAi();
    held.resolve({ root: OTHER, name: "beta" } as RepoInfo);
    await flush();
    expect(navCalls()).toEqual([]);
    expect(info.mock.calls).toEqual(AI_HIDDEN);
    expect(rowOf("agent")?.read).toBe(false);
  });

  it.each(clicks)("%s's result read", async (_n, click) => {
    vi.mocked(openAutomationResult).mockImplementation(async () => undefined);
    await mount();
    await emit({
      kind: "review-posted",
      title: "the result",
      target: { type: "automation-result", id: "r1" },
    });
    await click("the result");
    hideAi();
    expect(vi.mocked(openAutomationResult).mock.calls[0][3]?.()).toBe(false);
    expect(info.mock.calls).toEqual(AI_HIDDEN);
    expect(rowOf("the result")?.read).toBe(false);
  });

  it.each(clicks)("%s's jump on its way to landing", async (_n, click) => {
    await mount({ realNavs: true });
    await emit(AGENT);
    const jumps = holdJumps();
    await click("agent");
    expect(jumps.held()).toBe(1);
    hideAi();
    await jumps.release();
    expect(st().repoPath).toBe(REPO);
    expect(info.mock.calls).toEqual(AI_HIDDEN);
    expect(rowOf("agent")?.read).toBe(false);
  });

  it("reads nothing cached as not hidden", async () => {
    await mount();
    await emit(AGENT);
    const click = os.sent[0].extra?.click;
    if (!click) throw new Error("no click was sent");
    expect(refusedByHiddenAi(new QueryClient(), click)).toBe(false);
    hideAi();
    expect(refusedByHiddenAi(client, click)).toBe(true);
    expect(info.mock.calls).toEqual(AI_HIDDEN);
  });

  it.each<[string, unknown, boolean]>([
    ["an AI target", { type: "agent" }, true],
    ["a run", { type: "run", runId: 3 }, false],
    ["a type this build doesn't know", { type: "later" }, false],
    ["a type every object inherits", { type: "constructor" }, false],
    ["a type that is no string", { type: 7 }, false],
    ["a null target", null, false],
  ])(
    "under another kind, %s (%j) is refused: %s",
    async (_n, target, hidden) => {
      await mount();
      await emit(AGENT);
      const click = os.sent[0].extra?.click;
      if (!click) throw new Error("no click was sent");
      hideAi();
      const stored = { ...click, kind: "ci-run", target } as NotificationClick;
      expect(refusedByHiddenAi(client, stored)).toBe(hidden);
      expect(info.mock.calls).toEqual(hidden ? AI_HIDDEN : []);
    },
  );
});

describe("a click with nothing to open leaves an earlier click's jump alone", () => {
  async function twoClicks() {
    await mount();
    await emit({
      kind: "ci-run",
      title: "a run",
      target: { type: "run", runId: 3 },
    });
    await emit({ kind: "checks-failed", title: "no route" });
  }

  it("while the jump is still resolving", async () => {
    await twoClicks();
    const held = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => held.promise);
    await tap(os.sent[0]);
    openBell();
    await tap(os.sent[1]);
    expect(rowOf("no route")?.read).toBe(true);
    // It opens nothing, so it closes nothing either.
    expect(st().activityOpen).toBe(true);
    held.resolve({ root: OTHER, name: "beta" } as RepoInfo);
    await flush();
    expect(navCalls().map(([n]) => n)).toEqual(["openRun"]);
  });

  it.each<[string, NotificationTarget | undefined]>([
    ["no target", undefined],
    [
      "a result with a malformed id",
      { type: "automation-result", id: 5 } as unknown as NotificationTarget,
    ],
  ])("from the bell, on a row with %s", async (_n, target) => {
    await mount();
    await emit({ kind: "ci-run", title: "a run", target: JUMPS[1][2] });
    await emit({ kind: "checks-failed", title: "bell only", target });
    const held = deferred<RepoInfo>();
    vi.mocked(validateRepo).mockImplementationOnce(() => held.promise);
    await tap(os.sent[0]);
    openBell();
    fireEvent.click(await bellRow("bell only"));
    expect(st().activityOpen).toBe(false);
    expect(rowOf("bell only")?.read).toBe(true);
    held.resolve({ root: OTHER, name: "beta" } as RepoInfo);
    await flush();
    expect(navCalls().map(([n]) => n)).toEqual(["openRun"]);
    expect(openAutomationResult).not.toHaveBeenCalled();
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
    await emit({
      kind: "review-posted",
      title: "the result",
      target: { type: "automation-result", id: "r1" },
    });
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

  it("a click that arrives while the unsubscribe is still running opens nothing", async () => {
    const view = await mount();
    await emit({
      kind: "ci-run",
      title: "a run",
      target: { type: "run", runId: 3 },
    });
    const gate = deferred<void>();
    os.offGate = gate.promise;
    view.unmount();
    expect(os.listeners.size).toBe(1);
    await tap(os.sent[0]);
    expect(navCalls()).toEqual([]);
    gate.resolve();
    await flush();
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
