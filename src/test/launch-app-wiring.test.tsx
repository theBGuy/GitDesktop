// A launch request through the real App: what it waits for, what closes the
// Clone dialog it opens, and the palette's deep link to the command's row.
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Fragment, StrictMode, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import App from "@/App";
import type { ExploreCloneTarget } from "@/features/explore/ExploreCloneDialog";
import { useLinkQuestion } from "@/features/launch/link-question";
import {
  reserveRepoOpen,
  useOpenRecordedRepo,
} from "@/features/repository/useOpenRepoByPath";
import { FOLDER_MENU_STATUS_KEY } from "@/features/settings/FolderMenuRow";
import { GITHUB_LINKS_STATUS_KEY } from "@/features/settings/GitHubLinksRow";
import type { ClonePrefill } from "@/features/welcome/CloneRepoDialog";
import type { LaunchRequest } from "@/lib/git/api";
import type { RepoInfo } from "@/lib/git/types";
import type { Platform } from "@/lib/hotkeys/binding";
import { dispatchAction } from "@/lib/hotkeys/handler-registry";
import { useAvailableActions } from "@/lib/hotkeys/hotkeys";
import { ACTIONS, resolveDefaultBinding } from "@/lib/hotkeys/registry";
import {
  type AppSettings,
  addRecentRepo,
  DEFAULT_SETTINGS,
  loadSettings,
} from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { getTransport, installTransport } from "@/lib/transport";

type Boot = { git: "pending" | "missing" | "found"; tabs: boolean };

// The git check and the tab load, as one small store the App's hooks read.
const h = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { boot: { git: "found", tabs: true } as Boot };
  return {
    state,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    setBoot: (patch: Partial<Boot>) => {
      state.boot = { ...state.boot, ...patch };
      for (const fn of listeners) fn();
    },
    take: vi.fn<() => Promise<LaunchRequest | null>>(),
    emit: undefined as (() => void) | undefined,
    /** Tells App the window gained or lost focus. */
    windowFocus: undefined as ((focused: boolean) => void) | undefined,
    cloneRepo: vi.fn<() => Promise<string>>(),
    forgeClone: vi.fn<() => Promise<string>>(),
    /** Answers the new repository's folder; the mock below makes the answer of it. */
    createRepo: vi.fn<() => Promise<string>>(),
    /** What a path's validation waits for, when a test holds it. */
    validating: new Map<string, Promise<void>>(),
    realCloneDialog: false,
    platform: "linux" as Platform,
  };
});
const useBoot = () => useSyncExternalStore(h.subscribe, () => h.state.boot);

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  }),
}));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get platform() {
    return h.platform;
  },
}));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: async (name: string, cb: () => void) => {
    if (name === "launch-request") h.emit = cb;
    return () => undefined;
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  takeLaunchRequest: async () => {
    const request = await h.take();
    return request && { askedAt: Date.now(), request };
  },
  cloneRepo: () => h.cloneRepo(),
  forgeClone: () => h.forgeClone(),
  createRepo: async () => ({ root: await h.createRepo(), setupError: null }),
  gitCommitIdentity: async () => ({ kind: "known" }),
  validateRepo: async (path: string): Promise<RepoInfo> => {
    await h.validating.get(path);
    return { root: path, name: path.split("/").at(-1) ?? "" };
  },
}));
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: async () => undefined,
  }),
);
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  addRecentRepo: vi.fn(async () => {
    throw new Error("recents are not under test");
  }),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onFocusChanged: async (cb: (event: { payload: boolean }) => void) => {
      h.windowFocus = (payload) => cb({ payload });
      return () => undefined;
    },
  }),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useGitInstalled: () => {
    const { git } = useBoot();
    return {
      isPending: git === "pending",
      isError: git === "missing",
      isSuccess: git === "found",
      refetch: () => h.setBoot({ git: "found" }),
    };
  },
  useForgeRepos: () => ({
    data: { repos: [], ownedNamespaces: [] },
    isSuccess: true,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useGlobalDefaultBranch: () => ({ data: "main" }),
  usePrefetchMyWorkSources: () => undefined,
  refreshRepoOnFocus: () => undefined,
}));
vi.mock("@/lib/repo-tabs/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/hooks")>()),
  useRepoTabsLoaded: () => useBoot().tabs,
}));
vi.mock("@/lib/repo-tabs/subscribe", () => ({}));
vi.mock("@/lib/last-checkout/subscribe", () => ({}));
vi.mock("@/lib/analytics", () => ({
  initAnalytics: vi.fn(async () => undefined),
  syncAnalytics: vi.fn(async () => undefined),
  track: vi.fn(),
}));
vi.mock("@/lib/parked-writes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/parked-writes")>()),
  useQuitGuard: () => undefined,
}));
vi.mock("@/lib/automations/useBackgroundPrSync", () => ({
  useBackgroundPrSync: () => undefined,
}));
vi.mock("@/features/app-menu/useMacAppMenu", () => ({
  useMacAppMenu: () => undefined,
}));
vi.mock("@/features/welcome/useRepoDrop", () => ({
  useRepoDrop: () => undefined,
}));
// Every surface App renders is a stand-in, but the confirm host; the welcome
// screen marks that startup has finished, and picks a repository.
const { stub } = vi.hoisted(() => ({ stub: () => null }));
vi.mock("@/components/app-announcer", () => ({ AppAnnouncer: stub }));
vi.mock("@/features/accounts/ReconnectDialog", () => ({
  ReconnectDialog: stub,
}));
vi.mock("@/features/activity/ActivityDock", () => ({ ActivityStrip: stub }));
vi.mock("@/features/automations/AutomationHistoryDialog", () => ({
  AutomationHistoryDialogHost: stub,
}));
vi.mock("@/features/automations/AutomationResultDialog", () => ({
  AutomationResultDialog: stub,
}));
// Explore's own wiring of its clone dialog: a press per repository.
vi.mock("@/features/explore/ExploreScreen", async () => {
  const { ExploreCloneDialog } = await import(
    "@/features/explore/ExploreCloneDialog"
  );
  return {
    ExploreScreen: () => {
      const [target, setTarget] = useState<ExploreCloneTarget | null>(null);
      return (
        <>
          {["first", "other"].map((name) => (
            <button
              key={name}
              type="button"
              onClick={() =>
                setTarget({ provider: "github", cloneUrl: name, name })
              }
            >
              get {name}
            </button>
          ))}
          <ExploreCloneDialog
            target={target}
            onOpenChange={(open) => {
              if (!open) setTarget(null);
            }}
          />
        </>
      );
    },
  };
});
vi.mock("@/features/help/HelpScreen", () => ({ HelpScreen: stub }));
vi.mock("@/features/mywork/MyWorkScreen", () => ({ MyWorkScreen: stub }));
vi.mock("@/features/notifications/RepoNotificationsDialog", () => ({
  RepoNotificationsDialogHost: stub,
}));
vi.mock("@/features/repo-tabs/HiddenTabWatchers", () => ({
  HiddenTabWatchers: stub,
}));
vi.mock("@/features/repo-tabs/RepoTabActions", () => ({
  RepoTabActions: stub,
}));
vi.mock("@/features/repo-tabs/RepoTabStrip", () => ({ RepoTabStrip: stub }));
vi.mock("@/features/repository/OpenRepoLensKeeper", () => ({
  OpenRepoLensKeeper: stub,
}));
vi.mock("@/features/repository/RepositoryView", () => ({
  RepositoryView: stub,
}));
vi.mock("@/features/settings/SettingsScreen", () => ({
  SettingsScreen: stub,
}));
vi.mock("@/features/shortcuts/CommandPalette", () => ({
  CommandPalette: stub,
}));
vi.mock("@/features/shortcuts/ShortcutsDialog", () => ({
  ShortcutsDialog: stub,
}));
vi.mock("@/features/updates/UpdateChecker", () => ({ UpdateChecker: stub }));
vi.mock("@/features/updates/WhatsNew", () => ({ WhatsNew: stub }));
type CloneProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prefill: ClonePrefill | null;
};
vi.mock("@/features/welcome/CloneRepoDialog", async (importOriginal) => {
  const { CloneRepoDialog } =
    await importOriginal<typeof import("@/features/welcome/CloneRepoDialog")>();
  return {
    CloneRepoDialog: (props: CloneProps) =>
      h.realCloneDialog ? (
        <CloneRepoDialog {...props} />
      ) : (
        <>
          <output data-testid="clone">
            {JSON.stringify({ open: props.open, prefill: props.prefill })}
          </output>
          <button type="button" onClick={() => props.onOpenChange(false)}>
            close clone
          </button>
        </>
      ),
  };
});
vi.mock("@/features/welcome/GitMissingScreen", () => ({
  GitMissingScreen: ({ onRetry }: { onRetry: () => void }) => (
    <button type="button" onClick={onRetry}>
      retry git
    </button>
  ),
}));
vi.mock("@/features/welcome/WelcomeScreen", async () => {
  const { useOpenRepoByPath } = await import(
    "@/features/repository/useOpenRepoByPath"
  );
  return {
    WelcomeScreen: () => {
      const openByPath = useOpenRepoByPath();
      return (
        <div data-testid="welcome">
          <button
            type="button"
            onClick={() => void openByPath("/code/picked", "picker")}
          >
            pick a repository
          </button>
        </div>
      );
    },
  };
});

