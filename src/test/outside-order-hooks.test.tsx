// A clicked OS notification against a terminal's `gitdesktop open`, through both real
// hooks, claims, store and navigators: whichever the user made last wins. The backend is
// answered at the transport, and every wait is a gate the case opens.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openNotification,
  openTaskRun,
} from "@/features/activity/open-notification";
import { useAgentStore } from "@/features/agent/store";
import { useLinkQuestion } from "@/features/launch/link-question";
import { useLaunchRequests } from "@/features/launch/useLaunchRequests";
import { useNotificationClicks } from "@/features/notifications/useNotificationClicks";
import { useInitFolder } from "@/features/repository/init-folder";
import {
  claimRepoOpen,
  reserveRepoOpenOrder,
} from "@/features/repository/useOpenRepoByPath";
import { openAutomationResult } from "@/lib/automations/results";
import type { LaunchRequest, LinkRequest } from "@/lib/git/api";
import { LEAVE_PROMPT_ATTR } from "@/lib/hotkeys/open-modal";
import { emitNotification } from "@/lib/notifications/emit";
import { __resetRepoTabsForTests } from "@/lib/repo-tabs/store";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetNavHistoryForTests } from "@/lib/stores/nav-history";
import {
  type AppNotification,
  clearAllNotifications,
  type NotificationClick,
  useNotifications,
} from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { installTransport } from "@/lib/transport";
import { working } from "./fixtures/agent/summaries";

const h = vi.hoisted(() => ({
  handlers: new Map<string, Set<() => void>>(),
  /** What a command (with its folder) or a warm-up waits for before it answers. */
  gates: new Map<string, Promise<void>>(),
  /** The commands that fail once their gate opens. */
  failing: new Set<string>(),
  /** What a command (with its folder) answers in place of the usual. */
  answers: new Map<string, () => unknown>(),
  /** The plugin's live click listeners. */
  taps: new Set<(event: unknown) => void>(),
}));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  isWindows: true,
}));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: async () => true,
  requestPermission: async () => "granted",
  sendNotification: () => undefined,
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
    const set = h.handlers.get(event) ?? new Set();
    h.handlers.set(event, set.add(cb));
    return () => set.delete(cb);
  },
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => ({
    reload: async () => undefined,
    get: async () => undefined,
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
// The reads only: the provider that claims beside them is the app's.
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: async (_client: unknown, root: string) =>
      h.gates.get(`warm ${root}`),
  }),
);

const ALPHA = "C:/repos/alpha";
const BETA = "C:/repos/beta";
const GAMMA = "C:/repos/gamma";
const RUN = { type: "run", runId: 9 } as const;
const st = () => useUiStore.getState();

// The app keeps the newest moment for good, so no case may reuse an earlier one's.
let clock = Date.now();
/** A moment later than every one before it, which the clock then shows. */
const later = () => {
  clock += 1_000;
  vi.setSystemTime(clock);
  return clock;
};

let clicks: unknown[];
let slot: unknown;
let settings: AppSettings;
let client: QueryClient;
const onClone = vi.fn();
let info: ReturnType<typeof vi.spyOn>;
let rows: AppNotification[];
/** Every repository and tab the store showed since the case began. */
let seen: string[];
let stopRecording: () => void;

/** The gates a case made; a failed one leaves them closed. */
const releases: (() => void)[] = [];
/** Makes `key` wait; the returned call answers it and everything after. */
function hold(key: string) {
  let open = () => undefined as void;
  h.gates.set(
    key,
    new Promise<void>((r) => {
      open = r;
    }),
  );
  releases.push(open);
  return async () => {
    h.gates.delete(key);
    open();
    await flush();
  };
}

