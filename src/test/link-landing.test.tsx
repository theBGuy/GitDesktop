// Where a link lands, through the real hook, resolver, store and navigators. The backend
// is answered at the transport, and every wait is a gate the case opens.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/sonner";
import { landLink } from "@/features/launch/link-landing";
import { useLaunchRequests } from "@/features/launch/useLaunchRequests";
import {
  claimRepoOpen,
  reserveRepoOpenOrder,
} from "@/features/repository/useOpenRepoByPath";
import { announceApp } from "@/lib/app-announce";
import type { LaunchRequest, LinkRequest } from "@/lib/git/api";
import type { RemoteLens, RepoOrigin } from "@/lib/git/types";
import type { UserWorktree } from "@/lib/git/worktree";
import { LEAVE_PROMPT_ATTR } from "@/lib/hotkeys/open-modal";
import { applyRepoLens, lensKey } from "@/lib/repo-lens/queries";
import {
  __resetRepoTabsForTests,
  addRepoTab,
  captureDeparture,
  getRepoTabs,
} from "@/lib/repo-tabs/store";
import {
  type AppSettings,
  addRecentRepo,
  loadSettings,
  type RecentRepo,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { __resetNavHistoryForTests, canGoBack } from "@/lib/stores/nav-history";
import { useUiStore } from "@/lib/stores/ui";
import { installTransport } from "@/lib/transport";

const h = vi.hoisted(() => ({
  emit: undefined as (() => void) | undefined,
  /** What a command (with its folder) or a warm-up waits for before it answers. */
  gates: new Map<string, Promise<void>>(),
}));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  isWindows: true,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_event: string, cb: () => void) => {
    h.emit = cb;
    return () => undefined;
  },
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => ({
    reload: async () => undefined,
    get: async () => undefined,
    entries: async () => [],
    set: async () => undefined,
    save: async () => undefined,
  }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  addRecentRepo: vi.fn(async () => undefined),
}));
vi.mock("@/lib/app-announce", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-announce")>()),
  announceApp: vi.fn(),
}));
vi.mock("@/lib/repo-lens/queries", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-lens/queries")>();
  return { ...real, applyRepoLens: vi.fn(real.applyRepoLens) };
});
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
const WIDGETS = "C:/repos/widgets";
const SECOND = "C:/repos/widgets-2";
const FORK = "C:/repos/my-fork";
const LINKED = "C:/repos/widgets-linked";
const DIALOG_REFUSAL = [
  "Close the open dialog, then open the link again.",
  {
    id: expect.stringMatching(/^link-notice-/),
    duration: undefined,
    description: undefined,
    action: undefined,
    onAutoClose: expect.any(Function),
    onDismiss: expect.any(Function),
  },
];
const UPSTREAM_UNREAD = [
  "GitDesktop couldn't read acme/widgets through your fork, so pull request #12 wasn't opened. Check that you're signed in to GitHub, then open the link again.",
  {
    id: expect.stringMatching(/^link-notice-/),
    duration: 10_000,
    description: undefined,
    action: undefined,
    onAutoClose: expect.any(Function),
    onDismiss: expect.any(Function),
  },
];
/** Every command that would change a repository or reach its remote. */
const WRITES = [
  "git_fetch",
  "git_fetch_remote",
  "git_pull",
  "git_checkout_branch",
  "git_checkout_remote_branch",
  "git_switch_autostash",
  "clone_repo",
  "forge_clone",
];
const st = () => useUiStore.getState();

const link = (over: Partial<LinkRequest> = {}): LinkRequest => ({
  kind: "link",
  host: "github.com",
  owner: "acme",
  name: "widgets",
  url: "https://github.com/acme/widgets",
  pr: null,
  branch: null,
  filepath: null,
  ...over,
});
const row = (path: string, over: Partial<RecentRepo> = {}): RecentRepo => ({
  path,
  name: path.split("/").pop() ?? "",
  lastOpenedAt: "2026-01-01T00:00:00Z",
  host: "github.com",
  owner: "acme",
  repoName: "widgets",
  ...over,
});
const FORK_ROW = row(FORK, {
  owner: "me",
  isFork: true,
  forkParent: "acme/widgets",
});
const origin = (path: string, host = "github.com"): RepoOrigin => ({
  host,
  authority: host,
  path,
  provider: "github",
});
const tree = (path: string, branch: string, isMain = false): UserWorktree => ({
  path,
  branch,
  head: "",
  isMain,
  isDetached: false,
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
});