const PREFILL = {
  source: "https://github.com/owner/name.git",
  parentDir: "/home/me/my code",
} satisfies ClonePrefill;
const CLONE: LaunchRequest = { kind: "clone", ...PREFILL };
const CLOSED = { open: false, prefill: null };

let client: QueryClient;

const settings = (patch: Partial<AppSettings> = {}): AppSettings => ({
  ...structuredClone(DEFAULT_SETTINGS),
  seenAnalyticsNotice: true,
  ...patch,
});

function mountApp(Mode: typeof StrictMode = Fragment) {
  return render(
    <Mode>
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    </Mode>,
  );
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

/** Mounts a started-up App with nothing pending. */
async function mountStarted(Mode?: typeof StrictMode) {
  mountApp(Mode);
  await screen.findByTestId("welcome");
  await waitFor(() =>
    expect(client.getQueryState(settingsKeys.settings)?.status).toBe("success"),
  );
  await flush();
}

/** A second launch hands its request over. */
async function handOff(request: LaunchRequest) {
  h.take.mockResolvedValueOnce(request);
  h.emit?.();
  await flush();
}

/** The Clone dialog's props, or null while App renders no screen. */
const cloneState = () => {
  const node = screen.queryByTestId("clone");
  return node === null ? null : JSON.parse(node.textContent ?? "");
};

beforeEach(() => {
  h.state.boot = { git: "found", tabs: true };
  h.take.mockReset().mockResolvedValue(null);
  h.emit = undefined;
  h.windowFocus = undefined;
  h.cloneRepo.mockReset();
  h.forgeClone.mockReset();
  h.createRepo.mockReset();
  h.validating.clear();
  vi.mocked(addRecentRepo).mockClear();
  h.realCloneDialog = false;
  h.platform = "linux";
  vi.mocked(loadSettings).mockReset();
  vi.mocked(loadSettings).mockImplementation(async () => settings());
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.info).mockClear();
  vi.mocked(toast.error).mockClear();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useConfirm.setState(useConfirm.getInitialState(), true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

describe("a request that arrives while the app starts", () => {
  // An open request, because a landing is then visible in the store even while
  // App draws only its spinner.
  it.each<[string, Partial<Boot>, Partial<Boot>]>([
    ["the git check", { git: "pending" }, { git: "found" }],
    ["the tab load", { tabs: false }, { tabs: true }],
  ])("waits for %s", async (_name, before, after) => {
    h.setBoot(before);
    h.take.mockResolvedValueOnce({
      kind: "open",
      path: "/code/repo",
      origin: "terminal",
    });
    mountApp();
    await waitFor(() =>
      expect(client.getQueryState(settingsKeys.settings)?.status).toBe(
        "success",
      ),
    );
    await flush();
    expect(useUiStore.getState().repoPath, "still closed").toBeNull();
    act(() => h.setBoot(after));
    await flush();
    expect(useUiStore.getState()).toMatchObject({
      view: "repo",
      repoPath: "/code/repo",
    });
  });

  describe.each<[string, LaunchRequest]>([
    ["clone", CLONE],
    ["open", { kind: "open", path: "/code/asked", origin: "terminal" }],
  ])("the %s request, with the settings read slow", (kind, request) => {
    /** Mounts with the request waiting; the returned call answers the read. */
    async function mountWaiting() {
      let answer: (value: AppSettings) => void = () => undefined;
      vi.mocked(loadSettings).mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      h.take.mockResolvedValueOnce(request);
      mountApp();
      await flush();
      expect(cloneState(), "still closed").toEqual(CLOSED);
      expect(useUiStore.getState().repoPath, "nothing open").toBeNull();
      return async () => {
        answer(settings());
        await flush();
      };
    }

    it("lands once the read answers", async () => {
      const answer = await mountWaiting();
      await answer();
      expect(cloneState()).toEqual(
        kind === "clone" ? { open: true, prefill: PREFILL } : CLOSED,
      );
      expect(useUiStore.getState().repoPath).toBe(
        kind === "clone" ? null : "/code/asked",
      );
    });

    it("leaves a repository picked meanwhile on screen", async () => {
      const answer = await mountWaiting();
      await userEvent.click(
        screen.getByRole("button", { name: "pick a repository" }),
      );
      await flush();
      const picked = { view: "repo", repoPath: "/code/picked" };
      expect(useUiStore.getState()).toMatchObject(picked);
      await answer();
      expect(useUiStore.getState()).toMatchObject(picked);
      expect(cloneState()).toEqual(CLOSED);
      expect(toast.info).not.toHaveBeenCalled();
    });
  });

  it("isn't held by a settings read that failed", async () => {
    vi.mocked(loadSettings).mockRejectedValue(new Error("unreadable"));
    h.take.mockResolvedValueOnce(CLONE);
    mountApp();
    await flush();
    expect(client.getQueryState(settingsKeys.settings)?.status).toBe("error");
    expect(cloneState()).toEqual({ open: true, prefill: PREFILL });
  });

  it("hands a link for a repository that isn't here to the Clone dialog, settings read or not", async () => {
    vi.mocked(loadSettings).mockRejectedValue(new Error("unreadable"));
    const link = {
      kind: "link" as const,
      host: "github.com",
      owner: "acme",
      name: "widgets",
      url: "https://github.com/acme/widgets",
      pr: 12,
      branch: null,
      filepath: null,
    };
    h.take.mockResolvedValueOnce(link);
    mountApp();
    await flush();
    expect(cloneState()).toEqual({
      open: true,
      prefill: { source: link.url, parentDir: null, link },
    });
  });

  it("draws the question a link's branch asks", async () => {
    await mountStarted();
    act(() => {
      useLinkQuestion.getState().ask({
        repoPath: "/code/repo",
        repository: "acme/widgets",
        identity: {
          provider: "github",
          host: "github.com",
          authority: "github.com",
          repoFullName: "acme/widgets",
        },
        branch: "feat/a",
        side: "origin",
        filepath: null,
        current: { label: "main", detached: false },
      });
    });
    expect(
      await screen.findByRole("dialog", { name: "Switch to feat/a?" }),
    ).toBeInTheDocument();
    act(() => useLinkQuestion.setState({ question: null }));
  });

  it("lands once a retry finds git", async () => {
    h.setBoot({ git: "missing" });
    h.take.mockResolvedValueOnce(CLONE);
    mountApp();
    await flush();
    expect(cloneState()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "retry git" }));
    await flush();
    expect(cloneState()).toEqual({ open: true, prefill: PREFILL });
  });
});

describe("the Clone dialog a request opened", () => {
  it("stays through a view change asked for before it opened", async () => {
    await mountStarted();
    await handOff(CLONE);
    act(() => useUiStore.setState({ view: "explore" }));
    expect(cloneState(), "still open after the view change").toEqual({
      open: true,
      prefill: PREFILL,
    });
  });

  it("closes on a navigation asked for since", async () => {
    await mountStarted();
    await handOff(CLONE);
    act(() => useUiStore.getState().openSettings());
    expect(useUiStore.getState().view).toBe("settings");
    expect(cloneState()).toEqual(CLOSED);
  });

  it("hands its prefill to no later opening", async () => {
    await mountStarted();
    await handOff(CLONE);
    await userEvent.click(screen.getByRole("button", { name: "close clone" }));
    expect(cloneState()).toEqual(CLOSED);
    act(() => {
      dispatchAction("clone-repository");
    });
    expect(cloneState()).toEqual({ open: true, prefill: null });
    // One made by hand closes on any view change.
    act(() => useUiStore.setState({ view: "explore" }));
    expect(cloneState()).toEqual(CLOSED);
  });

  // Its landing leaves the welcome screen, and the App closes the dialog on that
  // change as well.
  it.each([
    ["pull request", { pr: 12, branch: null }],
    ["branch", { pr: null, branch: "feat/a" }],
  ])("goes on to a link's %s after the clone", async (_name, names) => {
    const before = getTransport();
    // The one clock a press is timed by; everything else runs in real time.
    vi.useFakeTimers({ toFake: ["performance"] });
    // The press is timed from the window's focus, which jsdom starts without.
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    onTestFinished(() => {
      focus.mockRestore();
      vi.useRealTimers();
      installTransport(before);
    });
    installTransport({
      ...before,
      invoke: <T,>(cmd: string, args?: Record<string, unknown>) =>
        cmd === "git_status"
          ? Promise.resolve({
              branch: { name: "main", detached: false },
              entries: [],
            } as T)
          : before.invoke<T>(cmd, args),
    });
    h.realCloneDialog = true;
    const running = held<string>();
    h.cloneRepo.mockReturnValueOnce(running.promise);
    await mountStarted();
    await handOff({
      kind: "link",
      host: "github.com",
      owner: "acme",
      name: "widgets",
      url: "https://github.com/acme/widgets",
      filepath: null,
      ...names,
    });
    fill(localPath(), "/code");
    // A press right after the opening counts as meant for the browser.
    vi.advanceTimersByTime(700);
    await userEvent.click(screen.getByRole("button", { name: "Clone" }));
    await flush();
    await running.settle("/code/widgets");
    expect(useUiStore.getState()).toMatchObject({
      view: "repo",
      repoPath: "/code/widgets",
      selectedPr: names.pr === null ? null : { kind: "remote", id: "12" },
    });
    if (names.branch !== null)
      expect(
        await screen.findByRole("dialog", { name: "Switch to feat/a?" }),
      ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Clone a repository" }),
      ).toBeNull(),
    );
    expect(toast.info).not.toHaveBeenCalled();
    act(() => useLinkQuestion.setState({ question: null }));
  });
});