async function answer(cmd: string, args: Record<string, unknown> = {}) {
  const at = String(args.path ?? args.repoPath ?? "").replaceAll("\\", "/");
  // Read as the command runs; the answer travels after it.
  const launch = slot;
  if (cmd === "take_launch_request") slot = null;
  const taken = cmd === "os_notification_take_clicks" ? clicks.splice(0) : [];
  const key = at === "" ? cmd : `${cmd} ${at}`;
  await h.gates.get(key);
  if (h.failing.has(cmd)) throw new Error(`failed: ${cmd}`);
  const own = h.answers.get(key);
  if (own !== undefined) return own();
  switch (cmd) {
    case "take_launch_request":
      return launch;
    case "os_notification_take_clicks":
      return taken;
    case "os_notification_show":
      return true;
    case "validate_repo":
      return { root: at, name: at.split("/").pop() };
    case "git_repo_identity":
      return `${at}/.git`;
    case "git_worktree_list_user":
      return [{ path: at, isMain: true }];
    default:
      throw new Error(`unanswered: ${cmd}`);
  }
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
const emit = (event: string) =>
  act(() => {
    for (const cb of [...(h.handlers.get(event) ?? [])]) cb();
  });
const about = (
  repoPath: string,
  over: Partial<NotificationClick> = {},
): NotificationClick => ({
  id: rows[0]?.id,
  kind: "ci-run",
  repoPath,
  repoName: repoPath.split("/").pop() ?? "",
  repoId: `${repoPath}/.git`,
  target: RUN,
  ...over,
});
const pushClick = (clickedAt: number, click = about(BETA)) =>
  clicks.push(JSON.parse(JSON.stringify({ clickedAt, click })));
/** Windows reports a click made at `at`. */
async function clicked(at: number, click?: NotificationClick) {
  pushClick(at, click);
  emit("os-notification-click");
  await flush();
}
const OPEN: LaunchRequest = { kind: "open", path: GAMMA, origin: "terminal" };
/** The same folder, chosen in the system's own menu. */
const CHOSEN: LaunchRequest = { ...OPEN, origin: "folderMenu" };
/** A second launch hands over a command typed at `askedAt`. */
async function typed(askedAt: number, request = OPEN) {
  slot = { askedAt, request };
  emit("launch-request");
  await flush();
}
/** An unread row for a click to leave unread. */
async function row() {
  emitNotification({
    source: "prActivity",
    row: {
      kind: "ci-run",
      tone: "info",
      title: "the row",
      repoPath: BETA,
      repoName: "beta",
      target: RUN,
    },
    os: { title: "the row", body: "body", focus: "always" },
  });
  await flush();
}
const isRead = () => rows.map((r) => r.read);
function openDialog(attr?: string) {
  const el = document.createElement("div");
  el.setAttribute("data-slot", "dialog-content");
  el.setAttribute("data-open", "");
  if (attr) el.setAttribute(attr, "");
  document.body.append(el);
  return el;
}
/** A click whose folder is none of the user's, which only their worktree lists tell. */
const unknown = () => about("C:/elsewhere");
const UNKNOWN =
  "GitDesktop couldn't find the folder for elsewhere in your repository list or open tabs, so nothing was opened.";
/** Takes the command's repository out of the list, whose folders a click checks too: a
 *  hold on the command's check would hold the click as well. */
const unlistGamma = () => {
  settings.recentRepos = settings.recentRepos.filter((r) => r.path !== GAMMA);
};
/** Windows reports one made now, which is refused before this returns. */
async function refused(at = later()) {
  const before = info.mock.calls.length;
  await clicked(at, unknown());
  await waitFor(() =>
    expect(info.mock.calls.slice(before)).toEqual([[UNKNOWN]]),
  );
}
/** Keeps an {@link unknown} click undecided until it is called. */
const holdUnknown = () => hold(`git_worktree_list_user ${ALPHA}`);
/** The repositories the store showed since the case began, in order. */
const repos = () => [...new Set(seen.map((s) => s.split(" ")[0]))];
const lands = (repo: string) => waitFor(() => expect(st().repoPath).toBe(repo));

function Both({ ready }: { ready: boolean }) {
  rows = useNotifications();
  // In App's order.
  useNotificationClicks({ ready });
  useLaunchRequests({ ready, onClone });
  return null;
}
const tree = (ready: boolean, strict = false) => {
  const inner = (
    <QueryClientProvider client={client}>
      <Both ready={ready} />
    </QueryClientProvider>
  );
  return strict ? <StrictMode>{inner}</StrictMode> : inner;
};
async function mount(ready = true, strict = false) {
  const view = render(tree(ready, strict));
  await flush();
  return view;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: clock });
  h.handlers.clear();
  h.gates.clear();
  h.failing.clear();
  h.answers.clear();
  onClone.mockReset();
  h.taps.clear();
  clicks = [];
  slot = null;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  installTransport({
    invoke: (cmd, args) => answer(cmd, args) as Promise<never>,
  });
  await __resetRepoTabsForTests();
  settings = structuredClone(DEFAULT_SETTINGS);
  settings.recentRepos = [ALPHA, BETA, GAMMA].map((path) => ({
    path,
    name: path.split("/").pop(),
  })) as AppSettings["recentRepos"];
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(settings),
  );
  vi.mocked(openAutomationResult)
    .mockReset()
    .mockImplementation(async (_repo, _id, _repoId, mayShow) => {
      mayShow?.();
    });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, structuredClone(settings));
  info = vi.spyOn(toast, "info");
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetNavHistoryForTests();
    clearAllNotifications();
    st().openRepo({ root: ALPHA, name: "alpha" });
  });
  rows = [];
  seen = [];
  stopRecording = useUiStore.subscribe(({ repoPath, repoTab }) => {
    const now = `${repoPath} ${repoTab}`;
    if (now !== (seen.at(-1) ?? `${ALPHA} changes`)) seen.push(now);
  });
});
afterEach(async () => {
  // Both hooks chain their takes in module state, which the next case shares.
  h.gates.clear();
  for (const open of releases.splice(0)) open();
  await flush();
  stopRecording();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const el of document.querySelectorAll("body > [data-slot]")) el.remove();
});

