// A click on the system notification of an agent session, from the session's own news to
// the session on screen.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { useAgentWatch } from "@/features/agent/store/app-watch";
import { useSideChats } from "@/features/agent/store/side";
import { useNotificationClicks } from "@/features/notifications/useNotificationClicks";
import { validateRepo } from "@/lib/git/api";
import type { RepoInfo } from "@/lib/git/types";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import {
  clearAllNotifications,
  type NotificationClick,
  useNotifications,
} from "@/lib/stores/notifications";
import {
  type OpenPlace,
  registerRepoShellWarmup,
  useUiStore,
} from "@/lib/stores/ui";
import { emit, fake, settle } from "./fixtures/agent/store-harness";
import {
  asking,
  NO_WORKSPACE,
  NOW,
  OTHER_REPO,
  REPO,
  working,
} from "./fixtures/agent/summaries";

interface Sent {
  title: string;
  extra?: { click?: NotificationClick };
}
const os = vi.hoisted(() => ({
  sent: [] as Sent[],
  listeners: new Set<(event: unknown) => void>(),
  /** Whether Windows' own sender shows it, whose click waits in the backend. */
  isWindows: false,
  waiting: [] as unknown[],
  tell: undefined as (() => void) | undefined,
}));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return os.isWindows;
  },
}));
vi.mock("@/lib/notifications/os-clicks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/os-clicks")>()),
  showOsNotification: async (
    title: string,
    _body?: string,
    click?: NotificationClick,
  ) => {
    os.sent.push({ title, extra: { click } });
    return true;
  },
  takeOsClicks: async () =>
    os.waiting.splice(0).map((click) => ({ at: Date.now(), click })),
  onOsClickWaiting: async (cb: () => void) => {
    os.tell = cb;
    return () => undefined;
  },
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
}));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: async () => true,
  requestPermission: async () => "granted",
  sendNotification: (one: Sent) => {
    os.sent.push(one);
  },
  onAction: async (cb: (event: unknown) => void) => {
    os.listeners.add(cb);
    return { unregister: async () => void os.listeners.delete(cb) };
  },
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: () => undefined }) },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  pathIsDir: vi.fn(async () => false),
  validateRepo: vi.fn(),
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
// The real module registers the app's repo-shell warm-up on import.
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

let client: QueryClient;
let view: { unmount: () => void };
/** A request of its own each time: the same one is told once. */
let since = NOW;

/** The app as it starts, with two sessions at work. */
async function start({ isWindows = false } = {}) {
  os.isWindows = isWindows;
  view = render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
  await wait();
  await act(async () => {
    emit({
      kind: "all",
      summaries: [working("a"), working("b", { repoPath: OTHER_REPO })],
    });
    emit({
      kind: "import",
      running: false,
      stopped: false,
      failed: 0,
      unreadable: [],
    });
    await settle();
  });
}

const wait = () =>
  act(async () => {
    await settle();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });
/** The OS reporting a click on the newest notification, its payload as over IPC. */
const tap = async () => {
  const event = { actionId: "tap", notification: os.sent.at(-1) };
  const wire = JSON.parse(JSON.stringify(event));
  act(() => {
    if (os.isWindows) {
      os.waiting.push(wire.notification.extra.click);
      os.tell?.();
    } else for (const cb of [...os.listeners]) cb(wire);
  });
  await wait();
};
const unread = () =>
  renderHook(() => useNotifications()).result.current.filter((n) => !n.read)
    .length;
const shown = () => {
  const { repoPath, repoTab } = useUiStore.getState();
  return { repoPath, repoTab, session: useAgentStore.getState().activeId };
};
const asks = async (id: string, repoPath: string) => {
  await act(async () => {
    emit({
      kind: "upserted",
      summary: asking(id, { repoPath, since: ++since }),
    });
    await settle();
  });
  await wait();
  expect(os.sent.at(-1)?.title).toBe("Agent needs you");
};

function App() {
  useAgentWatch();
  useNotificationClicks({ ready: true });
  return null;
}

