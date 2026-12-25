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
import { useLaunchRequests } from "@/features/launch/useLaunchRequests";
import { useNotificationClicks } from "@/features/notifications/useNotificationClicks";
import {
  claimRepoOpen,
  reserveRepoOpenOrder,
} from "@/features/repository/useOpenRepoByPath";
import { openAutomationResult } from "@/lib/automations/results";
import type { LaunchRequest } from "@/lib/git/api";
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

const h = vi.hoisted(() => ({
  handlers: new Map<string, Set<() => void>>(),
  /** What a command (with its folder) or a warm-up waits for before it answers. */
  gates: new Map<string, Promise<void>>(),
  /** The commands that fail once their gate opens. */
  failing: new Set<string>(),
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
let clock = Date.now() - 10_000_000;
/** A moment later than every one before it. */
const later = () => {
  clock += 1_000;
  return clock;
};

let clicks: unknown[];
let slot: unknown;
let settings: AppSettings;
let client: QueryClient;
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
  await h.gates.get(at === "" ? cmd : `${cmd} ${at}`);
  if (h.failing.has(cmd)) throw new Error(`failed: ${cmd}`);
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
const OPEN: LaunchRequest = { kind: "open", path: GAMMA };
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
/** The repositories the store showed since the case began, in order. */
const repos = () => [...new Set(seen.map((s) => s.split(" ")[0]))];
const lands = (repo: string) => waitFor(() => expect(st().repoPath).toBe(repo));

function Both({ ready }: { ready: boolean }) {
  rows = useNotifications();
  // In App's order.
  useNotificationClicks({ ready });
  useLaunchRequests({ ready, onClone: () => undefined });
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
  h.handlers.clear();
  h.gates.clear();
  h.failing.clear();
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

  it("a newer click for an unknown folder ends the command too, with its own sentence alone", async () => {
    await mount();
    const validated = hold(`validate_repo ${GAMMA}`);
    await typed(later());
    await clicked(later(), about("C:/elsewhere"));
    await validated();
    expect(seen).toEqual([]);
    expect(info.mock.calls).toEqual([
      [
        "GitDesktop couldn't find the folder for elsewhere in your repository list or open tabs, so nothing was opened.",
      ],
    ]);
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

  it("AI features hidden while a click waits are named, not a dialog opened since", async () => {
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