describe("with the app running", () => {
  it("each alone opens its repository", async () => {
    await mount();
    await clicked(later());
    await lands(BETA);
    expect(st().repoTab).toBe("actions");
    await typed(later());
    await lands(GAMMA);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ["another repository", BETA],
    ["the repository on screen", ALPHA],
  ])(
    "a command typed while an older click for %s resolves wins, though its take answers last",
    async (_n, repo) => {
      await mount();
      await row();
      const folderChecked = hold(`validate_repo ${repo}`);
      await clicked(later(), about(repo));
      const taken = hold("take_launch_request");
      await typed(later());
      await folderChecked();
      expect(seen).toEqual([]);
      await taken();
      await lands(GAMMA);
      expect(repos()).toEqual([GAMMA]);
      expect(isRead()).toEqual([false]);
      expect(info).not.toHaveBeenCalled();
    },
  );

  const task = { folder: BETA, repoName: "beta" } as Parameters<
    typeof openTaskRun
  >[0];
  it.each([
    [
      "a bell row",
      () =>
        openNotification(about(BETA), {
          queryClient: client,
          onClose: () => undefined,
        }),
    ],
    ["a task row", () => openTaskRun(task, { onClose: () => undefined })],
  ])(
    "a command typed while %s resolves wins, though its take answers after the landing",
    async (_n, press) => {
      await mount();
      const folderChecked = hold(`validate_repo ${BETA}`);
      act(press);
      const taken = hold("take_launch_request");
      await typed(later());
      await folderChecked();
      await lands(BETA);
      await taken();
      await lands(GAMMA);
    },
  );

  it("a command typed while an older click waits on its warm-up wins", async () => {
    await mount();
    const warmed = hold(`warm ${BETA}`);
    await clicked(later());
    await typed(later());
    await lands(GAMMA);
    await warmed();
    expect(repos()).toEqual([GAMMA]);
  });

  it("a click newer than a command wins, though its event came first and its take answers last", async () => {
    await mount();
    const [older, newer] = [later(), later()];
    const taken = hold("os_notification_take_clicks");
    await clicked(newer);
    await typed(older);
    expect(seen).toEqual([]);
    await taken();
    await lands(BETA);
    await flush();
    expect(repos()).toEqual([BETA]);
    expect(info).not.toHaveBeenCalled();
  });

  it("a click newer than a command that still validates wins", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later());
    await lands(BETA);
    await validated();
    expect(repos()).toEqual([BETA]);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ["older than the click", 0, BETA],
    ["newer than the click", 1, GAMMA],
  ])(
    "a click on the plugin's pop-up counts from its callback: a command %s",
    async (_n, order, winner) => {
      const moments = [later(), later()];
      const at = moments[1 - order];
      vi.useFakeTimers({ toFake: ["Date"], now: at });
      const tap = async () => {
        const notification = { extra: { click: about(BETA) } };
        act(() => {
          for (const cb of [...h.taps]) cb({ actionId: "tap", notification });
        });
        await flush();
      };
      await mount();
      const validated = hold(`validate_repo ${order === 0 ? GAMMA : BETA}`);
      if (order === 1) await tap();
      vi.setSystemTime(moments[1]);
      await typed(moments[order]);
      if (order === 0) await tap();
      await validated();
      expect(repos()).toEqual([winner]);
      expect(info).not.toHaveBeenCalled();
    },
  );

  it("a newer click that a dialog refuses still ends the command, which says nothing", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    openDialog();
    await clicked(later());
    await validated();
    expect(seen).toEqual([]);
    expect(info.mock.calls).toEqual([
      ["A dialog is open, so the notification wasn't opened."],
    ]);
  });

  it("a newer click that a dialog refuses ends a command typed ahead of the clock too", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later() + 60_000);
    const dialog = openDialog();
    await clicked(later());
    dialog.remove();
    await validated();
    await flush();
    expect(seen).toEqual([]);
    expect(info.mock.calls).toEqual([
      ["A dialog is open, so the notification wasn't opened."],
    ]);
  });

  it("a newer click for an unknown folder says so, and the command opens all the same", async () => {
    unlistGamma();
    await mount();
    await row();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await refused();
    await validated();
    await lands(GAMMA);
    expect(repos()).toEqual([GAMMA]);
    expect(isRead()).toEqual([false]);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("a click whose own take failed leaves a waiting command to open", async () => {
    await mount();
    const taken = hold("os_notification_take_clicks");
    h.failing.add("os_notification_take_clicks");
    await clicked(later());
    await typed(later());
    expect(seen).toEqual([]);
    await taken();
    await lands(GAMMA);
    expect(info).not.toHaveBeenCalled();
  });

  it("a command whose own take failed leaves a waiting click to open", async () => {
    await mount();
    const taken = hold("take_launch_request");
    h.failing.add("take_launch_request");
    await typed(later());
    await clicked(later());
    expect(seen).toEqual([]);
    await taken();
    await lands(BETA);
    expect(info).not.toHaveBeenCalled();
  });

  it("of two clicks waiting for a command's take the newer lands alone", async () => {
    await mount();
    const taken = hold("take_launch_request");
    await typed(later());
    await clicked(later());
    await clicked(later(), about(ALPHA));
    await taken();
    await waitFor(() => expect(st().repoTab).toBe("actions"));
    expect(repos()).toEqual([ALPHA]);
  });

  it("AI features hidden while a click waits are named for it, and a dialog opened since for the command", async () => {
    await mount();
    const taken = hold("take_launch_request");
    await typed(later());
    await clicked(
      later(),
      about(BETA, { kind: "agent-done", target: { type: "agent" } }),
    );
    client.setQueryData(settingsKeys.settings, { ...settings, hideAi: true });
    openDialog();
    await taken();
    expect(info.mock.calls).toEqual([
      ["AI features are hidden, so nothing was opened."],
      ["Close the open dialog, then run the command again."],
    ]);
  });

  it("the same moment on both leaves it to the order of their events", async () => {
    await mount();
    const folderChecked = hold(`validate_repo ${BETA}`);
    const at = later();
    await clicked(at);
    await typed(at);
    await lands(GAMMA);
    await folderChecked();
    expect(repos()).toEqual([GAMMA]);
  });

  it("the newer one alone lands under StrictMode, where each hook takes once more", async () => {
    pushClick(later());
    slot = { askedAt: later(), request: OPEN };
    await mount(true, true);
    await lands(GAMMA);
    await flush();
    expect(repos()).toEqual([GAMMA]);
  });
});

describe("a newest request that opens nothing leaves the other one", () => {
  it.each<[string, Partial<NotificationClick>]>([
    ["a click with nothing to open", { target: undefined }],
    [
      "a click on a hidden AI feature",
      { kind: "agent-done", target: { type: "agent" } },
    ],
  ])("%s", async (_n, over) => {
    settings.hideAi = true;
    client.setQueryData(settingsKeys.settings, structuredClone(settings));
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later(), about(BETA, over));
    await validated();
    await lands(GAMMA);
  });

  it("a command that isn't valid", async () => {
    const error = vi.spyOn(toast, "error");
    await mount();
    const folderChecked = hold(`validate_repo ${BETA}`);
    await clicked(later());
    await typed(later(), { kind: "invalid", message: "Unknown option --x." });
    await folderChecked();
    await lands(BETA);
    expect(error.mock.calls).toEqual([["Unknown option --x."]]);
  });
});

const result = () =>
  about(BETA, { target: { type: "automation-result", id: "r1" } });

describe("a click on a stored result", () => {
  it("ends no older command", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later(), result());
    expect(openAutomationResult).toHaveBeenCalledTimes(1);
    await validated();
    await lands(GAMMA);
  });

  it.each([
    ["before it is read", "os_notification_take_clicks", 0],
    ["while it is read", "result", 1],
  ])(
    "is dropped by a newer command %s, its row unread",
    async (_n, key, reads) => {
      await mount();
      await row();
      const shown = vi.fn();
      vi.mocked(openAutomationResult).mockImplementation(
        async (_repo, _id, _repoId, mayShow) => {
          await h.gates.get("result");
          if (mayShow?.()) shown();
        },
      );
      const answered = hold(key);
      await clicked(later(), result());
      const validated = hold(`validate_repo ${GAMMA}`);
      await typed(later());
      await answered();
      expect(openAutomationResult).toHaveBeenCalledTimes(reads);
      expect(shown).not.toHaveBeenCalled();
      expect(isRead()).toEqual([false]);
      await validated();
      await lands(GAMMA);
    },
  );
});