const X = "/code/x";
const FIRST = "/code/first";

/** A promise settled by hand; `settle` also lets what waits on it run. */
function held<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return {
    promise,
    settle: async (value: T) => {
      resolve(value);
      await flush();
    },
  };
}
/** Hands `request` over; its take answers only at the returned call. */
async function handOffHeld(request: LaunchRequest) {
  const gate = held<void>();
  h.take.mockImplementationOnce(async () => {
    await gate.promise;
    return request;
  });
  h.emit?.();
  await flush();
  return () => gate.settle();
}
const OPEN_X: LaunchRequest = { kind: "open", path: X, origin: "terminal" };
/** Hands over `open X`, whose validation waits for the returned call. */
async function requestX() {
  const gate = held<void>();
  h.validating.set(X, gate.promise);
  await handOff(OPEN_X);
  return () => gate.settle();
}
const toasts = () => vi.mocked(toast.success).mock.calls.map(([text]) => text);
/** The terminal's open met a dialog at its switch. */
function expectRefused() {
  expect(useUiStore.getState().repoPath).toBeNull();
  expect(vi.mocked(toast.info).mock.calls).toEqual([
    ["Close the open dialog, then run the command again."],
  ]);
}
/** Presses the first toast's action. */
async function pressToast() {
  const action = vi.mocked(toast.success).mock.calls[0]?.[1]?.action;
  expect(action).toMatchObject({ label: "Open" });
  (action as unknown as { onClick: () => void }).onClick();
  await flush();
}
const recorded = () =>
  vi.mocked(addRecentRepo).mock.calls.map(([repo]) => repo.path);