beforeEach(() => {
  os.sent = [];
  os.waiting = [];
  os.listeners.clear();
  clearAllNotifications();
  const settings = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(loadSettings).mockImplementation(async () => settings);
  vi.mocked(validateRepo).mockImplementation(
    async (path: string) =>
      ({ root: path, name: path.split("/").pop() }) as RepoInfo,
  );
  useUiStore.setState({
    ...useUiStore.getInitialState(),
    repoPath: REPO,
    repoName: "shop",
    repoTab: "history",
    view: "repo",
  });
  fake.answers = { watch: undefined, reopenSessions: undefined };
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, settings);
});

afterEach(() => {
  act(() => useAgentStore.getState().setActive(null));
  view.unmount();
  client.clear();
});

it.each([
  ["in the repository on screen", "a", REPO, false],
  ["in another repository", "b", OTHER_REPO, false],
  ["in the repository on screen, from Action Center", "a", REPO, true],
  // Its folder is in no list, but the app's own record of the session names it.
  ["in another repository, from Action Center", "b", OTHER_REPO, true],
])(
  "opens the session %s and marks its row read",
  async (_, id, repoPath, isWindows) => {
    await start({ isWindows });
    await asks(id, repoPath);
    expect(unread()).toBe(1);
    await tap();
    await waitFor(() =>
      expect(shown()).toEqual({ repoPath, repoTab: "agent", session: id }),
    );
    expect(unread()).toBe(0);
  },
);

it("holds another repository's landing on the click's own place", async () => {
  const warm = vi.fn((_root: string, _place?: OpenPlace) => ({
    settled: Promise.resolve(),
    stillCurrent: () => true,
  }));
  const unregister = registerRepoShellWarmup(warm);
  await start();
  await asks("b", OTHER_REPO);
  await tap();
  unregister();
  expect(warm).toHaveBeenCalledTimes(1);
  const [root, place] = warm.mock.calls[0];
  expect(root).toBe(OTHER_REPO);
  expect(place?.claim()?.()).toBe(true);
});

it("opens an agent that another one asked beside that one's session", async () => {
  await start();
  const child = (one: SessionSummary): SessionSummary => ({
    ...one,
    repoPath: OTHER_REPO,
    workspace: NO_WORKSPACE,
    links: [{ type: "sideOf", sessionId: "b", byAgent: true }],
  });
  for (const make of [working, asking]) {
    await act(async () => {
      emit({ kind: "upserted", summary: child(make("c")) });
      await settle();
    });
    await wait();
  }
  expect(os.sent.at(-1)?.title).toBe("Another agent needs you");
  await tap();
  await waitFor(() =>
    expect(shown()).toEqual({
      repoPath: OTHER_REPO,
      repoTab: "agent",
      session: "b",
    }),
  );
  const { pickedAsked, wanted, landing } = useSideChats.getState();
  expect([pickedAsked.b, wanted, landing]).toEqual([
    "c",
    { parentId: "b", tab: "subagents" },
    "c",
  ]);
});

it("opens nothing over an open dialog, and keeps the row", async () => {
  const said = vi.spyOn(toast, "info");
  await start();
  await asks("a", REPO);
  const dialog = document.createElement("div");
  dialog.setAttribute("data-slot", "dialog-content");
  dialog.setAttribute("data-open", "");
  document.body.append(dialog);
  await tap();
  dialog.remove();
  expect(said).toHaveBeenCalledWith(
    expect.stringContaining("A dialog is open"),
  );
  expect(shown()).toMatchObject({ repoTab: "history", session: null });
  expect(unread()).toBe(1);
  said.mockRestore();
});

it("opens nothing once AI is hidden", async () => {
  await start();
  await asks("a", REPO);
  act(() => {
    client.setQueryData<AppSettings>(settingsKeys.settings, (now) =>
      now ? { ...now, hideAi: true } : now,
    );
  });
  await tap();
  expect(shown()).toMatchObject({ repoTab: "history", session: null });
});