describe("against opens made inside the app", () => {
  it.each([
    ["a repository", () => about(BETA)],
    ["a stored result", result],
  ])(
    "one made after a click for %s was reported keeps the screen, and the click is silent",
    async (_n, click) => {
      await mount();
      await row();
      const taken = hold("os_notification_take_clicks");
      await clicked(later(), click());
      act(() => {
        claimRepoOpen();
        st().openRepo({ root: GAMMA, name: "gamma" });
      });
      await taken();
      expect(repos()).toEqual([GAMMA]);
      expect(openAutomationResult).not.toHaveBeenCalled();
      expect(isRead()).toEqual([false]);
      expect(info).not.toHaveBeenCalled();
    },
  );

  it("a click such an open outranks ends no command, though it is the newest", async () => {
    await mount();
    const [older, newer] = [later(), later()];
    const taken = hold("os_notification_take_clicks");
    await clicked(newer, about(ALPHA));
    act(() => {
      claimRepoOpen();
      st().openRepo({ root: BETA, name: "beta" });
    });
    await typed(older);
    await taken();
    await lands(GAMMA);
  });

  it("a click with nothing to open is read, whatever was opened since", async () => {
    await mount();
    await row();
    const taken = hold("os_notification_take_clicks");
    await clicked(later(), about(BETA, { target: undefined }));
    act(() => {
      claimRepoOpen();
    });
    await taken();
    expect(isRead()).toEqual([true]);
    expect(seen).toEqual([]);
  });

  it("a bell row clicked after an OS click wins over it", async () => {
    await mount();
    const folderChecked = hold(`validate_repo ${BETA}`);
    await clicked(later());
    act(() =>
      openNotification(about(GAMMA), {
        queryClient: client,
        onClose: () => undefined,
      }),
    );
    await lands(GAMMA);
    await folderChecked();
    expect(repos()).toEqual([GAMMA]);
  });

  it("a landing whose place a later open took lands nothing, not even at once", async () => {
    await mount();
    const place = reserveRepoOpenOrder();
    claimRepoOpen();
    act(() =>
      st().openRun({ repoPath: BETA, repoName: "beta", runId: 9, place }),
    );
    await flush();
    expect(seen).toEqual([]);
  });

  it("a command refused by the click's own Settings prompt leaves the click to its answer", async () => {
    await mount();
    await row();
    let resume: (() => void) | undefined;
    act(() => {
      st().openSettings();
      st().setSettingsLeaveGuard((go) => {
        resume = go;
        openDialog(LEAVE_PROMPT_ATTR);
      });
    });
    await flush();
    await clicked(later());
    expect(resume).toBeDefined();
    await typed(later());
    expect(info.mock.calls).toEqual([
      ["Close the open dialog, then run the command again."],
    ]);
    act(() => {
      st().setSettingsLeaveGuard(null);
      resume?.();
    });
    await lands(BETA);
    expect(st().view).toBe("repo");
    expect(isRead()).toEqual([true]);
  });
});

describe("with both waiting for the app to start", () => {
  it.each([
    ["click", "click"],
    ["click", "command"],
    ["command", "click"],
    ["command", "command"],
  ])(
    "the newer %s wins when the %s's take answers first",
    async (newer, first) => {
      const [older, last] = [later(), later()];
      rows = [];
      pushClick(newer === "click" ? last : older);
      slot = { askedAt: newer === "click" ? older : last, request: OPEN };
      const answered = hold(
        first === "click"
          ? "take_launch_request"
          : "os_notification_take_clicks",
      );
      const view = await mount(false);
      view.rerender(tree(true));
      await flush();
      await answered();
      const winner = newer === "click" ? BETA : GAMMA;
      await lands(winner);
      await flush();
      expect(repos()).toEqual([winner]);
      expect(info).not.toHaveBeenCalled();
    },
  );
});

const CLONE: LaunchRequest = {
  kind: "clone",
  source: "octo/one",
  parentDir: "C:/code",
};
/** An open made in the app, as the switcher makes it. */
const openInApp = () =>
  act(() => {
    claimRepoOpen();
    st().openRepo({ root: BETA, name: "beta" });
  });
const navigate = () => act(() => st().setRepoTab("history"));
/** GAMMA's place in the store, whatever tab. */
const openedGamma = () => repos().includes(GAMMA);

describe("a click that opens nothing gives the command it beat its turn", () => {
  beforeEach(unlistGamma);

  it.each([
    ["once the command's folder is read", false],
    ["while the command's folder is read", true],
  ])("when it ends late, %s", async (_n, held) => {
    await mount();
    const listed = holdUnknown();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later(), unknown());
    if (!held) await validated();
    expect(info).not.toHaveBeenCalled();
    await listed();
    expect(seen).toEqual(held ? [] : [`${GAMMA} changes`]);
    await validated();
    await lands(GAMMA);
    expect(repos()).toEqual([GAMMA]);
    expect(info.mock.calls).toEqual([[UNKNOWN]]);
  });

  it.each([
    ["once its folder is read", false],
    ["while its folder is read", true],
  ])("so does a folder menu's choice, %s", async (_n, held) => {
    await mount();
    const listed = holdUnknown();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later(), CHOSEN);
    await clicked(later(), unknown());
    if (!held) await validated();
    await listed();
    await validated();
    await lands(GAMMA);
    expect(repos()).toEqual([GAMMA]);
    expect(info.mock.calls).toEqual([[UNKNOWN]]);
  });

  it("also when the command is handed over only after the click ended", async () => {
    await mount();
    const [older, newer] = [later(), later()];
    await refused(newer);
    await typed(older);
    await lands(GAMMA);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("also when both were made at the same moment", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    const at = later();
    await typed(at);
    await refused(at);
    await validated();
    await lands(GAMMA);
  });

  it("also when the click's moment lies ahead of the clock", async () => {
    const start = later();
    await mount();
    const taken = hold("take_launch_request");
    await typed(start - 1);
    await clicked(start + 60_000, unknown());
    clock += 5;
    vi.setSystemTime(clock);
    await taken();
    await lands(GAMMA);
    expect(info.mock.calls).toEqual([[UNKNOWN]]);
  });

  it.each([
    ["running", true],
    ["starting", false],
  ])("a clone's dialog opens, with the app %s", async (_n, running) => {
    const [older, newer] = [later(), later()];
    const listed = holdUnknown();
    if (running) {
      await mount();
      const taken = hold("os_notification_take_clicks");
      await clicked(newer, unknown());
      await typed(older, CLONE);
      await taken();
    } else {
      pushClick(newer, unknown());
      slot = { askedAt: older, request: CLONE };
      const view = await mount(false);
      view.rerender(tree(true));
      await flush();
    }
    expect(onClone).not.toHaveBeenCalled();
    await listed();
    expect(onClone.mock.calls).toEqual([
      [{ source: "octo/one", parentDir: "C:/code" }],
    ]);
    expect(info.mock.calls).toEqual([[UNKNOWN]]);
  });

  it.each([
    ["the click's take answers last", "os_notification_take_clicks", false],
    ["the command's take answers last", "take_launch_request", false],
    ["the click takes long to decide", "lists", false],
    ["React mounts twice", null, true],
  ])("with both waiting for the app to start: %s", async (_n, key, strict) => {
    slot = { askedAt: later(), request: OPEN };
    pushClick(later(), unknown());
    const answered =
      key === "lists" ? holdUnknown() : key === null ? flush : hold(key);
    const view = await mount(strict, strict);
    view.rerender(tree(true, strict));
    await flush();
    await answered();
    await lands(GAMMA);
    await flush();
    expect(repos()).toEqual([GAMMA]);
    expect(info.mock.calls).toEqual([[UNKNOWN]]);
  });

  it("names a folder that is no repository once", async () => {
    const error = vi.spyOn(toast, "error");
    h.answers.set(`validate_repo ${GAMMA}`, () => {
      throw { kind: "notARepo", message: "not a git repository" };
    });
    // The click retires the first try, so the folder is named without an offer.
    h.answers.set(`git_check_folder ${GAMMA}`, () => ({
      kind: "ready",
      name: "gamma",
      folder: GAMMA,
      hasFiles: true,
      hasReadme: false,
      hasGitignore: false,
    }));
    await mount();
    const listed = holdUnknown();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later(), unknown());
    await validated();
    await listed();
    expect(error.mock.calls).toEqual([
      [
        "gamma isn't a Git repository",
        { description: undefined, duration: 10_000 },
      ],
    ]);
    expect(useInitFolder.getState().offer).toBeNull();
    expect(seen).toEqual([]);
  });

  it.each([
    ["a command", OPEN, "Close the open dialog, then run the command again."],
    [
      "a folder menu's choice",
      CHOSEN,
      "Close the open dialog, then choose Open in GitDesktop again.",
    ],
  ])("a dialog opened since refuses %s", async (_n, request, refusal) => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later(), request);
    await refused();
    openDialog();
    await validated();
    expect(seen).toEqual([]);
    expect(info.mock.calls).toEqual([[UNKNOWN], [refusal]]);
  });
});