let client: QueryClient;
let slot: unknown;
let settings: AppSettings;
/** Each checkout's remotes, by name. */
let remotes: Record<string, Partial<Record<"origin" | "upstream", RepoOrigin>>>;
let worktrees: UserWorktree[];
let head: { headRefName: string; headRepoFullName: string };
/** Folders that no longer exist. */
let gone: Set<string>;
let signedIn: boolean;
let commands: string[];
/** Whether the sidebar's row has the open tab, rather than its More menu. */
let hasRowTab = true;
const onClone = vi.fn();
let info: ReturnType<typeof vi.spyOn>;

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
  commands.push(cmd);
  const at = String(args.path ?? args.repoPath ?? "").replaceAll("\\", "/");
  const launch = slot;
  if (cmd === "take_launch_request") slot = null;
  await h.gates.get(at === "" ? cmd : `${cmd} ${at}`);
  switch (cmd) {
    case "take_launch_request":
      return launch;
    case "validate_repo":
      if (gone.has(at)) throw { kind: "notARepo", message: "not a repository" };
      return { root: at, name: at.split("/").pop() };
    case "repo_origin_path": {
      const remote = args.remote === "upstream" ? "upstream" : "origin";
      return (
        remotes[at]?.[remote] ?? {
          host: "",
          authority: "",
          path: "",
          provider: "",
        }
      );
    }
    case "git_worktree_list_user":
      return worktrees;
    case "forge_pr_head_ref":
      return head;
    case "forge_status":
      return { provider: "github", authenticated: signedIn };
    case "git_remotes":
      return Object.keys(remotes[at] ?? {});
    case "git_status":
      return { branch: { name: "feat/a", detached: false }, entries: [] };
    case "link_file":
      return "file";
    case "git_repo_identity":
      return `${at}/.git`;
    default:
      throw new Error(`unanswered: ${cmd}`);
  }
}

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
/** The browser hands `request` over. */
async function pressed(request: LaunchRequest = link()) {
  slot = { askedAt: Date.now(), request };
  act(() => h.emit?.());
  await flush();
}
function openDialog(attr?: string) {
  const el = document.createElement("div");
  el.setAttribute("data-slot", "dialog-content");
  el.setAttribute("data-open", "");
  if (attr) el.setAttribute(attr, "");
  document.body.append(el);
  return el;
}
/** Puts `path` on screen, in the spelling given. */
const show = (path: string) =>
  act(() =>
    st().openRepo({ root: path, name: path.split(/[\\/]/).pop() ?? "" }),
  );
const spoken = () => vi.mocked(announceApp).mock.calls;
const shown = () => info.mock.calls;

/** Collects the switches asked for, for the test to apply. */
function holdSwitches() {
  const updates: (() => void)[] = [];
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: (update: () => void) => {
      updates.push(update);
      return {
        ready: Promise.resolve(),
        finished: Promise.resolve(),
        skipTransition: () => undefined,
      };
    },
  });
  return updates;
}

/** The sidebar's row, a field that outlives a switch of repository as a comment box does,
 *  and one inside a repository's own view. */
function Host() {
  useLaunchRequests({ ready: true, onClone });
  const repoPath = useUiStore((s) => s.repoPath);
  return (
    <>
      <div data-repo-sidebar-tabs>
        <button type="button" role="tab" aria-selected="false">
          Changes
        </button>
        <button type="button" role="tab" aria-selected={hasRowTab}>
          History
        </button>
      </div>
      <textarea aria-label="commit message" />
      <button type="button">Fetch</button>
      {repoPath === ALPHA ? <input aria-label="in alpha" /> : null}
    </>
  );
}
async function mount() {
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  await flush();
  commands = [];
}

beforeEach(async () => {
  h.gates.clear();
  onClone.mockReset();
  slot = null;
  commands = [];
  gone = new Set();
  hasRowTab = true;
  signedIn = true;
  worktrees = [];
  head = { headRefName: "", headRepoFullName: "" };
  remotes = {
    [WIDGETS]: { origin: origin("acme/widgets") },
    [SECOND]: { origin: origin("acme/widgets") },
    [LINKED]: { origin: origin("acme/widgets") },
    [FORK]: { origin: origin("me/widgets"), upstream: origin("acme/widgets") },
  };
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  installTransport({
    invoke: (cmd, args) => answer(cmd, args) as Promise<never>,
  });
  await __resetRepoTabsForTests();
  settings = structuredClone(DEFAULT_SETTINGS);
  settings.recentRepos = [row(WIDGETS)];
  vi.mocked(loadSettings)
    .mockReset()
    .mockImplementation(async () => structuredClone(settings));
  vi.mocked(addRecentRepo).mockClear();
  vi.mocked(announceApp).mockClear();
  vi.mocked(applyRepoLens).mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, structuredClone(settings));
  info = vi.spyOn(toast, "info");
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetNavHistoryForTests();
  });
  show(ALPHA);
});
afterEach(async () => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, "startViewTransition");
  h.gates.clear();
  for (const open of releases.splice(0)) open();
  await flush();
  expect(commands.filter((c) => WRITES.includes(c))).toEqual([]);
  vi.restoreAllMocks();
  for (const el of document.querySelectorAll("body > [data-slot]")) el.remove();
});

