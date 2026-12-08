import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { loadAutomations, repoAutomationsFor } from "@/lib/automations/store";
import { maybeCatchUpMissedOpen, maybeFireSync } from "@/lib/automations/sync";
import { type AutomationsConfigV2, repoEntry } from "@/lib/automations/types";
import { useBackgroundPrSync } from "@/lib/automations/useBackgroundPrSync";
import { forgeBackgroundStatuses, forgePrPoll } from "@/lib/git/api";
import { repoIdentity } from "@/lib/git/repo-identity";
import type { BackgroundRepoStatus, PrPollInfo } from "@/lib/git/types";
import {
  __resetWatchForTests,
  dropWatcher,
  noteWatcherPoll,
  type WatchRules,
} from "@/lib/repo-tabs/watch";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { unmockedCommands } from "./setup";

const ui = vi.hoisted(() => ({ repoPath: null as string | null }));
/** Each checkout path's identity; a path missing here answers itself. */
const identities = vi.hoisted(() => new Map<string, string>());

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/automations/store", () => ({
  loadAutomations: vi.fn(),
  repoAutomationsFor: vi.fn(),
}));
vi.mock("@/lib/automations/sync", () => ({
  maybeFireSync: vi.fn(),
  maybeCatchUpMissedOpen: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeBackgroundStatuses: vi.fn(),
  forgePrPoll: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: vi.fn(async (path: string) => identities.get(path) ?? path),
}));
vi.mock("@/lib/stores/ui", () => ({
  useUiStore: { getState: () => ({ repoPath: ui.repoPath }) },
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

const ON = { general: { enabled: true } };
const BOTH: AutomationsConfigV2["repos"][string] = {
  lifecycles: { "pr-sync": ON, "pr-open": ON },
};
const ALL: WatchRules = { prSync: true, prOpen: true };

const openPr: PrPollInfo = {
  number: 7,
  title: "Feature",
  url: "https://github.com/o/r/pull/7",
  state: "OPEN",
  isDraft: false,
  author: "me",
  reviewDecision: "",
  checksState: "",
  checksUnconfirmed: false,
  headSha: "a".repeat(40),
  commentCount: 0,
  lastCommentAuthor: "",
  reviewCount: 0,
  lastReviewAuthor: "",
  lastReviewId: "",
  reviewRequests: [],
  headRefName: "feat",
  baseRefName: "main",
  createdAt: "2026-12-01T00:00:00Z",
};

function recents(...paths: string[]) {
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    hideAi: false,
    reviewDraftPrs: false,
    recentRepos: paths.map((path) => ({
      path,
      name: path,
      lastOpenedAt: "2026-12-01T00:00:00Z",
    })),
  });
}

function automations(config: AutomationsConfigV2) {
  vi.mocked(loadAutomations).mockResolvedValue(config);
}

/** Runs one tick on mount and resolves once it settled. */
async function tick() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { unmount } = renderHook(() => useBackgroundPrSync(), { wrapper });
  await waitFor(() =>
    expect(client.getQueryCache().getAll()[0]?.state.status).toBe("success"),
  );
  unmount();
  client.clear();
}

const polledPaths = () => vi.mocked(forgePrPoll).mock.calls.map(([p]) => p);
const batchPaths = () =>
  vi.mocked(forgeBackgroundStatuses).mock.calls.flatMap(([paths]) => paths);

beforeEach(() => {
  vi.clearAllMocks();
  __resetWatchForTests();
  identities.clear();
  ui.repoPath = null;
  vi.mocked(repoAutomationsFor).mockImplementation(async (config, path) =>
    repoEntry(config, await repoIdentity(path), path),
  );
  vi.mocked(forgeBackgroundStatuses).mockImplementation(async (paths) =>
    paths.map(
      (path): BackgroundRepoStatus => ({
        path,
        provider: "github",
        host: "github.com",
        ready: true,
        login: "me",
      }),
    ),
  );
  vi.mocked(forgePrPoll).mockResolvedValue([openPr]);
});

afterEach(() => __resetWatchForTests());

