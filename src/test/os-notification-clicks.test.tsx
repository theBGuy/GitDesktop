// Notifications the app's own Windows sender shows, and the clicks it hands back: they left
// the process, so they open only the user's own folders. Git is answered at the transport,
// where every folder the frontend asks about is recorded.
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityDock } from "@/features/activity/ActivityDock";
import { useNotificationClicks } from "@/features/notifications/useNotificationClicks";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import {
  openAutomationResult,
  useAutomationResults,
} from "@/lib/automations/results";
import { emitNotification } from "@/lib/notifications/emit";
import { showOsNotification } from "@/lib/notifications/os-clicks";
import { __resetRepoTabsForTests, loadRepoTabs } from "@/lib/repo-tabs/store";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetNavHistoryForTests } from "@/lib/stores/nav-history";
import {
  type AppNotification,
  clearAllNotifications,
  type NotificationClick,
  type NotificationKind,
  type NotificationTarget,
  useNotifications,
} from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { installTransport } from "@/lib/transport";

const h = vi.hoisted(() => ({
  windows: true,
  plugin: [] as unknown[],
  /** The plugin's live click listeners. */
  taps: new Set<(event: unknown) => void>(),
  /** The event's live handlers; `listenGate` holds a registration open. */
  handlers: new Set<() => void>(),
  registered: 0,
  listenGate: null as Promise<void> | null,
  tabs: undefined as unknown,
  tabsGate: null as Promise<void> | null,
  /** The stored automation results, by repository identity. */
  results: {} as Record<string, unknown[]>,
}));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/hotkeys/binding")>();
  return {
    ...real,
    get isWindows() {
      return h.windows;
    },
  };
});
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: async () => true,
  requestPermission: async () => "granted",
  sendNotification: (options: unknown) => {
    h.plugin.push(options);
  },
  onAction: async (cb: (event: unknown) => void) => {
    h.taps.add(cb);
    return {
      unregister: async () => {
        h.taps.delete(cb);
      },
    };
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, cb: () => void) => {
    if (event !== "os-notification-click") throw new Error(event);
    if (h.listenGate) await h.listenGate;
    h.registered++;
    h.handlers.add(cb);
    return () => h.handlers.delete(cb);
  },
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: (file: string) => async () => ({
    reload: async () => undefined,
    get: async (key: string) => {
      if (file === "automation-results.json") return h.results[key];
      if (file !== "repo-tabs.json") return undefined;
      if (h.tabsGate) await h.tabsGate;
      return h.tabs;
    },
    set: async () => undefined,
    save: async () => undefined,
  }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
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
    claimRepoOpen: claims.claim,
    repoOpenWatermark: claims.watermark,
    reserveRepoOpenOrder: claims.reserveOrder,
  };
});

/** A folder of the fake disk: its repository's root and identity, and its worktrees. */
interface Folder {
  root?: string;
  id: string;
  worktrees?: string[];
}
let disk: Record<string, Folder>;
/** Folders deleted whole: git can't tell about what was in them, as on a lost drive. */
let deleted: string[];
let calls: { cmd: string; args: Record<string, unknown> }[];
let backend: unknown[];
let show: () => Promise<boolean>;
let takeClicks: () => Promise<unknown[]>;
let unknownCommands: string[];
let releaseTabs = () => undefined as void;

// Windows folds ASCII case and slashes; it doesn't fold U+212A into "k".
const onDisk = (p: unknown) => {
  const key = String(p)
    .replaceAll("\\", "/")
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
  const found = Object.entries(disk).find(([d]) => d.toLowerCase() === key);
  if (!found) throw { kind: "notARepo", message: `no folder: ${p}` };
  return { path: found[0], ...found[1] };
};

async function answer(cmd: string, args: Record<string, unknown> = {}) {
  calls.push({ cmd, args });
  switch (cmd) {
    case "os_notification_show":
      return show();
    case "os_notification_take_clicks":
      return (await takeClicks()).map((click) => ({
        clickedAt: Date.now(),
        click,
      }));
    case "path_is_dir":
      return false;
    case "validate_repo": {
      const { path, root = path } = onDisk(args.path);
      return { root, name: root.split("/").pop() };
    }
    case "git_repo_identity":
      // The backend answers the path itself where there is no repository.
      try {
        return onDisk(args.repoPath).id;
      } catch {
        if (deleted.some((d) => String(args.repoPath).startsWith(`${d}/`)))
          throw { kind: "git", message: `cannot change to ${args.repoPath}` };
        return args.repoPath;
      }
    case "git_worktree_list_user": {
      if (args.prune !== false) throw new Error("the read would prune");
      const { path, worktrees = [path] } = onDisk(args.repoPath);
      return worktrees.map((p, i) => ({ path: p, isMain: i === 0 }));
    }
    case "repo_origin_path":
      return {
        host: "github.com",
        path: "up/one",
        authority: "github.com",
        provider: "github",
      };
    case "forge_status":
      return { provider: "github", authenticated: true };
    case "git_remotes":
      return ["origin", "upstream"];
    default:
      unknownCommands.push(cmd);
      throw new Error(`unanswered command: ${cmd}`);
  }
}

type Override = (
  cmd: string,
  path: unknown,
) => Promise<unknown> | null | undefined;
/** Answers git through `override` where it gives a promise, else from the fake disk. */
function overrideGit(override: Override) {
  installTransport({
    invoke: (cmd, args = {}) => {
      const given = override(cmd, args.repoPath ?? args.path);
      if (!given) return answer(cmd, args) as Promise<never>;
      calls.push({ cmd, args });
      return given as Promise<never>;
    },
  });
}
/** Answers each of `cmds` from the fake disk `ms` late. */
function slowGit(ms: number, ...cmds: string[]) {
  installTransport({
    invoke: async (cmd, args) => {
      const answered = answer(cmd, args);
      if (cmds.includes(cmd)) await new Promise((r) => setTimeout(r, ms));
      return (await answered) as never;
    },
  });
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** A click made on fake timers, so its five seconds can be stepped through. */
function clickedOnFakeTimers(click: NotificationClick) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  backend.push(click);
  fire();
}

const SCREEN = "C:/repos/alpha";
const BETA = "C:/repos/beta";
const BETA_ID = "C:/repos/beta/.git";
const FIX = "C:/worktrees/beta-fix";
const SIBLING = "C:/worktrees/beta-two";
const SUB = "C:/super/sub";
const SUB_ID = "C:/super/.git/modules/sub";
const BARE_ID = "C:/repos/beta.git";
const REMOVED = "C:/worktrees/removed";
const st = () => useUiStore.getState();
const NAVS = ["openPr", "openRun", "openAgentTab", "openRepoView"] as const;
type Nav = (typeof NAVS)[number];
let navs: Record<Nav, ReturnType<typeof vi.fn>>;
let settings: AppSettings;
let client: QueryClient;
let info: ReturnType<typeof vi.spyOn>;
let rows: AppNotification[];