describe("a repository found here", () => {
  it.each<[string, Partial<LinkRequest>, string[]]>([
    ["nothing else", {}, []],
    ["the branch it is on", { branch: "feat/a" }, []],
    ["a file", { filepath: "docs/a b.md" }, ["The link points to this file:"]],
    ["another letter case", { owner: "Acme", name: "WIDGETS" }, []],
  ])("is switched to, with %s in the link", async (_n, over, says) => {
    await mount();
    await pressed(link(over));
    expect(st()).toMatchObject({ view: "repo", repoPath: WIDGETS });
    expect(vi.mocked(addRecentRepo).mock.calls).toEqual([
      [{ path: WIDGETS, name: "widgets" }],
    ]);
    expect(spoken()).toEqual([["Opened widgets."]]);
    expect(shown().map(([text]: unknown[]) => text)).toEqual(says);
    expect(onClone).not.toHaveBeenCalled();
  });

  it("is found on a GitHub Enterprise host, and not under the same name elsewhere", async () => {
    settings.recentRepos = [
      row(WIDGETS),
      row(SECOND, { host: "git.corp.example" }),
    ];
    remotes[SECOND] = { origin: origin("acme/widgets", "git.corp.example") };
    await mount();
    await pressed(
      link({
        host: "git.corp.example",
        url: "https://git.corp.example/acme/widgets",
      }),
    );
    expect(st().repoPath).toBe(SECOND);
  });

  it("is a fork's clone when only that is here, signed out too", async () => {
    settings.recentRepos = [FORK_ROW];
    signedIn = false;
    await mount();
    await pressed();
    expect(st().repoPath).toBe(FORK);
    expect(commands).not.toContain("forge_status");
    expect(shown()).toEqual([]);
  });

  it("is the second clone when the first one's folder is gone", async () => {
    settings.recentRepos = [row(WIDGETS), row(SECOND)];
    gone.add(WIDGETS);
    await mount();
    await pressed();
    expect(st().repoPath).toBe(SECOND);
  });

  it("stays in the linked worktree on screen, its tab and selection untouched", async () => {
    worktrees = [tree(WIDGETS, "main", true), tree(LINKED, "wip")];
    const onScreen = LINKED.replaceAll("/", "\\");
    show(onScreen);
    act(() => {
      st().setRepoTab("history");
      const hash = "a".repeat(40);
      st().pickCommits(hash, { hashes: [hash], anchor: hash, unbroken: true });
    });
    await mount();
    await pressed();
    expect(st()).toMatchObject({
      repoPath: onScreen,
      repoTab: "history",
      selectedCommitHash: "a".repeat(40),
    });
    expect(spoken()).toEqual([["Opened widgets-linked."]]);
    expect(addRecentRepo).not.toHaveBeenCalled();
  });

  it("is the clone on screen, not the one listed first, when no worktree list answers", async () => {
    settings.recentRepos = [row(WIDGETS), row(SECOND)];
    show(SECOND);
    await mount();
    await pressed();
    expect(st().repoPath).toBe(SECOND);
    expect(spoken()).toEqual([["Opened widgets-2."]]);
  });

  it("is its own clone, though a fork's clone is on screen", async () => {
    settings.recentRepos = [FORK_ROW, row(WIDGETS)];
    show(FORK);
    await mount();
    await pressed();
    expect(st().repoPath).toBe(WIDGETS);
  });

  it("keeps the name it has on screen", async () => {
    act(() => st().openRepo({ root: WIDGETS, name: "My widgets" }));
    await mount();
    await pressed();
    expect(st().repoName).toBe("My widgets");
    expect(spoken()).toEqual([["Opened My widgets."]]);
  });

  it("comes back to the repository view from another screen", async () => {
    show(WIDGETS);
    await mount();
    act(() => st().openHelp());
    expect(st().view).not.toBe("repo");
    await pressed();
    expect(st()).toMatchObject({ view: "repo", repoPath: WIDGETS });
  });

  it.each([
    ["a dialog opened", () => void openDialog(), [DIALOG_REFUSAL]],
    ["another open came", () => void claimRepoOpen(), []],
    ["the user navigated", () => st().setRepoTab("history"), []],
  ])(
    "isn't switched to once %s while it warmed up",
    async (_n, meanwhile, says) => {
      await mount();
      const warmed = hold(`warm ${WIDGETS}`);
      await pressed();
      act(meanwhile);
      await warmed();
      expect(st().repoPath).toBe(ALPHA);
      expect(spoken()).toEqual([]);
      expect(shown()).toStrictEqual(says);
    },
  );
});