it("a command no click handed on opens however long the app takes to start", async () => {
  slot = { askedAt: later(), request: OPEN };
  const view = await mount(false);
  clock += 60_000;
  vi.setSystemTime(clock);
  view.rerender(tree(true));
  await lands(GAMMA);
});

describe("a command handed its turn has an age limit", () => {
  beforeEach(unlistGamma);

  it.each([
    ["15 seconds old opens", 15_000, [GAMMA]],
    ["a moment older doesn't", 15_001, []],
    ["typed ahead of a clock set back since doesn't", -1, []],
  ])("%s", async (_n, age, opened) => {
    await mount();
    const listed = holdUnknown();
    const validated = hold(`validate_repo ${GAMMA}`);
    const typedAt = later();
    await typed(typedAt);
    await clicked(later(), unknown());
    vi.setSystemTime(typedAt + age);
    await listed();
    await waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    await validated();
    await flush();
    expect(repos()).toEqual(opened);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a click is taken", true],
    ["the app isn't ready", false],
  ])("which can pass while %s; a newer one opens", async (_n, ready) => {
    const view = await mount();
    const listed = holdUnknown();
    const typedAt = later();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(typedAt);
    await clicked(later(), unknown());
    let waited = async () => {
      view.rerender(tree(true));
      await flush();
    };
    if (ready) {
      waited = hold("os_notification_take_clicks");
      await clicked(later(), about(BETA, { target: undefined }));
    } else view.rerender(tree(false));
    await listed();
    await waitFor(() => expect(info.mock.calls).toEqual([[UNKNOWN]]));
    await validated();
    expect(seen).toEqual([]);
    clock = typedAt + 15_001;
    vi.setSystemTime(clock);
    await waited();
    await flush();
    expect(seen).toEqual([]);
    expect(info).toHaveBeenCalledTimes(1);
    await typed(later(), { kind: "open", path: BETA, origin: "terminal" });
    await lands(BETA);
    expect(repos()).toEqual([BETA]);
  });
});

describe("a command that had its turn is not brought back by a refused click", () => {
  beforeEach(unlistGamma);

  it.each([
    ["was typed", false],
    ["had its folder read", true],
  ])("a dialog was open as it %s", async (_n, late) => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    let dialog = late ? null : openDialog();
    await typed(later());
    dialog ??= openDialog();
    await validated();
    expect(info.mock.calls).toEqual([
      ["Close the open dialog, then run the command again."],
    ]);
    dialog.remove();
    await refused();
    await flush();
    expect(seen).toEqual([]);
  });

  it("its Clone dialog was shown", async () => {
    await mount();
    await typed(later(), CLONE);
    expect(onClone).toHaveBeenCalledTimes(1);
    await refused();
    await flush();
    expect(onClone).toHaveBeenCalledTimes(1);
  });

  it("the user navigated between the click and its take", async () => {
    await mount();
    const [older, newer] = [later(), later()];
    const taken = hold("os_notification_take_clicks");
    await clicked(newer, unknown());
    await typed(older);
    navigate();
    await taken();
    await waitFor(() => expect(info.mock.calls).toEqual([[UNKNOWN]]));
    await flush();
    expect(openedGamma()).toBe(false);
  });
});