const flush = () =>
  act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  });
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const list = (...paths: string[]) => {
  settings.recentRepos = paths.map((path) => ({
    path,
    name: path.split("/").pop(),
  })) as AppSettings["recentRepos"];
};
const tab = (path: string, identity: string) => ({
  path,
  identity,
  name: "tab",
});

function Rows() {
  rows = useNotifications();
  return null;
}
function Clicks({ ready }: { ready: boolean }) {
  useNotificationClicks({ ready });
  return null;
}
const tree = (ready: boolean, strict = false) => {
  const inner = (
    <QueryClientProvider client={client}>
      <ActivityDock />
      <Rows />
      <Clicks ready={ready} />
    </QueryClientProvider>
  );
  return strict ? <StrictMode>{inner}</StrictMode> : inner;
};
async function mount({ ready = true, strict = false } = {}) {
  const view = render(tree(ready, strict));
  await flush();
  return view;
}

const fire = () =>
  act(() => {
    for (const cb of [...h.handlers]) cb();
  });
/** Windows handing `clicks` back, through JSON as over IPC. */
async function clicked(...clicks: unknown[]) {
  backend.push(...JSON.parse(JSON.stringify(clicks)));
  fire();
  await flush();
}
const run = (
  repoPath: string,
  repoId?: string,
  runId = 9,
): NotificationClick => ({
  id: rows[0]?.id,
  kind: "ci-run",
  repoPath,
  repoName: "beta",
  repoId,
  target: { type: "run", runId },
});
/** An unread row for a click to leave unread. */
async function row(
  kind: NotificationKind = "ci-run",
  target: NotificationTarget = { type: "run", runId: 9 },
) {
  emitNotification({
    source: "prActivity",
    row: {
      kind,
      tone: "info",
      title: "the row",
      repoPath: BETA,
      repoName: "beta",
      target,
    },
    os: { title: "the row", body: "body", focus: "always" },
  });
  await flush();
}
const opened = () => navs.openRun.mock.calls.map(([a]) => a.repoPath);
const navCalls = () =>
  NAVS.flatMap((n) => navs[n].mock.calls.map(([arg]) => [n, arg] as const));
const plainArgs = (arg: unknown) =>
  Object.fromEntries(
    Object.entries(arg as Record<string, unknown>).filter(
      ([k, v]) => typeof v !== "function" && k !== "departure" && k !== "place",
    ),
  );
/** Every argument the frontend handed the backend or a mocked function. */
const handedOver = () =>
  JSON.stringify([
    calls.filter((c) => c.cmd !== "os_notification_show"),
    vi.mocked(loadSettings).mock.calls,
    vi.mocked(openAutomationResult).mock.calls,
    navCalls(),
  ])
    .replaceAll("\\\\", "/")
    .toLowerCase();
const askedOfGit = (cmd: string) =>
  calls.filter((c) => c.cmd === cmd).map((c) => c.args.path ?? c.args.repoPath);
/** Forgets what the mount and the emit asked, so only the click's asks count. */
const forget = () => {
  calls.length = 0;
};

const GONE =
  "The checkout for beta no longer exists, and no other copy was found — nothing was opened.";
const UNLISTED =
  "GitDesktop couldn't find the folder for beta in your repository list or open tabs, so nothing was opened.";
const UNCHECKED =
  "GitDesktop couldn't check whether the folder for beta is one of yours, so nothing was opened.";
function refused(sentence: string) {
  expect(navCalls()).toEqual([]);
  expect(info.mock.calls).toEqual([[sentence]]);
  expect(rows.map((r) => r.read)).toEqual([false]);
}

beforeEach(async () => {
  h.windows = true;
  h.plugin.length = 0;
  h.taps.clear();
  h.handlers.clear();
  h.registered = 0;
  h.listenGate = null;
  h.tabs = undefined;
  h.tabsGate = null;
  h.results = {};
  calls = [];
  backend = [];
  unknownCommands = [];
  deleted = [];
  show = async () => true;
  takeClicks = async () => backend.splice(0);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  installTransport({
    invoke: (cmd, args) => answer(cmd, args) as Promise<never>,
  });
  disk = {
    [SCREEN]: { id: "C:/repos/alpha/.git" },
    [BETA]: { id: BETA_ID },
  };
  await __resetRepoTabsForTests();
  settings = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings)
    .mockReset()
    .mockImplementation(async () => structuredClone(settings));
  vi.mocked(openAutomationResult)
    .mockReset()
    .mockImplementation(async (_repo, _id, _repoId, mayShow) => {
      mayShow?.();
    });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  info = vi.spyOn(toast, "info");
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetNavHistoryForTests();
    clearAllNotifications();
    st().openRepo({ root: SCREEN, name: "alpha" });
    navs = Object.fromEntries(NAVS.map((n) => [n, vi.fn()])) as typeof navs;
    useUiStore.setState(
      navs as unknown as Parameters<typeof useUiStore.setState>[0],
    );
  });
});
afterEach(() => {
  // A failed case must not leave the tab store waiting: the next reset awaits it.
  releaseTabs();
  releaseTabs = () => undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(unknownCommands).toEqual([]);
});

describe("which sender shows a notification", () => {
  // Through the emit gate, the one way a notification is sent.
  const sent = async () => {
    await row();
    const click = { ...run(BETA), id: rows[0].id };
    return {
      ours: { title: "the row", body: "body", click },
      plugin: { title: "the row", body: "body", extra: { click } },
    };
  };
  const shown = () => calls.filter((c) => c.cmd === "os_notification_show");

  it("ours alone when it showed it", async () => {
    render(<Rows />);
    const { ours } = await sent();
    expect(shown().map((c) => c.args)).toEqual([ours]);
    expect(h.plugin).toEqual([]);
  });

  it("null stands for an absent body and click", async () => {
    await showOsNotification("t");
    expect(shown().map((c) => c.args)).toEqual([
      { title: "t", body: null, click: null },
    ]);
  });

  it.each<[string, () => Promise<boolean>]>([
    ["this build has none", async () => false],
    ["Windows refused it", () => Promise.reject(new Error("refused"))],
  ])("the plugin's once when %s", async (_n, answered) => {
    show = answered;
    render(<Rows />);
    const { plugin } = await sent();
    expect(shown()).toHaveLength(1);
    expect(h.plugin).toEqual([plugin]);
  });

  it("the plugin's alone off Windows, which also takes no clicks", async () => {
    h.windows = false;
    await mount();
    const { plugin } = await sent();
    expect(h.plugin).toEqual([plugin]);
    expect(h.registered).toBe(0);
    expect(calls.filter((c) => c.cmd.startsWith("os_"))).toEqual([]);
  });
});