describe("a pull request", () => {
  const PR = link({ pr: 12, filepath: "docs/a.md" });

  it.each<[string, RecentRepo, RemoteLens]>([
    ["origin", row(WIDGETS), "origin"],
    ["a fork's upstream", FORK_ROW, "upstream"],
  ])("opens under %s in one navigation", async (_n, recent, lens) => {
    settings.recentRepos = [recent];
    await mount();
    const steps: string[] = [];
    const { openPr } = st();
    vi.spyOn(st(), "openPr").mockImplementation((target) => {
      steps.push("openPr");
      openPr(target);
    });
    const openRepo = vi.spyOn(st(), "openRepo");
    const real = vi.mocked(applyRepoLens).getMockImplementation();
    vi.mocked(applyRepoLens).mockImplementationOnce((...args) => {
      steps.push(`lens, over ${st().repoPath} and ${st().selectedPr?.id}`);
      real?.(...args);
    });
    await pressed(PR);
    expect(steps).toEqual(["openPr", `lens, over ${ALPHA} and undefined`]);
    expect(st()).toMatchObject({
      view: "repo",
      repoPath: recent.path,
      repoTab: "pulls",
      selectedPr: { kind: "remote", id: "12" },
    });
    expect(client.getQueryData(lensKey(recent.path))).toBe(lens);
    expect(openRepo).not.toHaveBeenCalled();
    expect(spoken()).toEqual([[`Opened pull request #12 in ${recent.name}.`]]);
    expect(commands, "its file isn't checked out").not.toContain("link_file");
    expect(shown()).toEqual([]);
    expect(onClone).not.toHaveBeenCalled();
  });

  it("leaves a way back to the repository it came from", async () => {
    await mount();
    await pressed(PR);
    expect(st().repoPath).toBe(WIDGETS);
    expect(canGoBack(st())).toBe(true);
  });

  it("takes over no tab the repository left got after the press", async () => {
    await mount();
    const found = hold(`validate_repo ${WIDGETS}`);
    await pressed(PR);
    worktrees = [tree(ALPHA, "main", true)];
    await addRepoTab({ path: ALPHA, name: "alpha" });
    worktrees = [tree(WIDGETS, "main", true)];
    await found();
    expect(st().repoPath).toBe(WIDGETS);
    expect(getRepoTabs().map((t) => t.path)).toEqual([ALPHA]);
  });

  it("opens in the worktree that has its branch checked out", async () => {
    worktrees = [tree(WIDGETS, "main", true), tree(LINKED, "feat")];
    head = { headRefName: "feat", headRepoFullName: "acme/widgets" };
    await mount();
    await pressed(PR);
    expect(st()).toMatchObject({
      repoPath: LINKED,
      selectedPr: { id: "12" },
    });
  });

  it.each([
    [
      "is signed out",
      () => {
        signedIn = false;
      },
    ],
    [
      "can't list its remotes",
      () => {
        const failed = Promise.reject(new Error("unreadable"));
        failed.catch(() => undefined);
        h.gates.set(`git_remotes ${FORK}`, failed);
      },
    ],
  ])(
    "opens nothing when the fork's clone %s, and says so once",
    async (_n, spoil) => {
      settings.recentRepos = [FORK_ROW];
      spoil();
      await mount();
      await pressed(PR);
      expect(st()).toMatchObject({ repoPath: ALPHA, selectedPr: null });
      expect(shown()).toStrictEqual([UPSTREAM_UNREAD]);
      expect(onClone).not.toHaveBeenCalled();
      expect(spoken()).toEqual([]);
    },
  );

  it.each([
    ["another open came", () => void claimRepoOpen(), []],
    ["a dialog opened", () => void openDialog(), [DIALOG_REFUSAL]],
  ])(
    "doesn't speak of the fork when %s while its upstream was read",
    async (_n, meanwhile, says) => {
      settings.recentRepos = [FORK_ROW];
      signedIn = false;
      await mount();
      const read = hold(`forge_status ${FORK}`);
      await pressed(PR);
      act(meanwhile);
      await read();
      expect(shown()).toStrictEqual(says);
      expect(onClone).not.toHaveBeenCalled();
      expect(st().repoPath).toBe(ALPHA);
    },
  );

  it.each([
    ["a dialog opened", () => void openDialog(), [DIALOG_REFUSAL]],
    ["another open came", () => void claimRepoOpen(), []],
    ["the user navigated", () => st().setRepoTab("history"), []],
  ])("isn't opened once %s while it warmed up", async (_n, meanwhile, says) => {
    await mount();
    const warmed = hold(`warm ${WIDGETS}`);
    await pressed(PR);
    act(meanwhile);
    await warmed();
    expect(st()).toMatchObject({ repoPath: ALPHA, selectedPr: null });
    expect(applyRepoLens).not.toHaveBeenCalled();
    expect(shown()).toStrictEqual(says);
  });

  it("opens once Settings' question about unsaved edits is answered", async () => {
    await mount();
    let resume: (() => void) | undefined;
    let prompt: HTMLElement | undefined;
    act(() => {
      st().openSettings();
      st().setSettingsLeaveGuard((go) => {
        resume = go;
        prompt = openDialog(LEAVE_PROMPT_ATTR);
      });
    });
    await pressed(PR);
    expect(st().view).toBe("settings");
    expect(prompt).toBeDefined();
    act(() => {
      st().setSettingsLeaveGuard(null);
      resume?.();
    });
    await waitFor(() => expect(st().repoPath).toBe(WIDGETS));
    expect(st().selectedPr).toEqual({ kind: "remote", id: "12" });
    expect(shown()).toEqual([]);
  });
});

describe("a fork's upstream pull request, asked again as its switch applies", () => {
  const PR = link({ pr: 12 });
  const status = (authenticated: boolean) =>
    client.setQueryData(["repo", FORK, "forge-status"], {
      provider: "github",
      authenticated,
    });
  const SPOILS: [string, () => void][] = [
    ["signed out", () => void status(false)],
    [
      "without its upstream remote",
      () => void client.setQueryData(["repo", FORK, "remotes"], ["origin"]),
    ],
    [
      "with no sign-in on record",
      () => client.removeQueries({ queryKey: ["repo", FORK, "forge-status"] }),
    ],
  ];
  const PLACES: [string, string][] = [
    ["in the repository on screen", FORK],
    ["in another one", ALPHA],
  ];
  /** Proves the link at its press, and returns what applies its switch. */
  async function proven(onScreen: string, request = PR) {
    settings.recentRepos = [FORK_ROW];
    show(onScreen);
    await mount();
    const updates = holdSwitches();
    await pressed(request);
    expect(updates).toHaveLength(1);
    expect(shown()).toEqual([]);
    return async () => {
      act(() => updates[0]());
      await flush();
    };
  }

  describe.each(PLACES)("%s", (_where, onScreen) => {
    it.each(SPOILS)("opens nothing and says so once: %s", async (_n, spoil) => {
      const apply = await proven(onScreen);
      const lens = client.getQueryData(lensKey(FORK));
      act(spoil);
      await apply();
      expect(st()).toMatchObject({ repoPath: onScreen, selectedPr: null });
      expect(applyRepoLens).not.toHaveBeenCalled();
      expect(client.getQueryData(lensKey(FORK))).toBe(lens);
      expect(shown()).toStrictEqual([UPSTREAM_UNREAD]);
      expect(spoken()).toEqual([]);
    });

    it.each<[string, () => void, unknown[]]>([
      ["a newer open came", () => void claimRepoOpen(), []],
      ["the user navigated", () => st().openHelp(), []],
      ["a dialog opened", () => void openDialog(), [DIALOG_REFUSAL]],
    ])("says nothing of it once %s", async (_n, meanwhile, says) => {
      const apply = await proven(onScreen);
      act(() => void status(false));
      act(meanwhile);
      await apply();
      expect(st().selectedPr).toBeNull();
      expect(applyRepoLens).not.toHaveBeenCalled();
      expect(shown()).toStrictEqual(says);
    });

    it("opens while both reads stand", async () => {
      const apply = await proven(onScreen);
      await apply();
      expect(st()).toMatchObject({ repoPath: FORK, selectedPr: { id: "12" } });
      expect(client.getQueryData(lensKey(FORK))).toBe("upstream");
      expect(shown()).toEqual([]);
    });

    it("leaves a link to the repository alone, which needs neither", async () => {
      const apply = await proven(onScreen, link());
      act(() => void status(false));
      await apply();
      expect(st().repoPath).toBe(FORK);
      expect(shown()).toEqual([]);
    });
  });

  it("asks for the repository on screen in the spelling it has there", async () => {
    const onScreen = FORK.replaceAll("/", "\\");
    const apply = await proven(onScreen);
    await apply();
    expect(st()).toMatchObject({
      repoPath: onScreen,
      selectedPr: { id: "12" },
    });
    expect(shown()).toEqual([]);
  });

  it("leaves a newer notice alone", async () => {
    const apply = await proven(ALPHA);
    act(() => void status(false));
    // Refused by the backend: it takes no place, but its notice is newer.
    await pressed({ kind: "linkRefused", reason: "off" });
    const before = shown().length;
    await apply();
    expect(st().selectedPr).toBeNull();
    expect(shown()).toHaveLength(before);
  });
});