describe("a click that opens something, or is beaten, keeps the command it beat ended", () => {
  beforeEach(unlistGamma);

  it("also after a later click is refused", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later());
    await lands(BETA);
    await validated();
    await refused();
    await flush();
    expect(repos()).toEqual([BETA]);
  });

  it.each([
    ["refused too", unknown, []],
    ["opened", () => about(ALPHA), [ALPHA]],
  ])(
    "a click beaten while it was being decided, by one that is %s",
    async (_n, second, opened) => {
      await mount();
      const folderChecked = hold(`validate_repo ${BETA}`);
      const validated = hold(`validate_repo ${GAMMA}`);
      await typed(later());
      await clicked(later());
      await clicked(later(), second());
      await folderChecked();
      await validated();
      await flush();
      expect(repos()).toEqual(opened);
    },
  );

  it("a click refused at the very moment another counts as made leaves that one to open", async () => {
    await mount();
    const now = later();
    const taken = hold("take_launch_request");
    const folderChecked = hold(`validate_repo ${BETA}`);
    await typed(now - 1);
    // Both moments lie ahead of the clock, so each counts as made now.
    pushClick(
      now + 10_000,
      about(BETA, { kind: "agent-done", target: { type: "agent" } }),
    );
    await clicked(now + 20_000);
    client.setQueryData(settingsKeys.settings, { ...settings, hideAi: true });
    await taken();
    await flush();
    expect(info.mock.calls).toEqual([
      ["AI features are hidden, so nothing was opened."],
    ]);
    expect(seen).toEqual([]);
    await folderChecked();
    await lands(BETA);
    await flush();
    expect(repos()).toEqual([BETA]);
  });

  it("two clicks refused one after the other leave the command to open", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await refused();
    await refused();
    await validated();
    await lands(GAMMA);
    expect(repos()).toEqual([GAMMA]);
  });

  it("a refused click, then one that opens: the second alone lands", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await refused();
    await clicked(later());
    await validated();
    await lands(BETA);
    await flush();
    expect(repos()).toEqual([BETA]);
  });

  it("a newer command alone opens when it comes before the older one lands", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await refused();
    await typed(later(), { kind: "open", path: BETA, origin: "terminal" });
    await validated();
    await lands(BETA);
    await flush();
    expect(repos()).toEqual([BETA]);
  });

  it("a newer command typed while the click is decided opens alone", async () => {
    await mount();
    const listed = holdUnknown();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later(), unknown());
    await typed(later(), { kind: "open", path: BETA, origin: "terminal" });
    await listed();
    await validated();
    await lands(BETA);
    await flush();
    expect(repos()).toEqual([BETA]);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("a clone handed its turn while a newer command is being taken", () => {
  beforeEach(unlistGamma);

  it("shows no dialog, and the newer command alone lands", async () => {
    onClone.mockImplementation(() => openDialog());
    await mount();
    const [older, newer] = [later(), later()];
    const listed = holdUnknown();
    let clicksTaken = hold("os_notification_take_clicks");
    await clicked(newer, unknown());
    await typed(older, CLONE);
    await clicksTaken();
    // The clone waits for this click take once its own click is refused.
    clicksTaken = hold("os_notification_take_clicks");
    await clicked(later(), about(BETA, { target: undefined }));
    await listed();
    await waitFor(() => expect(info.mock.calls).toEqual([[UNKNOWN]]));
    const commandTaken = hold("take_launch_request");
    await typed(later(), { kind: "open", path: BETA, origin: "terminal" });
    await clicksTaken();
    await commandTaken();
    await flush();
    expect(onClone).not.toHaveBeenCalled();
    expect(repos()).toEqual([BETA]);
    expect(info).toHaveBeenCalledTimes(1);
  });
});

describe("a choice made in the app keeps the command ended", () => {
  beforeEach(unlistGamma);

  const choices: [string, () => void][] = [
    ["a repository opened", openInApp],
    ["a navigation", navigate],
    ["Settings opened", () => act(() => st().openSettings())],
  ];
  const moments = ["before the click", "while it is decided", "after it ended"];
  it.each(
    choices.flatMap(([what, choose]) =>
      moments.map((when) => [what, when, choose] as const),
    ),
  )("%s %s", async (_what, when, choose) => {
    await mount();
    const listed = holdUnknown();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    if (when === moments[0]) choose();
    await clicked(later(), unknown());
    if (when === moments[1]) choose();
    await listed();
    if (when === moments[2]) choose();
    await validated();
    await flush();
    expect(openedGamma()).toBe(false);
  });

  it("a clone's too, once the user navigated", async () => {
    await mount();
    const [older, newer] = [later(), later()];
    const listed = holdUnknown();
    const taken = hold("os_notification_take_clicks");
    await clicked(newer, unknown());
    await typed(older, CLONE);
    await taken();
    navigate();
    await listed();
    expect(onClone).not.toHaveBeenCalled();
  });
});

const GONE = "C:/repos/gone";
const session = { type: "agent", sessionId: "a" } as const;
/** A session of the list, whose own folder is `repoPath`. */
const listSession = (repoPath: string) =>
  useAgentStore.setState({
    summaries: { a: working("a", { repoPath }) },
    importState: null,
  });
const agentClick = (repoPath: string) =>
  about(repoPath, { kind: "agent-done", target: session });
const notARepo = () => {
  throw { kind: "notARepo", message: "not a git repository" };
};
const upstream = (upstreamProject?: string) =>
  about(BETA, {
    target: {
      type: "pr",
      kind: "remote",
      ref: "7",
      lens: "upstream",
      upstreamProject,
    },
  });
/** The reads an upstream pull request's click waits for, as they let it land. */
function upstreamReads() {
  const origin = { host: "github.com", provider: "github", path: "up/one" };
  h.answers.set(`forge_status ${BETA}`, () => ({
    provider: "github",
    authenticated: true,
  }));
  h.answers.set(`git_remotes ${BETA}`, () => ["origin", "upstream"]);
  h.answers.set(`repo_origin_path ${BETA}`, () => origin);
  return origin;
}

describe("how a click ends decides whether the command opens", () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    unlistGamma();
    error = vi.spyOn(toast, "error");
  });
  afterEach(() =>
    useAgentStore.setState(useAgentStore.getInitialState(), true),
  );

  /** A command, then `click`, both undecided until `during` ran. */
  async function beaten(click: NotificationClick, during = () => undefined) {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later(), click);
    during();
    await validated();
    await flush();
  }
  const said = () => [...info.mock.calls, ...error.mock.calls].length;

  it.each<[string, () => NotificationClick]>([
    [
      "its folder is gone",
      () => {
        h.answers.set(`validate_repo ${BETA}`, notARepo);
        return about(BETA);
      },
    ],
    [
      "the user's folders can't be read",
      () => {
        vi.mocked(loadSettings).mockRejectedValue(new Error("unreadable"));
        return unknown();
      },
    ],
    [
      "the upstream reads fail",
      () => {
        upstreamReads();
        h.answers.delete(`git_remotes ${BETA}`);
        return upstream();
      },
    ],
    [
      "the upstream remote can't be read",
      () => {
        upstreamReads();
        h.answers.delete(`repo_origin_path ${BETA}`);
        return upstream("up/one");
      },
    ],
    [
      "its origin is on another host",
      () => {
        upstreamReads().provider = "gitlab";
        return upstream();
      },
    ],
    [
      "its upstream points elsewhere",
      () => {
        upstreamReads();
        return upstream("up/other");
      },
    ],
    [
      "its upstream lens doesn't hold",
      () => {
        upstreamReads();
        h.answers.set(`git_remotes ${BETA}`, () => ["origin"]);
        return upstream();
      },
    ],
    ["the session list can't be read", () => agentClick(BETA)],
    [
      "its session's folder is gone and no other is known",
      () => {
        listSession(GONE);
        h.answers.set(`validate_repo ${GONE}`, notARepo);
        return agentClick("C:/elsewhere");
      },
    ],
    [
      "its session's folder can't be checked",
      () => {
        listSession(GONE);
        h.answers.set(`validate_repo ${GONE}`, () => {
          throw new Error("denied");
        });
        return agentClick(BETA);
      },
    ],
  ])("opens it: %s", async (_n, click) => {
    await beaten(click());
    await lands(GAMMA);
    expect(repos()).toEqual([GAMMA]);
    expect(said()).toBe(1);
  });

  it("opens it: something in the click threw", async () => {
    info.mockImplementationOnce(() => {
      throw new Error("unexpected");
    });
    await beaten(unknown());
    await lands(GAMMA);
  });

  it.each([
    [
      "AI features were hidden",
      "AI features are hidden, so nothing was opened.",
    ],
    [
      "its upstream remote went",
      "This pull request is in the upstream repository, and beta has no upstream remote now, so nothing was opened.",
    ],
  ])("opens it: %s while the landing warmed up", async (why, sentence) => {
    upstreamReads();
    await mount();
    const warmed = hold(`warm ${BETA}`);
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    const hidesAi = why.startsWith("AI");
    await clicked(
      later(),
      hidesAi
        ? about(BETA, { kind: "agent-done", target: { type: "agent" } })
        : upstream(),
    );
    expect(info).not.toHaveBeenCalled();
    if (hidesAi)
      client.setQueryData(settingsKeys.settings, { ...settings, hideAi: true });
    else client.setQueryData(["repo", BETA, "remotes"], ["origin"]);
    await warmed();
    await validated();
    await lands(GAMMA);
    expect(repos()).toEqual([GAMMA]);
    expect(info.mock.calls).toEqual([[sentence]]);
  });

  it("opens it: AI features were hidden while the click waited for a take", async () => {
    await mount();
    const taken = hold("take_launch_request");
    await typed(later());
    await clicked(
      later(),
      about(BETA, { kind: "agent-done", target: { type: "agent" } }),
    );
    client.setQueryData(settingsKeys.settings, { ...settings, hideAi: true });
    await taken();
    await lands(GAMMA);
    expect(info.mock.calls).toEqual([
      ["AI features are hidden, so nothing was opened."],
    ]);
  });

  it("keeps it ended: the click showed the Agent tab without its session", async () => {
    listSession(GONE);
    h.answers.set(`validate_repo ${GONE}`, notARepo);
    await beaten(agentClick(BETA));
    expect(repos()).toEqual([BETA]);
    expect(st().repoTab).toBe("agent");
  });

  it("keeps it ended: a dialog refused the session's landing", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 1 });
    listSession(ALPHA);
    await mount();
    const watched = hold("agent_sessions_watch");
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later(), agentClick(ALPHA));
    openDialog();
    await watched();
    await validated();
    expect(seen).toEqual([]);
    expect(info.mock.calls).toEqual([
      ["A dialog is open, so the notification wasn't opened."],
    ]);
  });

  it("keeps it ended: a stored result that opens nothing ended no command", async () => {
    await mount();
    const folderChecked = hold(`validate_repo ${BETA}`);
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later());
    await clicked(later(), {
      ...unknown(),
      repoId: undefined,
      target: { type: "automation-result", id: "r1" },
    });
    await validated();
    await folderChecked();
    await flush();
    expect(openedGamma()).toBe(false);
    expect(info.mock.calls).toEqual([[UNKNOWN]]);
  });
});