async function pressEscape() {
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}
const localPath = () => screen.getByRole("textbox", { name: "Local path" });
const nameField = () => screen.getByRole("textbox", { name: "Name" });
/** Opens the New repository dialog by hand. */
async function openCreate() {
  act(() => {
    dispatchAction("new-repository");
  });
  await screen.findByRole("dialog");
  await flush();
}
/** Holds the next recents write, which an open waits for before it switches;
 *  the returned call fails it. */
function holdRecents() {
  const write = held<void>();
  vi.mocked(addRecentRepo).mockImplementationOnce(async () => {
    await write.promise;
    throw new Error("recents are not under test");
  });
  return () => write.settle();
}
/** The run finished without switching: one toast, one recorded row. */
function expectOffered(text: string) {
  expect(useUiStore.getState().repoPath).toBeNull();
  expect(toasts()).toEqual([text]);
  expect(recorded()).toEqual([FIRST]);
}
/** `button` is held for a run and says why; then submits its form past it. */
async function expectHeld(button: HTMLElement, reason: string) {
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button).toHaveAccessibleDescription(reason);
  const form = button.closest("form");
  if (form === null) throw new Error("no form");
  fireEvent.submit(form);
  await flush();
}
const fill = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });

it("a Clone dialog a terminal opened stays up over a repository picked after the command", async () => {
  h.realCloneDialog = true;
  await mountStarted();
  await handOff(OPEN_X);
  expect(useUiStore.getState()).toMatchObject({ view: "repo", repoPath: X });
  const answer = await handOffHeld(CLONE);
  const pick = reserveRepoOpen();
  await answer();
  const source = () =>
    screen.getByRole("textbox", { name: "Repository URL or owner/name" });
  expect(source()).toHaveValue(PREFILL.source);
  fill(localPath(), "/typed");

  // The tail of the routes that reserve a place at the pick.
  const { result } = renderHook(() => useOpenRecordedRepo(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const stillCurrent = pick();
  if (stillCurrent === null) throw new Error("the pick was refused");
  await act(() =>
    result.current({ root: "/code/picked", name: "picked" }, stillCurrent),
  );
  await flush();
  expect(useUiStore.getState()).toMatchObject({
    view: "repo",
    repoPath: "/code/picked",
  });
  expect(source()).toHaveValue(PREFILL.source);
  expect(localPath()).toHaveValue("/typed");
  for (const shown of [toast.success, toast.info, toast.error])
    expect(shown).not.toHaveBeenCalled();
});

describe("a terminal's open still validating", () => {
  it("is refused by a dialog opened by hand meanwhile", async () => {
    await mountStarted();
    const land = await requestX();
    await openCreate();
    fill(nameField(), "typed");
    await land();
    expectRefused();
    expect(nameField()).toHaveValue("typed");
  });

  it("is retired silently by a navigation, a dialog open or not", async () => {
    await mountStarted();
    const land = await requestX();
    act(() => useUiStore.getState().openSettings());
    await openCreate();
    await land();
    expect(useUiStore.getState().repoPath).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("yields to a pick made while its request was still being taken", async () => {
    await mountStarted();
    const answer = await handOffHeld(OPEN_X);
    const validating = held<void>();
    h.validating.set(X, validating.promise);
    const pick = reserveRepoOpen();
    await answer();
    const pickStands = pick();
    expect(pickStands?.(), "the newer pick").toBe(true);
    await validating.settle();
    expect(useUiStore.getState().repoPath).toBeNull();
    expect(recorded(), "it had been on its way").toEqual([X]);
    expect(pickStands?.()).toBe(true);
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe("a clone still running when its dialog closed", () => {
  const pressClone = () =>
    userEvent.click(screen.getByRole("button", { name: "Clone" }));

  async function cloneThenClose() {
    const running = held<string>();
    h.realCloneDialog = true;
    h.cloneRepo.mockReturnValueOnce(running.promise);
    await mountStarted();
    await handOff({
      kind: "clone",
      source: "owner/first",
      parentDir: "/code",
    });
    await pressClone();
    await flush();
    await pressEscape();
    return () => running.settle(FIRST);
  }

  it("neither switches repository nor closes a newer request's dialog", async () => {
    const finish = await cloneThenClose();
    await handOff(CLONE);
    const before = useUiStore.getState().interactionEpoch;
    await finish();
    // Every `openRepo` bumps the epoch at its request.
    expect(useUiStore.getState()).toMatchObject({
      view: "welcome",
      repoPath: null,
      interactionEpoch: before,
    });
    expect(
      screen.getByRole("textbox", { name: "Repository URL or owner/name" }),
    ).toHaveValue(PREFILL.source);
    expect(vi.mocked(toast.success).mock.calls.map(([text]) => text)).toEqual([
      "Cloned first.",
    ]);
  });

  it("opens its repository when nothing newer is on screen", async () => {
    const finish = await cloneThenClose();
    await finish();
    expect(useUiStore.getState()).toMatchObject({
      view: "repo",
      repoPath: "/code/first",
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("yields to an open requested since that still validates", async () => {
    const finish = await cloneThenClose();
    const land = await requestX();
    await finish();
    expect(useUiStore.getState().repoPath).toBeNull();
    expect(toasts()).toEqual(["Cloned first."]);
    expect(recorded()).toEqual([FIRST]);
    await land();
    expect(useUiStore.getState()).toMatchObject({ view: "repo", repoPath: X });
    await pressToast();
    expect(useUiStore.getState().repoPath).toBe(FIRST);
  });

  it("yields to an open requested since that already landed", async () => {
    const finish = await cloneThenClose();
    await handOff(OPEN_X);
    expect(useUiStore.getState().repoPath).toBe(X);
    await finish();
    expect(useUiStore.getState().repoPath).toBe(X);
    expect(toasts()).toEqual(["Cloned first."]);
    expect(recorded()).toEqual([X, FIRST]);
  });

  it("still opens its repository after a mere navigation", async () => {
    const finish = await cloneThenClose();
    act(() => useUiStore.getState().openSettings());
    expect(useUiStore.getState().view).toBe("settings");
    await finish();
    expect(useUiStore.getState()).toMatchObject({
      view: "repo",
      repoPath: FIRST,
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("opens once a newer dialog opened by hand was closed", async () => {
    const finish = await cloneThenClose();
    act(() => {
      dispatchAction("clone-repository");
    });
    await screen.findByRole("dialog");
    await flush();
    await pressEscape();
    await finish();
    expect(useUiStore.getState()).toMatchObject({
      view: "repo",
      repoPath: FIRST,
    });
    expect(toast.success).not.toHaveBeenCalled();
  });
});

const get = (name: string) =>
  userEvent.click(screen.getByRole("button", { name: `get ${name}` }));

/** Starts Explore's clone of "first" and leaves its dialog up. */
async function startExploreClone(Mode?: typeof StrictMode) {
  const running = held<string>();
  h.realCloneDialog = true;
  h.forgeClone.mockReturnValueOnce(running.promise);
  await mountStarted(Mode);
  act(() => useUiStore.getState().openExplore());
  await get("first");
  fill(localPath(), "/code");
  await userEvent.click(screen.getByRole("button", { name: "Clone" }));
  await flush();
  expect(h.forgeClone).toHaveBeenCalledTimes(1);
  return () => running.settle(FIRST);
}

describe.each([
  {
    run: "a clone",
    toastText: "Cloned first.",
    openedToasts: [],
    start: async () => {
      const running = held<string>();
      h.realCloneDialog = true;
      h.cloneRepo.mockReturnValueOnce(running.promise);
      await mountStarted();
      await handOff({ kind: "clone", source: "o/first", parentDir: "/code" });
      await userEvent.click(screen.getByRole("button", { name: "Clone" }));
      await flush();
      return () => running.settle(FIRST);
    },
  },
  {
    run: "a create",
    toastText: "Created first.",
    openedToasts: ["Created first"],
    start: async () => {
      const running = held<string>();
      h.createRepo.mockReturnValueOnce(running.promise);
      await mountStarted();
      await openCreate();
      fill(nameField(), "first");
      fill(localPath(), "/code");
      await userEvent.click(
        screen.getByRole("button", { name: "Create repository" }),
      );
      await flush();
      return () => running.settle(FIRST);
    },
  },
  {
    run: "an Explore clone",
    toastText: "Cloned first.",
    openedToasts: [],
    start: () => startExploreClone(),
  },
])(
  "$run that finished, its own open still on its way",
  ({ toastText, openedToasts, start }) => {
    /** Finishes under the run's own dialog; the returned call lets the open on. */
    async function finishHeld() {
      const finish = await start();
      const land = holdRecents();
      await finish();
      expect(recorded(), "on its way").toEqual([FIRST]);
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      expect(toast.success).not.toHaveBeenCalled();
      return land;
    }

    it("opens, and closes its own dialog", async () => {
      const land = await finishHeld();
      await land();
      expect(useUiStore.getState().repoPath).toBe(FIRST);
      expect(toasts()).toEqual(openedToasts);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    /** A prompt that outlives a repository switch, over whatever is open. */
    async function raisePrompt() {
      act(() => {
        void useConfirm.getState().ask({
          title: "Quit GitDesktop?",
          body: "A task is still running.",
          confirmLabel: "Quit",
          scope: "app",
        });
      });
      await screen.findByRole("dialog", { name: "Quit GitDesktop?" });
      await flush();
    }
    /** Offered instead of opened, its own dialog closed and the prompt still up. */
    async function expectYieldedToPrompt() {
      expectOffered(toastText);
      expect(vi.mocked(toast.success).mock.calls[0]?.[1]?.action).toMatchObject(
        { label: "Open" },
      );
      await waitFor(() =>
        expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1),
      );
      expect(
        screen.getByRole("dialog", { name: "Quit GitDesktop?" }),
      ).toBeVisible();
      expect(useConfirm.getState().request).not.toBeNull();
    }

    it("yields to a prompt already up over its own dialog", async () => {
      const finish = await start();
      await raisePrompt();
      expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(2);
      await finish();
      await expectYieldedToPrompt();
    });

    it("yields to a prompt raised over its own dialog on its way", async () => {
      const land = await finishHeld();
      await raisePrompt();
      await land();
      await expectYieldedToPrompt();
    });

    it("opens when its own dialog was closed meanwhile", async () => {
      const land = await finishHeld();
      await pressEscape();
      await land();
      expect(useUiStore.getState().repoPath).toBe(FIRST);
      expect(toasts()).toEqual(openedToasts);
    });

    it("yields to a dialog opened by hand, and leaves its text", async () => {
      const land = await finishHeld();
      await pressEscape();
      await openCreate();
      fill(nameField(), "typed");
      await land();
      expectOffered(toastText);
      expect(nameField()).toHaveValue("typed");
      await pressToast();
      expect(useUiStore.getState().repoPath).toBe(FIRST);
    });

    it("yields to a newer open", async () => {
      const land = await finishHeld();
      await pressEscape();
      const landX = await requestX();
      await land();
      expectOffered(toastText);
      await landX();
      expect(useUiStore.getState().repoPath).toBe(X);
    });

    it("yields to an open handed over before it finished and taken after", async () => {
      const finish = await start();
      await pressEscape();
      const answer = await handOffHeld(OPEN_X);
      const land = holdRecents();
      await finish();
      expect(recorded(), "on its way").toEqual([FIRST]);
      await answer();
      await land();
      expect(useUiStore.getState().repoPath).toBe(X);
      expect(toasts()).toEqual([toastText]);
      expect(recorded()).toEqual([FIRST, X]);
      await pressToast();
      expect(useUiStore.getState().repoPath).toBe(FIRST);
    });

    it("gives way to an open taken once it had landed", async () => {
      const finish = await start();
      await pressEscape();
      const answer = await handOffHeld(OPEN_X);
      await finish();
      expect(useUiStore.getState().repoPath).toBe(FIRST);
      await answer();
      expect(useUiStore.getState().repoPath).toBe(X);
      expect(toasts()).toEqual(openedToasts);
    });

    it.each([
      { when: "was on its way", opened: false },
      { when: "had landed", opened: true },
    ])(
      "leaves up the Clone dialog of a request taken once it $when",
      async ({ opened }) => {
        h.realCloneDialog = true;
        const finish = await start();
        await pressEscape();
        const answer = await handOffHeld(CLONE);
        const land = opened ? null : holdRecents();
        await finish();
        await answer();
        const source = () =>
          screen.getByRole("textbox", { name: "Repository URL or owner/name" });
        expect(source()).toHaveValue(PREFILL.source);
        await land?.();
        expect(source(), "still open").toHaveValue(PREFILL.source);
        expect(useUiStore.getState().repoPath).toBe(opened ? FIRST : null);
        expect(toasts()).toEqual(opened ? openedToasts : [toastText]);
        expect(toast.info).not.toHaveBeenCalled();
      },
    );

    it("opens past a request its own dialog refused", async () => {
      const finish = await start();
      await handOff(OPEN_X);
      expectRefused();
      await finish();
      expect(useUiStore.getState().repoPath).toBe(FIRST);
      expect(toasts()).toEqual(openedToasts);
      expect(recorded()).toEqual([FIRST]);
    });

    it("yields to a navigation", async () => {
      const land = await finishHeld();
      act(() => useUiStore.getState().openSettings());
      await land();
      expectOffered(toastText);
      expect(useUiStore.getState().view).toBe("settings");
    });
  },
);

describe("an Explore clone still running when its dialog closed", () => {
  async function cloneThenClose() {
    const finish = await startExploreClone();
    await pressEscape();
    return finish;
  }

  it("yields to a newer open with no dialog up", async () => {
    const finish = await cloneThenClose();
    const land = await requestX();
    await finish();
    expect(screen.queryByRole("dialog")).toBeNull();
    expectOffered("Cloned first.");
    await land();
    expect(useUiStore.getState().repoPath).toBe(X);
  });

  it("yields to another dialog once Explore was left with its own up", async () => {
    const finish = await startExploreClone();
    act(() => useUiStore.getState().openSettings());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openCreate();
    fill(nameField(), "typed");
    await finish();
    expectOffered("Cloned first.");
    expect(nameField()).toHaveValue("typed");
  });

  it("knows its own dialog is up under StrictMode's double mount", async () => {
    const finish = await startExploreClone(StrictMode);
    await finish();
    expect(useUiStore.getState().repoPath).toBe(FIRST);
    expect(toast.success).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens its repository when nothing newer was asked for", async () => {
    const finish = await cloneThenClose();
    await finish();
    expect(useUiStore.getState()).toMatchObject({
      view: "repo",
      repoPath: FIRST,
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("yields to a newer open, and leaves another repository's dialog up", async () => {
    const finish = await cloneThenClose();
    const land = await requestX();
    await get("other");
    fill(localPath(), "/else");
    await finish();
    expect(useUiStore.getState().repoPath).toBeNull();
    expect(toasts()).toEqual(["Cloned first."]);
    expect(recorded()).toEqual([FIRST]);
    expect(screen.getByRole("dialog")).toHaveTextContent("Clone other");
    expect(localPath()).toHaveValue("/else");
    await land();
    expectRefused();
    expect(screen.getByRole("dialog")).toHaveTextContent("Clone other");
    expect(localPath()).toHaveValue("/else");
  });

  it("leaves a Clone dialog a terminal opened, and its edits, alone", async () => {
    const finish = await cloneThenClose();
    await handOff(CLONE);
    fill(localPath(), "/deeper");
    await finish();
    expect(useUiStore.getState()).toMatchObject({
      view: "explore",
      repoPath: null,
    });
    expect(toasts()).toEqual(["Cloned first."]);
    expect(localPath()).toHaveValue("/deeper");
  });

  it("leaves another repository's dialog up with no other open asked for", async () => {
    const finish = await cloneThenClose();
    await get("other");
    fill(localPath(), "/else");
    await finish();
    expect(useUiStore.getState()).toMatchObject({
      view: "explore",
      repoPath: null,
    });
    expect(toasts()).toEqual(["Cloned first."]);
    expect(recorded()).toEqual([FIRST]);
    expect(screen.getByRole("dialog")).toHaveTextContent("Clone other");
    expect(localPath()).toHaveValue("/else");
    await pressToast();
    expect(useUiStore.getState().repoPath).toBe(FIRST);
  });

  it("holds a newer clone's button when it fails under it", async () => {
    const failing = held<string>();
    await mountStarted();
    act(() => useUiStore.getState().openExplore());
    const button = () => screen.getByRole("button", { name: /Clone$/ });
    const start = async (name: string) => {
      await get(name);
      fill(localPath(), "/code");
      await userEvent.click(button());
      await flush();
    };
    h.forgeClone.mockImplementationOnce(async () => {
      throw new Error(await failing.promise);
    });
    await start("first");
    await pressEscape();
    const second = held<string>();
    h.forgeClone.mockReturnValueOnce(second.promise);
    await start("other");
    expect(h.forgeClone).toHaveBeenCalledTimes(2);

    await failing.settle("no such place");
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("no such place");
    await expectHeld(button(), "Cloning the repository…");
    expect(h.forgeClone).toHaveBeenCalledTimes(2);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    expect(cancel).toHaveAccessibleDescription("Cloning the repository…");
    expect(screen.getByRole("dialog")).toHaveTextContent("Clone other");

    // The newer run's own dialog is up, so it opens and that dialog closes.
    await second.settle("/code/other");
    expect(useUiStore.getState().repoPath).toBe("/code/other");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("a create still running when its dialog closed", () => {
  async function createThenClose() {
    const running = held<string>();
    h.createRepo.mockReturnValueOnce(running.promise);
    await mountStarted();
    await openCreate();
    fill(nameField(), "first");
    fill(localPath(), "/code");
    await userEvent.click(
      screen.getByRole("button", { name: "Create repository" }),
    );
    await flush();
    expect(h.createRepo).toHaveBeenCalledTimes(1);
    await pressEscape();
    return () => running.settle(FIRST);
  }

  it("opens its repository when nothing newer was asked for", async () => {
    const finish = await createThenClose();
    await finish();
    expect(useUiStore.getState()).toMatchObject({
      view: "repo",
      repoPath: FIRST,
    });
    expect(vi.mocked(toast.success).mock.calls).toEqual([["Created first"]]);
  });

  it("yields to a newer open with no dialog up", async () => {
    const finish = await createThenClose();
    const land = await requestX();
    await finish();
    expect(screen.queryByRole("dialog")).toBeNull();
    expectOffered("Created first.");
    await land();
    expect(useUiStore.getState().repoPath).toBe(X);
  });

  it("yields to a newer open, and leaves a newer dialog up", async () => {
    const finish = await createThenClose();
    const land = await requestX();
    await openCreate();
    fill(nameField(), "second");
    await finish();
    expect(useUiStore.getState().repoPath).toBeNull();
    expect(toasts()).toEqual(["Created first."]);
    expect(recorded()).toEqual([FIRST]);
    expect(nameField()).toHaveValue("second");
    await land();
    expectRefused();
    expect(nameField()).toHaveValue("second");
    await pressToast();
    expect(useUiStore.getState().repoPath).toBe(FIRST);
  });

  it("holds a newer create's button, and leaves its dialog up", async () => {
    const finish = await createThenClose();
    const second = held<string>();
    h.createRepo.mockReturnValueOnce(second.promise);
    await openCreate();
    fill(nameField(), "second");
    fill(localPath(), "/code");
    const button = () =>
      screen.getByRole("button", { name: /Create repository$/ });
    await userEvent.click(button());
    await flush();
    expect(h.createRepo).toHaveBeenCalledTimes(2);

    await finish();
    await expectHeld(button(), "Creating the repository…");
    expect(h.createRepo).toHaveBeenCalledTimes(2);
    expect(nameField()).toHaveValue("second");
    expect(useUiStore.getState().repoPath).toBeNull();
    expect(toasts()).toEqual(["Created first."]);

    // The newer run's own dialog is up, so it opens and that dialog closes.
    await second.settle("/code/second");
    expect(useUiStore.getState().repoPath).toBe("/code/second");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("leaves a Clone dialog opened by hand, and its text, alone", async () => {
    h.realCloneDialog = true;
    const finish = await createThenClose();
    act(() => {
      dispatchAction("clone-repository");
    });
    await screen.findByRole("dialog");
    await flush();
    fill(localPath(), "/typed");
    await finish();
    expect(useUiStore.getState()).toMatchObject({
      view: "welcome",
      repoPath: null,
    });
    expect(screen.getByRole("dialog")).toHaveTextContent("Clone a repository");
    expect(localPath()).toHaveValue("/typed");
    expect(toasts()).toEqual(["Created first."]);
    await pressToast();
    expect(useUiStore.getState().repoPath).toBe(FIRST);
  });
});

describe("a run that fails under the button that started it", () => {
  /** The focused element as a browser has it: jsdom leaves focus on a natively
   *  disabled button, a browser drops it to the page body. */
  const focused = () =>
    document.activeElement?.matches(":disabled")
      ? document.body
      : document.activeElement;

  it.each([
    {
      dialog: "Explore's clone",
      label: /Clone$/,
      reason: "Cloning the repository…",
      run: h.forgeClone,
      open: async () => {
        act(() => useUiStore.getState().openExplore());
        await userEvent.click(
          screen.getByRole("button", { name: "get first" }),
        );
      },
    },
    {
      dialog: "New repository",
      label: /Create repository$/,
      reason: "Creating the repository…",
      run: h.createRepo,
      open: async () => {
        act(() => {
          dispatchAction("new-repository");
        });
        await screen.findByRole("dialog");
        await flush();
        fill(screen.getByRole("textbox", { name: "Name" }), "first");
      },
    },
  ])(
    "$dialog keeps focus on it throughout",
    async ({ label, reason, run, open }) => {
      const failing = held<string>();
      run.mockImplementationOnce(async () => {
        throw new Error(await failing.promise);
      });
      await mountStarted();
      await open();
      fill(localPath(), "/code");
      const button = () => screen.getByRole("button", { name: label });
      button().focus();
      await userEvent.keyboard("{Enter}");
      await flush();
      expect(run).toHaveBeenCalledTimes(1);
      expect(focused(), "during the run").toBe(button());
      expect(button()).toHaveAttribute("aria-disabled", "true");
      expect(button()).toHaveAccessibleDescription(reason);

      // A submit event that skips the button is refused too.
      const form = button().closest("form");
      if (form === null) throw new Error("no form");
      await userEvent.keyboard("{Enter}");
      fireEvent.submit(form);
      await flush();
      expect(run, "one run at a time").toHaveBeenCalledTimes(1);

      await failing.settle("no such place");
      expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("no such place");
      expect(focused(), "after the failure").toBe(button());
      expect(button()).not.toHaveAttribute("aria-disabled");
      expect(button()).not.toHaveAccessibleDescription();
      for (const target of [button(), localPath()])
        expect(
          fireEvent.keyDown(target, { key: "Enter", repeat: true }),
          "a held Enter",
        ).toBe(false);
      run.mockReturnValueOnce(new Promise(() => undefined));
      await userEvent.keyboard("{Enter}");
      await flush();
      expect(run, "a fresh Enter").toHaveBeenCalledTimes(2);
    },
  );
});

describe("set-up-folder-menus", () => {
  const LABEL = 'Set up "Open in GitDesktop" in folder menus';
  /** Whether the palette lists it: its rows are the actions available now. */
  const isOffered = () =>
    renderHook(useAvailableActions).result.current.has("set-up-folder-menus");

  it.each(["windows", "linux"] as const)(
    "opens Settings on the folder menus' row on %s",
    async (on) => {
      h.platform = on;
      await mountStarted();
      expect(isOffered()).toBe(true);
      let ran = false;
      act(() => {
        ran = dispatchAction("set-up-folder-menus");
      });
      expect(ran).toBe(true);
      expect(useUiStore.getState()).toMatchObject({
        view: "settings",
        settingsTarget: "general",
        settingsAnchor: "folder-menus",
      });
    },
  );

  it("is no choice on a Mac, which has no such row", async () => {
    h.platform = "mac";
    await mountStarted();
    expect(isOffered()).toBe(false);
    expect(dispatchAction("set-up-folder-menus")).toBe(false);
  });

  it("ships unbound on every platform: a palette-only action", () => {
    const action = ACTIONS.find((a) => a.id === "set-up-folder-menus");
    if (action === undefined) throw new Error("no folder menus action");
    expect(action.label).toBe(LABEL);
    for (const mac of [true, false])
      expect(resolveDefaultBinding(action, mac), `mac=${mac}`).toBeNull();
  });
});

describe("set-up-github-links", () => {
  it.each([false, true])(
    'opens Settings on the "Open with GitHub Desktop" links with Hide AI %s',
    async (hideAi) => {
      vi.mocked(loadSettings).mockImplementation(async () =>
        settings({ hideAi }),
      );
      await mountStarted();
      let ran = false;
      act(() => {
        ran = dispatchAction("set-up-github-links");
      });
      expect(ran).toBe(true);
      expect(useUiStore.getState()).toMatchObject({
        view: "settings",
        settingsTarget: "general",
        settingsAnchor: "github-links",
      });
    },
  );

  it("ships unbound on every platform: a palette-only action", () => {
    const action = ACTIONS.find((a) => a.id === "set-up-github-links");
    if (action === undefined) throw new Error("no links action");
    expect(action.label).toBe('Set up "Open with GitHub Desktop" links');
    for (const mac of [true, false])
      expect(resolveDefaultBinding(action, mac), `mac=${mac}`).toBeNull();
  });
});

it.each([
  { of: "who has the links", queryKey: GITHUB_LINKS_STATUS_KEY },
  { of: "what the folder menus hold", queryKey: FOLDER_MENU_STATUS_KEY },
])(
  "asks $of again when the window gains focus, never when it loses it",
  async ({ queryKey }) => {
    await mountStarted();
    const read = vi.fn(async () => "status");
    const stop = new QueryObserver(client, {
      queryKey,
      queryFn: read,
    }).subscribe(() => undefined);
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    act(() => h.windowFocus?.(false));
    await flush();
    expect(read, "focus lost").toHaveBeenCalledTimes(1);
    act(() => h.windowFocus?.(true));
    await flush();
    expect(read, "focus gained").toHaveBeenCalledTimes(2);
    stop();
    act(() => h.windowFocus?.(true));
    await flush();
    expect(read, "nothing on screen shows it").toHaveBeenCalledTimes(2);
  },
);

describe("set-up-terminal-command", () => {
  it.each([false, true])(
    "opens Settings on the terminal command with Hide AI %s",
    async (hideAi) => {
      vi.mocked(loadSettings).mockImplementation(async () =>
        settings({ hideAi }),
      );
      await mountStarted();
      let ran = false;
      act(() => {
        ran = dispatchAction("set-up-terminal-command");
      });
      expect(ran).toBe(true);
      expect(useUiStore.getState()).toMatchObject({
        view: "settings",
        settingsTarget: "terminal",
        settingsAnchor: "terminal-command",
      });
    },
  );

  it("ships unbound on every platform: a palette-only action", () => {
    const action = ACTIONS.find((a) => a.id === "set-up-terminal-command");
    if (action === undefined) throw new Error("no terminal command action");
    for (const mac of [true, false])
      expect(resolveDefaultBinding(action, mac), `mac=${mac}`).toBeNull();
  });
});