describe("what is being typed when a link lands", () => {
  const field = () => screen.getByLabelText("commit message");
  const openTab = () => screen.getByRole("tab", { selected: true });
  const LINKS: [string, LinkRequest][] = [
    ["a repository", link()],
    ["a pull request", link({ pr: 12 })],
  ];
  /** Holds each transition until the returned call applies it. */
  function crossfade() {
    const updates = holdSwitches();
    return () => act(async () => updates[0]());
  }

  it.each(LINKS)(
    "goes into no other repository's field: %s",
    async (_n, request) => {
      await mount();
      field().focus();
      const apply = crossfade();
      await pressed(request);
      expect(field(), "until the switch applies").toHaveFocus();
      await apply();
      expect(st().repoPath).toBe(WIDGETS);
      expect(openTab()).toHaveFocus();
      await userEvent.keyboard("the rest");
      expect(field()).toHaveValue("");
    },
  );

  it("goes on in the repository on screen", async () => {
    show(WIDGETS);
    await mount();
    field().focus();
    await pressed();
    expect(field()).toHaveFocus();
  });

  describe("in the repository on screen, with pull request 12 open", () => {
    async function on12(repoPath = WIDGETS) {
      if (repoPath === FORK) settings.recentRepos = [FORK_ROW];
      show(repoPath);
      await mount();
      await pressed(link({ pr: 12 }));
      expect(st().selectedPr?.id).toBe("12");
      field().focus();
    }

    it("goes into no other pull request's comment", async () => {
      await on12();
      await pressed(link({ pr: 7 }));
      expect(st().selectedPr?.id).toBe("7");
      expect(openTab()).toHaveFocus();
    });

    it.each([WIDGETS, FORK])("goes on for that one: %s", async (repoPath) => {
      await on12(repoPath);
      await pressed(link({ pr: 12 }));
      expect(field()).toHaveFocus();
    });

    it("goes into no comment on the same number of the other side", async () => {
      await on12(FORK);
      // The user's own look at the fork, where 12 is another pull request.
      act(() => client.setQueryData(lensKey(FORK), "origin"));
      await pressed(link({ pr: 12 }));
      expect(client.getQueryData(lensKey(FORK))).toBe("upstream");
      expect(openTab()).toHaveFocus();
    });

    it("doesn't go on from another tab", async () => {
      await on12();
      act(() => st().setRepoTab("changes"));
      await pressed(link({ pr: 12 }));
      expect(openTab()).toHaveFocus();
    });

    it("is judged as the switch applies", async () => {
      await on12();
      const apply = crossfade();
      await pressed(link({ pr: 7 }));
      act(() =>
        useUiStore.setState({ selectedPr: { kind: "remote", id: "7" } }),
      );
      await apply();
      expect(field()).toHaveFocus();
    });
  });

  it("goes nowhere while the open tab is in the More menu", async () => {
    hasRowTab = false;
    await mount();
    field().focus();
    await pressed();
    expect(document.body).toHaveFocus();
  });

  it("leaves focus on a button, and lost focus lost", async () => {
    await mount();
    const button = screen.getByRole("button", { name: "Fetch" });
    button.focus();
    await pressed();
    expect(button).toHaveFocus();
    act(() => button.blur());
    show(ALPHA);
    await pressed();
    expect(document.body).toHaveFocus();
  });
});

describe("a landing that waits for the crossfade", () => {
  it.each(
    [null, 12].flatMap((pr) =>
      [
        { what: "nothing", meanwhile: () => undefined, says: [] },
        {
          what: "a navigation",
          meanwhile: () => st().noteUserInteraction(),
          says: [],
        },
        {
          what: "a dialog",
          meanwhile: () => void openDialog(),
          says: [DIALOG_REFUSAL],
        },
      ].map((c) => ({ pr, ...c })),
    ),
  )(
    "applies only after nothing: $what since (pull request: $pr)",
    async ({ pr, what, meanwhile, says }) => {
      show(WIDGETS);
      const updates = holdSwitches();
      await mount();
      await pressed(link({ pr }));
      expect(updates).toHaveLength(1);
      expect(spoken()).toEqual([]);
      act(meanwhile);
      act(() => updates[0]());
      const applied = what === "nothing";
      expect(spoken()).toHaveLength(applied ? 1 : 0);
      expect(st().selectedPr?.id).toBe(
        applied && pr !== null ? "12" : undefined,
      );
      expect(shown()).toStrictEqual(says);
    },
  );
});