describe("a link against a notification click", () => {
  const LINK: LinkRequest = {
    kind: "link",
    host: "github.com",
    owner: "acme",
    name: "gamma",
    url: "https://github.com/acme/gamma",
    pr: null,
    branch: null,
    filepath: null,
  };
  const ORIGIN = `repo_origin_path ${GAMMA}`;
  beforeEach(() => {
    settings.recentRepos = settings.recentRepos.map((r) =>
      r.path === GAMMA ? { ...r, host: "github.com", owner: "acme" } : r,
    );
    h.answers.set(ORIGIN, () => ({
      host: "github.com",
      authority: "github.com",
      path: "acme/gamma",
      provider: "github",
    }));
  });

  it("alone switches to its repository", async () => {
    await mount();
    await typed(later(), LINK);
    await lands(GAMMA);
    expect(onClone).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ["click", "click"],
    ["click", "link"],
    ["link", "click"],
    ["link", "link"],
  ])(
    "with both waiting for the app to start, the newer %s wins when the %s's take answers first",
    async (newer, first) => {
      const [older, last] = [later(), later()];
      pushClick(newer === "click" ? last : older);
      slot = { askedAt: newer === "click" ? older : last, request: LINK };
      const answered = hold(
        first === "click"
          ? "take_launch_request"
          : "os_notification_take_clicks",
      );
      const view = await mount(false);
      view.rerender(tree(true));
      await flush();
      await answered();
      const winner = newer === "click" ? BETA : GAMMA;
      await lands(winner);
      await flush();
      expect(repos()).toEqual([winner]);
      expect(onClone).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    },
  );

  it("in a running app, a click newer than a link still being looked up wins", async () => {
    await mount();
    const read = hold(ORIGIN);
    await typed(later(), LINK);
    await clicked(later());
    await lands(BETA);
    await read();
    expect(repos()).toEqual([BETA]);
    expect(onClone).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("in a running app, a link newer than a click still resolving wins, though its take answers last", async () => {
    await mount();
    const folderChecked = hold(`validate_repo ${BETA}`);
    await clicked(later());
    const taken = hold("take_launch_request");
    await typed(later(), LINK);
    await folderChecked();
    expect(seen).toEqual([]);
    await taken();
    await lands(GAMMA);
    expect(repos()).toEqual([GAMMA]);
    expect(info).not.toHaveBeenCalled();
  });

  it("a link newer than a click whose event came later wins", async () => {
    await mount();
    const [older, newer] = [later(), later()];
    const taken = hold("take_launch_request");
    await typed(newer, LINK);
    await clicked(older);
    await taken();
    await lands(GAMMA);
    await flush();
    expect(repos()).toEqual([GAMMA]);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ["15 seconds old opens", 15_000, [GAMMA]],
    ["a moment older doesn't", 15_001, []],
  ])(
    "a click that opens nothing gives the link it beat its turn: one %s",
    async (_n, age, opened) => {
      await mount();
      const listed = holdUnknown();
      const read = hold(ORIGIN);
      const askedAt = later();
      await typed(askedAt, LINK);
      await clicked(later(), unknown());
      vi.setSystemTime(askedAt + age);
      await listed();
      await waitFor(() => expect(info).toHaveBeenCalledTimes(1));
      await read();
      await flush();
      expect(repos()).toEqual(opened);
      expect(onClone).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledTimes(1);
    },
  );

  it("a click that opens nothing doesn't land a link again", async () => {
    unlistGamma();
    await mount();
    await typed(later(), LINK);
    expect(onClone).toHaveBeenCalledTimes(1);
    await refused();
    await flush();
    expect(onClone).toHaveBeenCalledTimes(1);
  });

  describe("opens no dialog while a newer click is still being taken", () => {
    /** The link, up to the read that decides about its dialog, and the click's take. */
    async function deciding(read: string, branch: string | null = null) {
      await mount();
      const decided = hold(read);
      await typed(later(), { ...LINK, branch });
      const taken = hold("os_notification_take_clicks");
      return { decided, taken };
    }
    const asked = () => useLinkQuestion.getState().question;
    // Ahead of the store's own reset, whose change would end it with a notice.
    afterEach(() =>
      act(() =>
        useLinkQuestion.setState(useLinkQuestion.getInitialState(), true),
      ),
    );
    beforeEach(() => {
      h.answers.set(`git_status ${GAMMA}`, () => ({
        branch: { name: "main", detached: false, oid: "abcdef0123" },
        entries: [],
      }));
    });

    it("the Clone dialog: the click lands", async () => {
      h.answers.set(ORIGIN, () => null);
      const { decided, taken } = await deciding(ORIGIN);
      await clicked(later());
      await decided();
      expect(onClone).not.toHaveBeenCalled();
      await taken();
      await lands(BETA);
      expect(onClone).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    });

    it("the Clone dialog: it comes once the take brought nothing", async () => {
      h.answers.set(ORIGIN, () => null);
      const { decided, taken } = await deciding(ORIGIN);
      emit("os-notification-click");
      await decided();
      expect(onClone).not.toHaveBeenCalled();
      await taken();
      expect(onClone).toHaveBeenCalledTimes(1);
    });

    it("the branch question: the click lands", async () => {
      const { decided, taken } = await deciding(
        `git_status ${GAMMA}`,
        "feat/a",
      );
      await lands(GAMMA);
      await clicked(later());
      const asks = vi.fn();
      const stop = useLinkQuestion.subscribe(asks);
      await decided();
      await taken();
      await lands(BETA);
      stop();
      expect(asks).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    });

    it.each([
      ["the Clone dialog", ORIGIN, null],
      ["the branch question", `git_status ${GAMMA}`, "feat/a"],
    ])(
      "%s: a click that came during the wait lands",
      async (_n, read, branch) => {
        if (branch === null) h.answers.set(ORIGIN, () => null);
        await mount();
        const decided = hold(read);
        await typed(later(), { ...LINK, branch });
        const taken = hold("take_launch_request");
        emit("launch-request");
        await decided();
        await clicked(later());
        const asks = vi.fn();
        const stop = useLinkQuestion.subscribe(asks);
        await taken();
        await lands(BETA);
        stop();
        expect(asks).not.toHaveBeenCalled();
        expect(onClone).not.toHaveBeenCalled();
        expect(info).not.toHaveBeenCalled();
      },
    );

    it("the branch question: it comes once the take brought nothing", async () => {
      const { decided, taken } = await deciding(
        `git_status ${GAMMA}`,
        "feat/a",
      );
      emit("os-notification-click");
      await decided();
      expect(asked()).toBeNull();
      await taken();
      expect(asked()).toMatchObject({ repoPath: GAMMA, branch: "feat/a" });
    });
  });

  it.each([
    ["a newer link lands, and it alone asks about", LINK, GAMMA],
    ["an empty take lets it go on, and it asks about", null, BETA],
  ])(
    "a terminal's open waits for a take in flight: %s unsaved Settings",
    async (_n, newer, repo) => {
      await mount();
      const resumes: (() => void)[] = [];
      let prompt: HTMLElement | undefined;
      act(() => {
        st().openSettings();
        st().setSettingsLeaveGuard((resume) => {
          resumes.push(resume);
          prompt = openDialog(LEAVE_PROMPT_ATTR);
        });
      });
      const warmed = hold(`warm ${BETA}`);
      await typed(later(), { kind: "open", path: BETA, origin: "terminal" });
      const taken = hold("take_launch_request");
      if (newer === null) emit("launch-request");
      else await typed(later(), newer);
      await warmed();
      expect(resumes).toEqual([]);
      await taken();
      await waitFor(() => expect(resumes).toHaveLength(1));
      act(() => {
        prompt?.remove();
        st().setSettingsLeaveGuard(null);
        resumes[0]();
      });
      await lands(repo);
      expect(resumes).toHaveLength(1);
      expect(repos()).not.toContain(repo === BETA ? GAMMA : BETA);
      expect(info).not.toHaveBeenCalled();
    },
  );

  it("a refused link shows its line and beats no click", async () => {
    await mount();
    const folderChecked = hold(`validate_repo ${BETA}`);
    await clicked(later());
    await typed(later(), { kind: "linkRefused", reason: "unsupported" });
    expect(info).toHaveBeenCalledTimes(1);
    await folderChecked();
    await lands(BETA);
  });
});