describe("a click lands as its bell row does", () => {
  it.each<[string, NotificationKind, NotificationTarget, Nav]>([
    [
      "pr",
      "pr-opened",
      { type: "pr", kind: "remote", ref: "7", lens: "origin" },
      "openPr",
    ],
    [
      "a fork's upstream pr with a review",
      "pr-approved",
      {
        type: "pr",
        kind: "remote",
        ref: "12",
        lens: "upstream",
        reviewId: "PRR_1",
        upstreamProject: "up/one",
      },
      "openPr",
    ],
    [
      "a local pr",
      "review-ready",
      { type: "pr", kind: "local", ref: "local-1", lens: "origin" },
      "openPr",
    ],
    ["run", "ci-run", { type: "run", runId: 42 }, "openRun"],
    ["agent", "agent-done", { type: "agent" }, "openAgentTab"],
    ["repo", "checks-passed", { type: "repo", tab: "issues" }, "openRepoView"],
  ])("%s", async (_n, kind, target, nav) => {
    list(BETA);
    await mount();
    await row(kind, target);
    const sent = calls.find((c) => c.cmd === "os_notification_show");
    await clicked(sent?.args.click);
    act(() => st().setActivityOpen(true));
    fireEvent.click(await screen.findByRole("button", { name: /^the row/ }));
    await waitFor(() => expect(navs[nav]).toHaveBeenCalledTimes(2));
    const [fromOs, fromBell] = navs[nav].mock.calls.map(([a]) => a);
    expect(fromOs.repoPath).toBe(BETA);
    expect(plainArgs(fromOs)).toEqual(plainArgs(fromBell));
    expect(navCalls()).toHaveLength(2);
    expect(rows[0].read).toBe(false);
    act(() => fromOs.onApplied());
    expect(rows[0].read).toBe(true);
    expect(info).not.toHaveBeenCalled();
  });

  it("an automation result with an identity shows without a folder check", async () => {
    await mount();
    await row();
    forget();
    await clicked({
      ...run("C:/nowhere", "C:/nowhere/.git"),
      target: { type: "automation-result", id: "r1" },
    });
    expect(vi.mocked(openAutomationResult).mock.calls).toEqual([
      ["C:/nowhere", "r1", "C:/nowhere/.git", expect.any(Function)],
    ]);
    expect(rows[0].read).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual(["os_notification_take_clicks"]);
  });

  it("the stored result behind it is read without git seeing the folder", async () => {
    const real = await vi.importActual<
      typeof import("@/lib/automations/results")
    >("@/lib/automations/results");
    vi.mocked(openAutomationResult).mockImplementation(
      real.openAutomationResult,
    );
    const id = "C:/nowhere/.git";
    h.results[id] = [
      {
        schemaVersion: 1,
        id: "r1",
        repoPath: "C:/nowhere",
        subject: "a commit",
        mode: "general",
        text: "Looks good.",
        createdAt: new Date().toISOString(),
        hash: "abcdef1234567",
      },
    ];
    await mount();
    await row();
    forget();
    await clicked({
      ...run("C:/nowhere", id),
      target: { type: "automation-result", id: "r1" },
    });
    expect(real.useAutomationResults.getState().openId).toBe("r1");
    act(() => useAutomationResults.getState().setOpen(null));
    expect(rows[0].read).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual(["os_notification_take_clicks"]);
  });

  it("one without an identity needs a known folder, and hands on its stored spelling", async () => {
    list(BETA);
    await mount();
    await row();
    const result = { type: "automation-result", id: "r1" } as const;
    await clicked({ ...run("C:/elsewhere"), target: result });
    refused(UNLISTED);
    expect(handedOver()).not.toContain("elsewhere");
    await clicked({ ...run(String.raw`c:\REPOS\beta`), target: result });
    expect(vi.mocked(openAutomationResult).mock.calls.map((c) => c[0])).toEqual(
      [BETA],
    );
    expect(rows[0].read).toBe(true);
  });

  it.each([
    ["known", BETA],
    ["unknown", "C:/elsewhere"],
  ])(
    "one whose check of a folder that is %s a newer click overtakes shows and says nothing",
    async (_n, folder) => {
      list(BETA);
      await mount();
      const held = deferred<AppSettings>();
      vi.mocked(loadSettings).mockImplementation(() => held.promise);
      const result = { type: "automation-result", id: "r1" } as const;
      await clicked({ ...run(folder), target: result });
      await clicked(run(SCREEN));
      expect(opened()).toEqual([SCREEN]);
      held.resolve(settings);
      await flush();
      expect(openAutomationResult).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    },
  );

  it("one that can't be read opens nothing and says nothing", async () => {
    list(BETA);
    await mount();
    await clicked({ ...run(BETA), target: { type: "url" } }, "junk", null);
    expect(navCalls()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("a click waits until it can land", () => {
  const taken = () =>
    calls.filter((c) => c.cmd === "os_notification_take_clicks").length;
  beforeEach(() => list(BETA));

  it("nothing is taken before the app is ready, and then it lands", async () => {
    backend.push(run(BETA));
    const view = await mount({ ready: false });
    fire();
    await flush();
    expect(taken()).toBe(0);
    view.rerender(tree(true));
    await flush();
    expect(opened()).toEqual([BETA]);
  });

  it("nor before settings are loaded", async () => {
    const held = deferred<AppSettings>();
    vi.mocked(loadSettings).mockImplementation(() => held.promise);
    backend.push(run(BETA));
    await mount();
    expect(taken()).toBe(0);
    vi.mocked(loadSettings).mockImplementation(async () => settings);
    held.resolve(settings);
    await flush();
    expect(opened()).toEqual([BETA]);
  });

  it("one that came between the first take and the registration lands", async () => {
    const gate = deferred<void>();
    h.listenGate = gate.promise;
    await mount();
    expect(taken()).toBe(1);
    // Nobody listens yet.
    await clicked(run(BETA));
    expect(opened()).toEqual([]);
    gate.resolve();
    await flush();
    expect(opened()).toEqual([BETA]);
  });

  it("under StrictMode one click lands once, with one listener left", async () => {
    // Settings in hand, so the double mount covers the taking effect.
    client.setQueryData(settingsKeys.settings, settings);
    backend.push(run(BETA));
    const view = await mount({ strict: true });
    expect(opened()).toEqual([BETA]);
    expect(h.registered).toBe(2);
    expect(h.handlers.size).toBe(1);
    await clicked(run(BETA));
    expect(opened()).toEqual([BETA, BETA]);
    view.unmount();
    expect(h.handlers.size).toBe(0);
  });

  it("what a take brings after an unmount lands on the next mount", async () => {
    const held = deferred<unknown[]>();
    takeClicks = () => held.promise;
    const view = await mount();
    view.unmount();
    takeClicks = async () => backend.splice(0);
    held.resolve([run(BETA)]);
    await flush();
    expect(opened()).toEqual([]);
    await mount();
    expect(opened()).toEqual([BETA]);
  });

  it("of two waiting clicks the newest lands", async () => {
    backend.push(run(BETA, undefined, 1), run(BETA, undefined, 2));
    await mount();
    expect(navs.openRun.mock.calls.map(([a]) => a.runId)).toEqual([2]);
  });

  it("two takes can't answer in reverse order", async () => {
    await mount();
    const answers = [deferred<unknown[]>(), deferred<unknown[]>()];
    let asked = 0;
    takeClicks = () => answers[asked++].promise;
    fire();
    fire();
    await flush();
    answers[1].resolve([run(BETA, undefined, 2)]);
    await flush();
    answers[0].resolve([run(BETA, undefined, 1)]);
    await flush();
    expect(navs.openRun.mock.lastCall?.[0].runId).toBe(2);
  });

  it.each([
    ["the first event", 1, [BETA]],
    ["the second", 2, []],
  ])(
    "one an earlier take brought lands on its own event's place: an open made after %s",
    async (_n, before, lands) => {
      await mount();
      const answers = [deferred<unknown[]>(), deferred<unknown[]>()];
      let asked = 0;
      takeClicks = () => answers[asked++].promise;
      fire();
      if (before === 1) claimRepoOpen();
      fire();
      if (before === 2) claimRepoOpen();
      // The first take reads the backend after both clicks reached it.
      answers[0].resolve([run(BETA)]);
      answers[1].resolve([]);
      await flush();
      expect(opened()).toEqual(lands);
      expect(info).not.toHaveBeenCalled();
    },
  );

  it("a rejected take doesn't stop the next one", async () => {
    await mount();
    takeClicks = () => Promise.reject(new Error("no answer"));
    fire();
    await flush();
    takeClicks = async () => backend.splice(0);
    await clicked(run(BETA));
    expect(opened()).toEqual([BETA]);
  });
});

/** Beta with two worktrees, on disk and in its own list. */
function withWorktrees() {
  const worktrees = [BETA, FIX, SIBLING];
  for (const p of worktrees) disk[p] = { id: BETA_ID, worktrees };
}

/** `count` repositories on the fake disk with no worktrees beside themselves. */
function otherRepos(count: number) {
  const paths = Array.from({ length: count }, (_, i) => `C:/repos/other-${i}`);
  for (const p of paths) disk[p] = { id: `${p}/.git` };
  return paths;
}

describe("a click opens the user's own folders", () => {
  it.each<[string, () => void, string]>([
    ["in the repository list", () => list("C:/repos/gamma", BETA), BETA],
    [
      "in an open tab",
      () => {
        h.tabs = [tab(BETA, BETA_ID)];
      },
      BETA,
    ],
    ["on screen", () => undefined, SCREEN],
  ])("%s", async (_n, given, folder) => {
    given();
    await mount();
    await clicked(run(folder));
    expect(opened()).toEqual([folder]);
    // Known by text, so no worktree list is read.
    expect(askedOfGit("git_worktree_list_user")).toEqual([]);
  });

  it.each([
    ["with its identity", BETA_ID, [BETA]],
    ["without", undefined, [SCREEN, BETA]],
  ])("a worktree of a listed repository, %s", async (_n, id, asked) => {
    withWorktrees();
    list(BETA);
    await mount();
    await clicked(run(FIX, id));
    expect(opened()).toEqual([FIX]);
    expect(askedOfGit("git_worktree_list_user")).toEqual(asked);
  });

  it("a worktree of the eleventh listed repository, without its identity", async () => {
    withWorktrees();
    const others = otherRepos(10);
    list(...others, BETA);
    await mount();
    await clicked(run(FIX));
    expect(opened()).toEqual([FIX]);
    expect(askedOfGit("git_worktree_list_user")).toEqual([
      SCREEN,
      ...others,
      BETA,
    ]);
  });

  it.each([
    ["with its identity", BETA_ID],
    ["without", undefined],
  ])(
    "a worktree whose only listed relative is a sibling, %s",
    async (_n, id) => {
      withWorktrees();
      list(SIBLING);
      await mount();
      await clicked(run(FIX, id));
      expect(opened()).toEqual([FIX]);
    },
  );

  // Measured on git 2.51.1: a submodule's own list names its main checkout by the
  // folder under `.git/modules`, never by the submodule's.
  it.each([
    ["with its identity", "C:/super/.git/modules/sub"],
    ["without", undefined],
  ])("a worktree of a listed submodule, %s", async (_n, id) => {
    const sub = "C:/super/sub";
    const subId = "C:/super/.git/modules/sub";
    const worktrees = [subId, FIX];
    disk[sub] = { id: subId, worktrees };
    disk[FIX] = { id: subId, worktrees };
    list(sub);
    await mount();
    await clicked(run(FIX, id));
    expect(opened()).toEqual([FIX]);
  });

  it("the main checkout of a removed worktree whose sibling is listed", async () => {
    withWorktrees();
    delete disk[FIX];
    for (const f of Object.values(disk))
      f.worktrees = f.worktrees?.filter((w) => w !== FIX);
    list(SIBLING);
    await mount();
    await clicked(run(FIX, BETA_ID));
    expect(opened()).toEqual([BETA]);
    expect(handedOver()).not.toContain("beta-fix");
  });

  // The parent of a submodule's identity is no checkout, so only its tab names a copy.
  it.each<[string, () => void]>([
    ["unlisted", () => undefined],
    ["listed", () => list(FIX)],
  ])(
    "the tab holding the repository of a removed %s worktree",
    async (_n, given) => {
      disk[SUB] = { id: SUB_ID, worktrees: [SUB_ID] };
      h.tabs = [tab(SUB, SUB_ID)];
      given();
      await mount();
      await clicked(run(FIX, SUB_ID));
      expect(opened()).toEqual([SUB]);
    },
  );

  it("the main checkout its tab's worktree list names, ahead of that tab", async () => {
    withWorktrees();
    delete disk[FIX];
    h.tabs = [tab(SIBLING, BETA_ID)];
    await mount();
    await clicked(run(FIX, BETA_ID));
    expect(opened()).toEqual([BETA]);
  });

  // A list asked in the Git folder names it first, bare or separate (measured, git 2.51.1).
  it.each<[string, string, string, string[]]>([
    ["a bare repository, a sibling listed", BARE_ID, REMOVED, [SIBLING]],
    ["a bare repository, nothing listed", BARE_ID, REMOVED, []],
    ["a separate Git folder", "C:/repos/apart.git", "C:/repos/apart", []],
  ])(
    "a live worktree of %s, whose tab's folder is gone",
    async (_n, id, gone, listed) => {
      const worktrees = [id, SIBLING, FIX];
      for (const p of worktrees) disk[p] = { id, worktrees };
      h.tabs = [tab(gone, id)];
      list(...listed);
      await mount();
      forget();
      await clicked(run(FIX, id));
      expect(opened()).toEqual([FIX]);
      expect(info).not.toHaveBeenCalled();
      expect(askedOfGit("git_worktree_list_user")).toEqual([gone, id]);
    },
  );

  it.each<[string, string, string, string]>([
    ["an ordinary repository", BETA_ID, BETA, BETA],
    ["a bare one whose tab's folder is there", BARE_ID, BARE_ID, SIBLING],
  ])("a worktree of %s on its tab's list alone", async (_n, id, main, at) => {
    const worktrees = [main, SIBLING, FIX];
    for (const p of worktrees) disk[p] = { id, worktrees };
    h.tabs = [tab(at, id)];
    await mount();
    forget();
    await clicked(run(FIX, id));
    expect(opened()).toEqual([FIX]);
    expect(askedOfGit("git_worktree_list_user")).toEqual([at]);
  });

  it("the main checkout of a removed listed worktree, by the tab's Git folder", async () => {
    const worktrees = [SUB, SIBLING];
    for (const p of [...worktrees, SUB_ID]) disk[p] = { id: SUB_ID, worktrees };
    disk[SUB_ID].root = SUB;
    h.tabs = [tab("C:/super/before", SUB_ID)];
    list(FIX);
    await mount();
    await clicked(run(FIX, SUB_ID));
    expect(opened()).toEqual([SUB]);
  });

  it("a folder whose tab is read after the app is ready", async () => {
    const gate = deferred<void>();
    h.tabsGate = gate.promise;
    releaseTabs = gate.resolve;
    h.tabs = [tab(BETA, BETA_ID)];
    void loadRepoTabs();
    await mount();
    await clicked(run(BETA));
    expect(opened()).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    gate.resolve();
    await flush();
    expect(opened()).toEqual([BETA]);
  });

  it.each([
    ["the list's", BETA, [BETA]],
    // The listing checkout's identity too, which the folder's has to match.
    ["the worktree list's", FIX, [BETA, FIX]],
  ])(
    "in another case and slash, with git given %s spelling",
    async (_n, folder, identities) => {
      withWorktrees();
      list(BETA);
      await mount();
      forget();
      await clicked(
        run(
          folder.replaceAll("/", "\\").toUpperCase(),
          BETA_ID.replaceAll("/", "\\").toUpperCase(),
        ),
      );
      expect(opened()).toEqual([folder]);
      expect(askedOfGit("validate_repo")).toEqual([folder]);
      expect(askedOfGit("git_repo_identity")).toEqual(identities);
    },
  );
});

describe("a click on a pop-up the plugin showed", () => {
  const EVIL = "C:/evil/beta";
  /** Sends a notification about `repoPath` and clicks the plugin's pop-up for it. */
  async function tapped(repoPath: string) {
    disk[EVIL] = { id: `${EVIL}/.git` };
    list(BETA);
    await mount();
    emitNotification({
      source: "prActivity",
      row: {
        kind: "ci-run",
        tone: "info",
        title: "the row",
        repoPath,
        repoName: "beta",
        target: { type: "run", runId: 9 },
      },
      os: { title: "the row", body: "body", focus: "always" },
    });
    await flush();
    expect(h.plugin).toHaveLength(1);
    expect(h.taps.size).toBe(1);
    forget();
    act(() => {
      for (const cb of [...h.taps])
        cb({ actionId: "tap", inputValue: null, notification: h.plugin[0] });
    });
    await flush();
  }

  describe.each<[string, () => Promise<boolean>]>([
    ["answered false", async () => false],
    ["rejected", () => Promise.reject(new Error("refused"))],
  ])("after our Windows sender %s", (_n, answered) => {
    beforeEach(() => {
      show = answered;
    });

    it("opens a listed repository", async () => {
      await tapped(BETA);
      expect(opened()).toEqual([BETA]);
      expect(info).not.toHaveBeenCalled();
    });

    it("refuses an unlisted one, and git never sees it", async () => {
      await tapped(EVIL);
      refused(UNLISTED);
      expect(handedOver()).not.toContain("evil");
    });
  });

  it("off Windows opens an unlisted one", async () => {
    h.windows = false;
    await tapped(EVIL);
    expect(opened()).toEqual([EVIL]);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("a click for any other folder is refused, and git never sees it", () => {
  const EVIL = "C:/evil/beta";

  it.each<[string, string, string?]>([
    ["an unknown folder", EVIL],
    ["an unknown folder with its own identity", EVIL, `${EVIL}/.git`],
    ["a network folder", String.raw`\\evil\share\beta`],
    ["a path with .. segments", "C:/repos/evil/../beta"],
    ["a trailing dot", "C:/repos/beta.evil/."],
    ["a verbatim prefix", String.raw`\\?\C:\evil\beta`],
  ])("%s", async (_n, folder, id) => {
    disk[EVIL] = { id: `${EVIL}/.git` };
    list(BETA);
    await mount();
    await row();
    forget();
    await clicked(run(folder, id));
    refused(UNLISTED);
    expect(handedOver()).not.toContain("evil");
  });

  it("the old folder of a repository listed under its new one", async () => {
    list(BETA);
    await mount();
    await row();
    forget();
    await clicked(run("C:/before/beta", "C:/before/beta/.git"));
    refused(UNLISTED);
    expect(handedOver()).not.toContain("before");
  });

  it("known folders in a spelling that isn't stored are unknown too", async () => {
    list(BETA);
    await mount();
    await row();
    for (const odd of [
      `${BETA}.`,
      `${BETA}/`,
      String.raw`\\?\C:\repos\beta`,
      "C:/repos/alpha/../beta",
    ]) {
      info.mockClear();
      forget();
      await clicked(run(odd));
      refused(UNLISTED);
      const asked = calls.flatMap((c) => Object.values(c.args));
      expect(new Set(asked.filter((a) => typeof a === "string"))).toEqual(
        new Set([SCREEN, BETA]),
      );
    }
  });

  it("a listed folder paired with a foreign identity", async () => {
    disk[EVIL] = { id: `${EVIL}/.git` };
    list(BETA);
    await mount();
    await row();
    forget();
    await clicked(run(BETA, `${EVIL}/.git`));
    refused(GONE);
    expect(handedOver()).not.toContain("evil");
  });

  it("a look-alike of a listed folder: git is given the listed one", async () => {
    const kit = "C:/repos/kit";
    const lookAlike = `C:/repos/${String.fromCharCode(0x212a)}it`;
    disk[kit] = { id: `${kit}/.git` };
    list(kit);
    await mount();
    await row();
    forget();
    await clicked(run(lookAlike, "C:/repos/other/.git"));
    refused(GONE);
    expect(askedOfGit("validate_repo")).toContain(kit);
    expect(JSON.stringify(calls)).not.toContain(String.fromCharCode(0x212a));
    await clicked(run(lookAlike, `${kit}/.git`));
    expect(opened()).toEqual([kit]);
  });

  it("the repository around a listed folder that lost its own .git", async () => {
    const outer = "C:/outer";
    const inner = "C:/outer/inner";
    disk[outer] = { id: "C:/outer/.git" };
    disk[inner] = { root: outer, id: "C:/outer/.git", worktrees: [outer] };
    list(inner);
    await mount();
    await row();
    forget();
    await clicked(run(inner, "C:/outer/.git"));
    refused(GONE);
    info.mockClear();
    await clicked(run(outer));
    refused(UNLISTED);
    const asked = calls.flatMap((c) => c.args.path ?? c.args.repoPath ?? []);
    expect(asked).toContain(inner);
    expect(asked).not.toContain(outer);
  });

  describe("a listed folder of the click's own", () => {
    const unreadable =
      (at: string): Override =>
      (cmd, path) =>
        cmd === "validate_repo" && path === at
          ? Promise.reject({ kind: "git", message: "dubious ownership" })
          : null;

    it.each([
      ["that can't be read says it couldn't be checked", BETA, UNCHECKED],
      ["that is gone says so, whatever else can't be read", SCREEN, GONE],
    ])("%s", async (_n, at, sentence) => {
      if (at !== BETA) delete disk[BETA];
      list(BETA, SCREEN);
      await mount();
      await row();
      overrideGit(unreadable(at));
      await clicked(run(BETA, BETA_ID));
      refused(sentence);
    });

    it("that can't be read gives way to a listed copy", async () => {
      withWorktrees();
      list(BETA, SIBLING);
      await mount();
      overrideGit(unreadable(BETA));
      await clicked(run(BETA, BETA_ID));
      expect(opened()).toEqual([SIBLING]);
      expect(info).not.toHaveBeenCalled();
    });
  });

  it("a listed main checkout whose folder isn't there says the checkout is gone", async () => {
    delete disk[BETA];
    list(BETA);
    await mount();
    await row();
    await clicked(run(FIX, BETA_ID));
    refused(GONE);
    expect(handedOver()).not.toContain("beta-fix");
  });

  it("so does a tab holding the repository", async () => {
    delete disk[BETA];
    h.tabs = [tab("D:/moved/beta", BETA_ID)];
    await mount();
    await row();
    await clicked(run(FIX, BETA_ID));
    refused(GONE);
  });

  describe("a folder only a worktree list names", () => {
    beforeEach(() => {
      withWorktrees();
      list(BETA);
    });

    it("is refused once another repository is in it", async () => {
      disk[FIX] = { id: `${FIX}/.git` };
      await mount();
      await row();
      await clicked(run(FIX));
      refused(GONE);
    });

    it("is refused then with the newcomer's own identity too", async () => {
      disk[FIX] = { id: `${FIX}/.git` };
      await mount();
      await row();
      await clicked(run(FIX, `${FIX}/.git`));
      refused(GONE);
    });

    it("gives way to the main checkout then, with the listed identity", async () => {
      disk[FIX] = { id: `${FIX}/.git` };
      await mount();
      await clicked(run(FIX, BETA_ID));
      expect(opened()).toEqual([BETA]);
      expect(info).not.toHaveBeenCalled();
    });

    it("is refused when the listing checkout's identity can't be read", async () => {
      await mount();
      await row();
      installTransport({
        invoke: (cmd, args) =>
          cmd === "git_repo_identity" && args?.repoPath === BETA
            ? Promise.reject(new Error("git is locked"))
            : (answer(cmd, args) as Promise<never>),
      });
      await clicked(run(FIX));
      refused(UNCHECKED);
    });
  });

  it("a list that can't be read says it couldn't be checked", async () => {
    await mount();
    await row();
    forget();
    vi.mocked(loadSettings).mockRejectedValue(new Error("unreadable"));
    await clicked(run(EVIL));
    refused(UNCHECKED);
    expect(handedOver()).not.toContain("evil");
  });

  it("a check that takes over five seconds says so too, though the repository is listed", async () => {
    list(BETA);
    await mount();
    await row();
    vi.mocked(loadSettings).mockImplementationOnce(async () => settings);
    // The worktree list never answers.
    installTransport({
      invoke: (cmd, args) =>
        cmd === "git_worktree_list_user"
          ? new Promise<never>(() => undefined)
          : (answer(cmd, args) as Promise<never>),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    backend.push(run(FIX, BETA_ID));
    fire();
    await act(() => vi.advanceTimersByTimeAsync(4_900));
    expect(info).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(200));
    refused(UNCHECKED);
  });

  it("so does a listed folder missing from its own list whose root never answers", async () => {
    disk[SUB] = { id: SUB_ID, worktrees: [SUB_ID, FIX] };
    list(SUB);
    await mount();
    await row();
    installTransport({
      invoke: (cmd, args) =>
        cmd === "validate_repo" && args?.path === SUB
          ? new Promise<never>(() => undefined)
          : (answer(cmd, args) as Promise<never>),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    backend.push(run(FIX, SUB_ID));
    fire();
    await act(() => vi.advanceTimersByTimeAsync(4_900));
    expect(info).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(200));
    refused(UNCHECKED);
  });

  it("so does a long list of slow repositories, and git is asked nothing more", async () => {
    const others = otherRepos(40);
    list(...others);
    await mount();
    await row();
    forget();
    installTransport({
      invoke: async (cmd, args) => {
        const answered = answer(cmd, args);
        if (cmd === "git_worktree_list_user")
          await new Promise((r) => setTimeout(r, 300));
        return (await answered) as never;
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    backend.push(run(EVIL));
    fire();
    await act(() => vi.advanceTimersByTimeAsync(4_900));
    expect(info).not.toHaveBeenCalled();
    // One ask every 300 ms since the click, so the next would come after the deadline.
    expect(askedOfGit("git_worktree_list_user")).toEqual(
      [SCREEN, ...others].slice(0, 17),
    );
    const asked = calls.length;
    await act(() => vi.advanceTimersByTimeAsync(200));
    refused(UNCHECKED);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(calls).toHaveLength(asked);
    expect(handedOver()).not.toContain("evil");
  });

  it("says nothing and asks git nothing once the user moved on during the check", async () => {
    await mount();
    const held = deferred<AppSettings>();
    vi.mocked(loadSettings).mockImplementation(() => held.promise);
    await clicked(run(EVIL));
    act(() => st().noteUserInteraction());
    const asked = calls.length;
    held.resolve(settings);
    await flush();
    expect(info).not.toHaveBeenCalled();
    expect(calls.slice(asked)).toEqual([]);
    expect(handedOver()).not.toContain("evil");
  });

  it("the same notification's bell row still opens it", async () => {
    disk[EVIL] = { id: `${EVIL}/.git` };
    await mount();
    emitNotification({
      source: "prActivity",
      row: {
        kind: "ci-run",
        tone: "info",
        title: "unlisted",
        repoPath: EVIL,
        repoName: "beta",
        target: { type: "run", runId: 9 },
      },
    });
    await flush();
    act(() => st().setActivityOpen(true));
    fireEvent.click(await screen.findByRole("button", { name: /^unlisted/ }));
    await flush();
    expect(opened()).toEqual([EVIL]);
  });
});

describe("a listed folder is proven before anything opens", () => {
  const rejects =
    (at: string): Override =>
    (cmd, path) =>
      cmd === "git_repo_identity" && path === at
        ? Promise.reject(new Error("git is locked"))
        : null;
  const identityReads = (path: string) =>
    askedOfGit("git_repo_identity").filter((p) => p === path);

  beforeEach(() => {
    withWorktrees();
    list(BETA);
  });

  it("on one answer, so an old click whose second read would fail opens nothing", async () => {
    await mount();
    await row();
    forget();
    overrideGit((cmd, path) =>
      identityReads(FIX).length > 0 ? rejects(FIX)(cmd, path) : null,
    );
    await clicked(run(FIX, "C:/repos/old/.git"));
    refused(GONE);
    expect(identityReads(FIX)).toEqual([FIX]);
  });

  it.each([
    ["the folder's", FIX],
    ["the listing checkout's", BETA],
  ])(
    "and with %s identity unread not even the main checkout opens",
    async (_n, unread) => {
      await mount();
      await row();
      overrideGit(rejects(unread));
      await clicked(run(FIX, BETA_ID));
      refused(UNCHECKED);
    },
  );

  describe("and one whose identity can't be read", () => {
    it.each<[string, string, string]>([
      ["a repository", BETA, BETA_ID],
      ["a submodule", SUB, SUB_ID],
    ])(
      "gives way to the main checkout of %s once it is gone with its parent",
      async (_n, main, id) => {
        disk[main] = { id, worktrees: [main, FIX] };
        delete disk[FIX];
        deleted = ["C:/worktrees"];
        list(main);
        await mount();
        await clicked(run(FIX, id));
        expect(opened()).toEqual([main]);
        expect(info).not.toHaveBeenCalled();
      },
    );

    it("says the checkout is gone then, for a click without an identity", async () => {
      delete disk[FIX];
      deleted = ["C:/worktrees"];
      await mount();
      await row();
      await clicked(run(FIX));
      refused(GONE);
    });

    it.each<[string, () => Promise<unknown>]>([
      ["is there", async () => ({ root: FIX, name: "beta-fix" })],
      [
        "can't be checked",
        () => Promise.reject({ kind: "timeout", message: "git took too long" }),
      ],
      ["is never checked", () => new Promise(() => undefined)],
    ])("opens nothing while the folder %s", async (_n, validated) => {
      await mount();
      await row();
      overrideGit((cmd, path) =>
        cmd === "validate_repo" && path === FIX
          ? validated()
          : rejects(FIX)(cmd, path),
      );
      clickedOnFakeTimers(run(FIX, BETA_ID));
      await pass(5_100);
      refused(UNCHECKED);
    });
  });

  it("and identities that never answer say so after five seconds", async () => {
    await mount();
    await row();
    overrideGit((cmd) =>
      cmd === "git_repo_identity" ? new Promise(() => undefined) : null,
    );
    clickedOnFakeTimers(run(FIX, BETA_ID));
    await pass(4_900);
    expect(info).not.toHaveBeenCalled();
    await pass(200);
    refused(UNCHECKED);
  });

  it("by a later list when the first one naming it is stale", async () => {
    const gamma = "C:/repos/gamma";
    disk[gamma] = { id: `${gamma}/.git`, worktrees: [gamma, FIX] };
    disk[FIX] = { id: `${gamma}/.git`, worktrees: [gamma, FIX] };
    list(BETA, gamma);
    await mount();
    forget();
    await clicked(run(FIX));
    expect(opened()).toEqual([FIX]);
    expect(identityReads(FIX)).toEqual([FIX]);
  });

  it("and a stored result there is read under the lister's identity", async () => {
    await mount();
    await row();
    const click = {
      ...run(FIX),
      target: { type: "automation-result", id: "r1" },
    };
    await clicked(click);
    expect(vi.mocked(openAutomationResult).mock.calls).toEqual([
      [FIX, "r1", BETA_ID, expect.any(Function)],
    ]);
    expect(rows[0].read).toBe(true);
    vi.mocked(openAutomationResult).mockClear();
    disk[FIX] = { id: `${FIX}/.git` };
    await clicked(click);
    expect(openAutomationResult).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([[GONE]]);
  });
});

describe("the main checkout is looked for in the worktree lists", () => {
  it.each<[string, () => void]>([
    ["is dead", () => delete disk[FIX]],
    [
      "holds another repository now",
      () => {
        disk[FIX] = { id: `${FIX}/.git` };
      },
    ],
  ])("when the listed worktree %s", async (_n, given) => {
    disk[BETA] = { id: BETA_ID, worktrees: [BETA, SIBLING] };
    disk[SIBLING] = { id: BETA_ID, worktrees: [BETA, SIBLING] };
    given();
    list(FIX, ...otherRepos(11), SIBLING);
    await mount();
    await clicked(run(FIX, BETA_ID));
    await waitFor(() => expect(opened()).toEqual([BETA]));
    expect(info).not.toHaveBeenCalled();
  });

  // A tab saved before its list named the submodule's own folder still holds the git
  // folder, whose root git answers as the submodule's.
  describe("by a tab that names a submodule's git folder", () => {
    beforeEach(() => {
      const worktrees = [SUB, FIX];
      for (const p of worktrees) disk[p] = { id: SUB_ID, worktrees };
      disk[SUB_ID] = { root: SUB, id: SUB_ID, worktrees };
      h.tabs = [tab(SUB_ID, SUB_ID)];
    });

    it.each<[string, string, string[]]>([
      ["a worktree, the submodule unlisted", FIX, []],
      ["a worktree, the submodule listed", FIX, [SUB]],
      ["the submodule itself", SUB, []],
    ])("%s", async (_n, folder, listed) => {
      list(...listed);
      await mount();
      await clicked(run(folder, SUB_ID));
      expect(opened()).toEqual([folder]);
      expect(info).not.toHaveBeenCalled();
    });

    it("the submodule for a removed worktree", async () => {
      delete disk[FIX];
      disk[SUB].worktrees = [SUB];
      disk[SUB_ID].worktrees = [SUB];
      await mount();
      await clicked(run(FIX, SUB_ID));
      expect(opened()).toEqual([SUB]);
    });

    it.each<[string, () => Promise<unknown>]>([
      ["fails", () => Promise.reject(new Error("git is locked"))],
      ["never comes", () => new Promise(() => undefined)],
    ])("nothing when that folder's identity %s", async (_n, identity) => {
      await mount();
      await row();
      overrideGit((cmd, path) =>
        cmd === "git_repo_identity" && path === SUB_ID ? identity() : null,
      );
      clickedOnFakeTimers(run(FIX, SUB_ID));
      await pass(5_100);
      refused(UNCHECKED);
    });
  });

  it("but not by a folder left inside an enclosing repository's", async () => {
    const left = "C:/super/.git/leftover";
    const id = "C:/super/.git";
    disk[left] = { root: "C:/super", id, worktrees: ["C:/super", FIX] };
    disk[FIX] = { id };
    h.tabs = [tab(left, id)];
    await mount();
    await row();
    await clicked(run(FIX, id));
    refused(GONE);
  });

  it("which name a submodule's own folder", async () => {
    const worktrees = [SUB, SIBLING];
    for (const p of worktrees) disk[p] = { id: SUB_ID, worktrees };
    list(FIX, SIBLING);
    await mount();
    await clicked(run(FIX, SUB_ID));
    expect(opened()).toEqual([SUB]);
  });

  it.each([
    ["listed", [FIX, SIBLING]],
    ["unlisted", [SIBLING]],
  ])(
    "but a bare folder is none, for a dead %s worktree",
    async (_n, listed) => {
      const bare = "C:/repos/proj.git";
      disk[bare] = { id: bare };
      disk[SIBLING] = { id: bare, worktrees: [bare, SIBLING] };
      list(...listed);
      await mount();
      await clicked(run(FIX, bare));
      expect(opened()).toEqual([SIBLING]);
      expect(askedOfGit("validate_repo")).not.toContain(bare);
    },
  );

  it("and lists that never answer end the search after five seconds", async () => {
    list(FIX, ...otherRepos(2));
    await mount();
    await row();
    overrideGit((cmd) =>
      cmd === "git_worktree_list_user" ? new Promise(() => undefined) : null,
    );
    clickedOnFakeTimers(run(FIX, BETA_ID));
    await pass(4_900);
    expect(info).not.toHaveBeenCalled();
    await pass(200);
    refused(UNCHECKED);
  });

  it("only after the folder: slow identities don't cost a submodule's worktree its click", async () => {
    const worktrees = [SUB, FIX];
    for (const p of worktrees) disk[p] = { id: SUB_ID, worktrees };
    const others = otherRepos(1);
    list(...others, SUB);
    await mount();
    forget();
    slowGit(1_000, "git_worktree_list_user", "git_repo_identity");
    clickedOnFakeTimers(run(FIX, SUB_ID));
    await pass(6_000);
    expect(opened()).toEqual([FIX]);
    expect(info).not.toHaveBeenCalled();
    expect(askedOfGit("git_worktree_list_user")).toEqual([
      SCREEN,
      ...others,
      SUB,
    ]);
  });

  it("and running out of time there leaves the listed copies", async () => {
    disk[SIBLING] = { id: SUB_ID, worktrees: [SUB, SIBLING] };
    list(...otherRepos(8), SIBLING);
    await mount();
    forget();
    slowGit(300, "git_worktree_list_user", "git_repo_identity");
    clickedOnFakeTimers(run(FIX, SUB_ID));
    await pass(5_100);
    expect(askedOfGit("git_worktree_list_user")).toHaveLength(10);
    // The time ran out ahead of the one identity that would have proven it.
    expect(askedOfGit("git_repo_identity")).not.toContain(SIBLING);
    await pass(10_000);
    expect(opened()).toEqual([SIBLING]);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ["a separate git folder", "C:/repos/apart.git", "C:/repos/apart", []],
    [
      "a submodule's git folder",
      "C:/super/.git/modules/foo.git",
      "C:/super/foo.git",
      [SIBLING],
    ],
  ])("for %s that only ends in .git", async (_n, id, main, siblings) => {
    const worktrees = [main, ...siblings];
    for (const p of worktrees) disk[p] = { id, worktrees };
    list(...otherRepos(10), worktrees[worktrees.length - 1]);
    await mount();
    await clicked(run(FIX, id));
    await waitFor(() => expect(opened()).toEqual([main]));
  });
});

describe("a click on an AI target with AI features hidden", () => {
  it.each<[string, NotificationTarget]>([
    ["a stored result", { type: "automation-result", id: "r1" }],
    ["an agent session", { type: "agent" }],
  ])("is refused under another kind: %s", async (_n, target) => {
    settings.hideAi = true;
    list(BETA);
    await mount();
    await row();
    await clicked({ ...run(BETA, BETA_ID), target });
    refused("AI features are hidden, so nothing was opened.");
    expect(openAutomationResult).not.toHaveBeenCalled();
  });
});