describe("a pull request overtaken while it waits for the crossfade", () => {
  it.each([
    ["in the repository on screen", WIDGETS],
    ["in another one", ALPHA],
  ])("lands nothing, and the newer link does: %s", async (_n, onScreen) => {
    show(onScreen);
    await mount();
    const updates = holdSwitches();
    await pressed(link({ pr: 12 }));
    expect(updates).toHaveLength(1);
    // Claimed, and still looking for its clone: nothing has moved the epoch.
    const found = hold(`validate_repo ${WIDGETS}`);
    const { interactionEpoch } = st();
    await pressed(link({ pr: 7 }));
    expect(st().interactionEpoch).toBe(interactionEpoch);
    act(() => updates[0]());
    expect(st()).toMatchObject({ repoPath: onScreen, selectedPr: null });
    expect(applyRepoLens).not.toHaveBeenCalled();
    expect(spoken()).toEqual([]);
    await found();
    act(() => updates[1]());
    expect(st()).toMatchObject({ repoPath: WIDGETS, selectedPr: { id: "7" } });
    expect(shown()).toEqual([]);
  });
});

it("an overtaken link to the repository on screen brings nothing forward and says nothing", async () => {
  show(WIDGETS);
  await mount();
  act(() => st().openHelp());
  const updates = holdSwitches();
  await pressed();
  expect(updates).toHaveLength(1);
  // Claimed, and still looking for its clone: nothing has moved the epoch.
  const found = hold(`validate_repo ${WIDGETS}`);
  await pressed();
  act(() => updates[0]());
  expect(st().view).toBe("help");
  expect(spoken()).toEqual([]);
  await found();
  act(() => updates[1]());
  expect(st()).toMatchObject({ view: "repo", repoPath: WIDGETS });
  expect(spoken()).toEqual([["Opened widgets."]]);
});

describe("a link to another repository, while its switch waits for the crossfade", () => {
  const meanwhiles: [string, () => void, string, unknown[]][] = [
    ["a newer open", () => void claimRepoOpen(), "repo", []],
    ["a navigation", () => st().openHelp(), "help", []],
    ["a dialog", () => void openDialog(), "repo", [DIALOG_REFUSAL]],
  ];
  it.each(meanwhiles)(
    "opens nothing after %s",
    async (_n, meanwhile, view, says) => {
      await mount();
      const updates = holdSwitches();
      await pressed();
      expect(updates).toHaveLength(1);
      act(meanwhile);
      act(() => {
        for (const update of updates) update();
      });
      await flush();
      expect(st()).toMatchObject({ view, repoPath: ALPHA });
      expect(spoken()).toEqual([]);
      expect(shown()).toStrictEqual(says);
    },
  );

  it("opens once nothing came", async () => {
    await mount();
    const updates = holdSwitches();
    await pressed();
    act(() => updates[0]());
    expect(st()).toMatchObject({ view: "repo", repoPath: WIDGETS });
    expect(spoken()).toEqual([["Opened widgets."]]);
    expect(shown()).toEqual([]);
  });
});

describe("a notice that a link shows late", () => {
  const OFF = '"Open with GitHub Desktop" links are turned off in GitDesktop.';
  const [IN_A_DIALOG] = DIALOG_REFUSAL;
  const FILE = { filepath: "docs/a.md" };
  const turnedAway = () => pressed({ kind: "linkRefused", reason: "off" });
  const says = () => shown().map(([text]: unknown[]) => text);
  const inADialog = () => act(() => void openDialog());

  it("leaves a newer refusal alone: the file of one still being found", async () => {
    await mount();
    const found = hold(`validate_repo ${WIDGETS}`);
    await pressed(link(FILE));
    await turnedAway();
    await found();
    expect(st().repoPath, "it lands all the same").toBe(WIDGETS);
    expect(says()).toEqual([OFF]);
  });

  it("leaves a newer refusal alone: the file of one that landed", async () => {
    await mount();
    const read = hold(`git_status ${WIDGETS}`);
    await pressed(link({ ...FILE, branch: "feat/a" }));
    expect(st().repoPath).toBe(WIDGETS);
    openDialog();
    await pressed();
    expect(says()).toEqual([IN_A_DIALOG]);
    await read();
    expect(says()).toEqual([IN_A_DIALOG]);
  });

  /** What a link waits for, with a dialog that opens meanwhile where one refuses it. */
  const LATE: {
    what: string;
    gate: string;
    request: LinkRequest;
    own: unknown;
    prepare?: () => void;
    meanwhile: () => void;
  }[] = [
    {
      what: "its refusal by a dialog, while it was looked up",
      gate: `validate_repo ${WIDGETS}`,
      request: link(),
      own: IN_A_DIALOG,
      meanwhile: inADialog,
    },
    {
      what: "its refusal by a dialog, while its repository warmed up",
      gate: `warm ${WIDGETS}`,
      request: link(),
      own: IN_A_DIALOG,
      meanwhile: inADialog,
    },
    {
      what: "its question's refusal by a dialog",
      gate: `git_status ${WIDGETS}`,
      request: link({ branch: "feat/b" }),
      own: IN_A_DIALOG,
      meanwhile: inADialog,
    },
    {
      what: "an upstream it couldn't read",
      gate: `forge_status ${FORK}`,
      request: link({ pr: 12 }),
      own: UPSTREAM_UNREAD[0],
      prepare: () => {
        settings.recentRepos = [FORK_ROW];
        signedIn = false;
      },
      meanwhile: () => undefined,
    },
  ];

  it.each(LATE)(
    "leaves a newer refusal alone: $what",
    async ({ gate, request, prepare, meanwhile }) => {
      prepare?.();
      await mount();
      const answered = hold(gate);
      await pressed(request);
      await turnedAway();
      meanwhile();
      await answered();
      expect(says()).toEqual([OFF]);
    },
  );

  it.each(LATE)(
    "comes after an older refusal: $what",
    async ({ gate, request, own, prepare, meanwhile }) => {
      prepare?.();
      await mount();
      await turnedAway();
      const answered = hold(gate);
      await pressed(request);
      meanwhile();
      await answered();
      expect(says()).toEqual([OFF, own]);
    },
  );

  it.each([
    ["a repository", null, true],
    ["a repository", null, false],
    ["a pull request", 12, true],
    ["a pull request", 12, false],
  ])(
    "as its switch applies, for %s (%s), only if it is the newest: %s",
    async (_what, pr, isNewest) => {
      show(WIDGETS);
      await mount();
      const updates = holdSwitches();
      if (isNewest) await turnedAway();
      await pressed(link({ pr }));
      if (!isNewest) await turnedAway();
      inADialog();
      act(() => updates[0]());
      expect(spoken()).toEqual([]);
      expect(says()).toEqual(isNewest ? [OFF, IN_A_DIALOG] : [OFF]);
    },
  );
});