describe("background PR sync beside hidden-tab watchers", () => {
  it("a covered repository is skipped", async () => {
    identities.set("C:\\Repos\\Demo", "C:\\Repos\\Demo\\.git");
    identities.set("/other", "/other/.git");
    recents("C:\\Repos\\Demo", "/other");
    automations({
      schemaVersion: 2,
      lifecycles: {},
      repos: { "C:\\Repos\\Demo\\.git": BOTH, "/other/.git": BOTH },
    });
    // The watcher keys its poll under another spelling of the same identity.
    noteWatcherPoll("c:/repos/demo/.git", Date.now() - 1_000, ALL);

    await tick();

    expect(polledPaths()).not.toContain("C:\\Repos\\Demo");
    expect(batchPaths()).toEqual(["/other"]);
    expect(polledPaths()).toEqual(["/other"]);
    expect(
      vi.mocked(maybeFireSync).mock.calls.map(([c]) => c.repoPath),
    ).toEqual(["/other"]);
    expect(
      vi.mocked(maybeCatchUpMissedOpen).mock.calls.map(([path]) => path),
    ).toEqual(["/other"]);
  });

  it("a watcher polled 129 s ago still covers its repository", async () => {
    identities.set("/demo", "/demo/.git");
    recents("/demo");
    automations({
      schemaVersion: 2,
      lifecycles: {},
      repos: { "/demo/.git": BOTH },
    });
    noteWatcherPoll("/demo/.git", Date.now() - 129_000, ALL);

    await tick();

    expect(forgeBackgroundStatuses).not.toHaveBeenCalled();
    expect(forgePrPoll).not.toHaveBeenCalled();
    expect(maybeFireSync).not.toHaveBeenCalled();
    expect(maybeCatchUpMissedOpen).not.toHaveBeenCalled();
  });

  it.each([
    ["never polled", () => undefined],
    [
      "polled 131 s ago",
      () => noteWatcherPoll("/demo/.git", Date.now() - 131_000, ALL),
    ],
    [
      "dropped",
      () => {
        noteWatcherPoll("/demo/.git", Date.now() - 1_000, ALL);
        dropWatcher("/demo/.git");
      },
    ],
  ])("a watcher %s leaves the repository polled as before", async (_, seed) => {
    identities.set("/demo", "/demo/.git");
    recents("/demo");
    automations({
      schemaVersion: 2,
      lifecycles: {},
      repos: { "/demo/.git": BOTH },
    });
    seed();

    await tick();

    expect(batchPaths()).toEqual(["/demo"]);
    expect(polledPaths()).toEqual(["/demo"]);
    expect(maybeFireSync).toHaveBeenCalledTimes(1);
    expect(maybeFireSync).toHaveBeenCalledWith(
      expect.objectContaining({ repoPath: "/demo", ref: "7" }),
    );
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledTimes(1);
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledWith(
      "/demo",
      [expect.objectContaining({ ref: "7" })],
      "me",
      false,
    );
  });

  it("a pr-sync rule only sync finds still fires", async () => {
    // A legacy pr-sync rule keyed by the main folder's raw path: the watcher,
    // reading a linked worktree, finds only the global pr-open rule.
    identities.set("/main", "/main/.git");
    recents("/main");
    automations({
      schemaVersion: 2,
      lifecycles: { "pr-open": { actions: ON } },
      repos: { "/main": { lifecycles: { "pr-sync": ON } } },
    });
    noteWatcherPoll("/main/.git", Date.now() - 1_000, {
      prSync: false,
      prOpen: true,
    });

    await tick();

    expect(maybeFireSync).toHaveBeenCalledTimes(1);
    expect(maybeFireSync).toHaveBeenCalledWith(
      expect.objectContaining({ repoPath: "/main", ref: "7" }),
    );
    expect(batchPaths()).toEqual(["/main"]);
    expect(polledPaths()).toEqual(["/main"]);
    expect(maybeCatchUpMissedOpen).not.toHaveBeenCalled();
  });

  it("a pr-open rule the watcher lacks keeps only the catch-up", async () => {
    identities.set("/main", "/main/.git");
    recents("/main");
    automations({
      schemaVersion: 2,
      lifecycles: { "pr-sync": { actions: ON } },
      repos: { "/main": { lifecycles: { "pr-open": ON } } },
    });
    noteWatcherPoll("/main/.git", Date.now() - 1_000, {
      prSync: true,
      prOpen: false,
    });

    await tick();

    expect(polledPaths()).toEqual(["/main"]);
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledTimes(1);
    expect(maybeFireSync).not.toHaveBeenCalled();
  });

  it("the open repository and its worktree stay skipped", async () => {
    identities.set("/open", "/open/.git");
    identities.set("/open-wt", "/open/.git");
    identities.set("/other", "/other/.git");
    ui.repoPath = "/open";
    recents("/open", "/open-wt", "/other");
    automations({
      schemaVersion: 2,
      lifecycles: { "pr-sync": { actions: ON } },
      repos: {},
    });

    await tick();

    expect(batchPaths()).toEqual(["/other"]);
    expect(polledPaths()).toEqual(["/other"]);
    expect(
      vi.mocked(maybeFireSync).mock.calls.map(([c]) => c.repoPath),
    ).toEqual(["/other"]);
  });
});