describe("a repository not found here", () => {
  const cases: [string, () => void][] = [
    ["the list is empty", () => void (settings.recentRepos = [])],
    [
      "its row was never probed",
      () => {
        settings.recentRepos = [row(WIDGETS, { owner: undefined })];
      },
    ],
    [
      "the clone's origin is another repository",
      () => {
        remotes[WIDGETS] = { origin: origin("acme/gadgets") };
      },
    ],
    [
      "its folder is gone",
      () => {
        gone.add(WIDGETS);
      },
    ],
    [
      "the settings can't be read",
      () => {
        vi.mocked(loadSettings).mockRejectedValue(new Error("unreadable"));
      },
    ],
  ];
  it.each(
    cases.flatMap(([why, spoil]) =>
      [null, 12].map((pr) => [why, pr, spoil] as const),
    ),
  )(
    "opens the Clone dialog filled in: %s (pull request: %s)",
    async (_why, pr, spoil) => {
      spoil();
      await mount();
      const request = link({ pr });
      await pressed(request);
      expect(onClone.mock.calls).toStrictEqual([
        [{ source: request.url, parentDir: null, link: request }],
      ]);
      expect(st().repoPath).toBe(ALPHA);
      expect(shown()).toEqual([]);
      expect(spoken()).toEqual([]);
    },
  );

  it("opens it with no repository on screen", async () => {
    settings.recentRepos = [];
    act(() => st().closeRepo());
    await mount();
    await pressed();
    expect(onClone).toHaveBeenCalledTimes(1);
  });
});

describe("a repository not found here, while a newer request is still being taken", () => {
  const NEWER = link({
    name: "gadgets",
    url: "https://github.com/acme/gadgets",
  });
  /** An older link whose lookup ends without a clone, and then a newer one on its way in. */
  async function looking() {
    settings.recentRepos = [row(WIDGETS), row(SECOND, { repoName: "gadgets" })];
    remotes[WIDGETS] = { origin: origin("other/widgets") };
    remotes[SECOND] = { origin: origin("acme/gadgets") };
    await mount();
    const read = hold(`repo_origin_path ${WIDGETS}`);
    await pressed();
    expect(commands).toContain("repo_origin_path");
    const taken = hold("take_launch_request");
    return { read, taken };
  }
  const offered = () => onClone.mock.calls.map(([{ source }]) => source);

  it.each([null, 12])(
    "opens no dialog, and the newer link lands: pull request %s",
    async (pr) => {
      const { read, taken } = await looking();
      await pressed({ ...NEWER, pr });
      await read();
      expect(onClone).not.toHaveBeenCalled();
      await taken();
      expect(st().repoPath).toBe(SECOND);
      expect(onClone).not.toHaveBeenCalled();
      expect(shown()).toEqual([]);
    },
  );

  it("opens the newer one's alone when neither is here", async () => {
    const { read, taken } = await looking();
    const url = "https://github.com/acme/nowhere";
    await pressed(link({ name: "nowhere", url }));
    await read();
    await taken();
    expect(offered()).toEqual([url]);
    expect(shown()).toEqual([]);
  });

  it("opens it once that take brought nothing", async () => {
    const { read, taken } = await looking();
    act(() => h.emit?.());
    await read();
    expect(onClone).not.toHaveBeenCalled();
    await taken();
    expect(offered()).toEqual([link().url]);
  });

  it("opens it once that one was refused, which is said", async () => {
    const { read, taken } = await looking();
    await pressed({ kind: "linkRefused", reason: "unsupported" });
    await read();
    await taken();
    expect(offered()).toEqual([link().url]);
    expect(shown()).toHaveLength(1);
  });

  it("opens none over a dialog that came meanwhile", async () => {
    const { read, taken } = await looking();
    act(() => h.emit?.());
    await read();
    openDialog();
    await taken();
    expect(onClone).not.toHaveBeenCalled();
    expect(shown()).toEqual([DIALOG_REFUSAL]);
  });
});

describe("a repository found here, while a newer request is still being taken", () => {
  const GADGETS = link({
    name: "gadgets",
    url: "https://github.com/acme/gadgets",
  });
  let resumes: (() => void)[];
  /** Settings is open with unsaved edits, and asks about them at each move away. */
  async function editing() {
    settings.recentRepos = [row(WIDGETS), row(SECOND, { repoName: "gadgets" })];
    remotes[SECOND] = { origin: origin("acme/gadgets") };
    await mount();
    resumes = [];
    act(() => {
      st().openSettings();
      st().setSettingsLeaveGuard((go) => {
        resumes.push(go);
        openDialog(LEAVE_PROMPT_ATTR);
      });
    });
  }
  /** Answers the one question that came, which lets that move go on. */
  async function leave() {
    expect(resumes).toHaveLength(1);
    act(() => {
      for (const el of document.querySelectorAll("body > [data-slot]"))
        el.remove();
      st().setSettingsLeaveGuard(null);
      resumes[0]();
    });
    await flush();
  }
  const CASES: [string, LinkRequest, () => void, object][] = [
    [
      "a pull request",
      link({ pr: 12 }),
      () => undefined,
      { repoPath: WIDGETS, selectedPr: { kind: "remote", id: "12" } },
    ],
    [
      "the open repository",
      link(),
      () => show(WIDGETS),
      { repoPath: WIDGETS, view: "repo" },
    ],
    [
      "another repository",
      link(),
      () => undefined,
      { repoPath: WIDGETS, view: "repo" },
    ],
  ];
  /** The older link's lookup is held, and then the take of a newer one. */
  async function looking(request: LinkRequest, start: () => void) {
    start();
    await editing();
    const read = hold(`repo_origin_path ${WIDGETS}`);
    await pressed(request);
    expect(commands).toContain("repo_origin_path");
    const taken = hold("take_launch_request");
    return { read, taken };
  }

  it.each(CASES)(
    "asks nothing about Settings, and the newer link does: %s",
    async (_n, request, start) => {
      const { read, taken } = await looking(request, start);
      await pressed(GADGETS);
      await read();
      expect(resumes).toEqual([]);
      await taken();
      await leave();
      expect(st()).toMatchObject({ repoPath: SECOND, view: "repo" });
      expect(shown()).toEqual([]);
    },
  );

  it.each(CASES)(
    "asks once that take brought nothing: %s",
    async (_n, request, start, landed) => {
      const { read, taken } = await looking(request, start);
      act(() => h.emit?.());
      await read();
      expect(resumes).toEqual([]);
      await taken();
      await leave();
      expect(st()).toMatchObject(landed);
      expect(shown()).toEqual([]);
    },
  );

  it.each([
    ["lands instead", GADGETS, SECOND],
    ["brought nothing", null, WIDGETS],
  ])(
    "waits for one that comes in only during the warm-up, which %s",
    async (_n, newer, repo) => {
      await editing();
      const warmed = hold(`warm ${WIDGETS}`);
      await pressed();
      const taken = hold("take_launch_request");
      if (newer === null) act(() => h.emit?.());
      else await pressed(newer);
      await warmed();
      expect(resumes).toEqual([]);
      await taken();
      await leave();
      expect(st()).toMatchObject({ repoPath: repo, view: "repo" });
      expect(shown()).toEqual([]);
    },
  );
});

describe("the lookup's time", () => {
  /** Lands a link directly, on a clock the case moves. */
  function start(request: LinkRequest, stillCurrent = () => true) {
    const openRecorded = vi.fn(async () => true);
    const place = reserveRepoOpenOrder();
    void landLink(request, {
      queryClient: client,
      openRecorded,
      onClone,
      place,
      departure: captureDeparture(ALPHA),
      stillCurrent,
      refused: () => null,
    });
    return openRecorded;
  }
  const after = (key: string, ms: number) =>
    h.gates.set(key, new Promise((r) => setTimeout(r, ms)));

  it("covers a git slow to start: a folder check of 3 seconds", async () => {
    vi.useFakeTimers();
    after(`validate_repo ${WIDGETS}`, 3_000);
    const openRecorded = start(link());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(openRecorded).toHaveBeenCalledTimes(1);
    expect(onClone).not.toHaveBeenCalled();
  });

  it("covers it for a pull request too", async () => {
    vi.useFakeTimers();
    after(`validate_repo ${WIDGETS}`, 3_000);
    start(link({ pr: 12 }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(st().selectedPr).toEqual({ kind: "remote", id: "12" });
  });

  it.each([null, 12])(
    "ends after 5 seconds with the Clone dialog (pull request: %s)",
    async (pr) => {
      vi.useFakeTimers();
      after(`validate_repo ${WIDGETS}`, 60_000);
      start(link({ pr }));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(onClone).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onClone).toHaveBeenCalledTimes(1);
    },
  );

  it("ends for good at its first refusal, though the dialog closed since", async () => {
    let asked = 0;
    // Refused as the folder check answers, and never again.
    const openRecorded = start(link(), () => ++asked !== 2);
    await flush();
    expect(asked).toBe(2);
    expect(openRecorded).not.toHaveBeenCalled();
    expect(onClone).not.toHaveBeenCalled();
  });
});

describe("the notice", () => {
  const notices = () =>
    [...document.querySelectorAll("[data-sonner-toast]")].map(
      (el) => el.querySelector("[data-title]")?.textContent,
    );
  const OFF = '"Open with GitHub Desktop" links are turned off in GitDesktop.';

  it("is one for several links, and a plain one keeps no button of the last", async () => {
    render(<Toaster />);
    await mount();
    for (let i = 0; i < 3; i++)
      await pressed({ kind: "linkRefused", reason: "off" });
    await screen.findByRole("button", { name: "Open Settings" });
    expect(notices()).toEqual([OFF]);
    await pressed({ kind: "linkRefused", reason: "unsupported" });
    expect(notices()).toEqual([
      "GitDesktop can't open that link. It opens repositories on github.com and on GitHub servers you're signed in to.",
    ]);
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
    act(() => void toast.dismiss());
  });

  it("opens Settings on its button", async () => {
    render(<Toaster />);
    await mount();
    await pressed({ kind: "linkRefused", reason: "off" });
    fireEvent.click(
      await screen.findByRole("button", { name: "Open Settings" }),
    );
    expect(st()).toMatchObject({
      view: "settings",
      settingsTarget: "general",
      settingsAnchor: "github-links",
    });
  });
});
