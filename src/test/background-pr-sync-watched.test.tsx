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
/** An override cell that differs from the global `{ actions: ON }`. */
const SECURITY = {
  general: { enabled: false },
  security: { enabled: true },
};
const GENERAL = {
  general: { enabled: true },
  security: { enabled: false },
};
const BOTH_MODES = {
  general: { enabled: true },
  security: { enabled: true },
};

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
    identities.set("C:\\Repos\\Demo-wt", "C:\\Repos\\Demo\\.git");
    identities.set("/other", "/other/.git");
    recents("C:\\Repos\\Demo", "/other");
    automations({
      schemaVersion: 2,
      lifecycles: {},
      repos: { "C:\\Repos\\Demo\\.git": BOTH, "/other/.git": BOTH },
    });
    // The watcher keys its poll under another spelling of the same identity and
    // reads a linked worktree; the identity-keyed entry is the row's own.
    noteWatcherPoll(
      "c:/repos/demo/.git",
      Date.now() - 1_000,
      ALL,
      "C:\\Repos\\Demo-wt",
    );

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
    noteWatcherPoll("/demo/.git", Date.now() - 129_000, ALL, "/demo");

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
      () => noteWatcherPoll("/demo/.git", Date.now() - 131_000, ALL, "/demo"),
    ],
    [
      "dropped",
      () => {
        noteWatcherPoll("/demo/.git", Date.now() - 1_000, ALL, "/demo");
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

  it("on the row's own entry, a pr-sync rule the watcher's lookup missed still fires", async () => {
    // The watcher reads the main folder, whose legacy path-keyed entry is the
    // row's own, but its lookup (an older config read) found only pr-open.
    identities.set("/main", "/main/.git");
    recents("/main");
    automations({
      schemaVersion: 2,
      lifecycles: { "pr-open": { actions: ON } },
      repos: { "/main": { lifecycles: { "pr-sync": ON } } },
    });
    noteWatcherPoll(
      "/main/.git",
      Date.now() - 1_000,
      { prSync: false, prOpen: true },
      "/main",
    );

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
    noteWatcherPoll(
      "/main/.git",
      Date.now() - 1_000,
      { prSync: true, prOpen: false },
      "/main",
    );

    await tick();

    expect(polledPaths()).toEqual(["/main"]);
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledTimes(1);
    expect(maybeFireSync).not.toHaveBeenCalled();
  });

  it("a watcher on the row's own legacy entry masks the row", async () => {
    identities.set("/main", "/main/.git");
    recents("/main");
    automations({ schemaVersion: 2, lifecycles: {}, repos: { "/main": BOTH } });
    noteWatcherPoll("/main/.git", Date.now() - 1_000, ALL, "/main");

    await tick();

    expect(forgeBackgroundStatuses).not.toHaveBeenCalled();
    expect(forgePrPoll).not.toHaveBeenCalled();
    expect(maybeFireSync).not.toHaveBeenCalled();
    expect(maybeCatchUpMissedOpen).not.toHaveBeenCalled();
  });

  it("a watcher whose folder resolves to another entry leaves the row both lifecycles", async () => {
    // The main folder's legacy override differs from the global rules; the
    // watcher reads a linked worktree, which resolves to no entry at all.
    identities.set("/main", "/main/.git");
    identities.set("/main-wt", "/main/.git");
    recents("/main");
    automations({
      schemaVersion: 2,
      lifecycles: { "pr-sync": { actions: ON }, "pr-open": { actions: ON } },
      repos: {
        "/main": { lifecycles: { "pr-sync": SECURITY, "pr-open": SECURITY } },
      },
    });
    noteWatcherPoll("/main/.git", Date.now() - 1_000, ALL, "/main-wt");

    await tick();

    expect(batchPaths()).toEqual(["/main"]);
    expect(polledPaths()).toEqual(["/main"]);
    expect(maybeFireSync).toHaveBeenCalledTimes(1);
    expect(maybeFireSync).toHaveBeenCalledWith(
      expect.objectContaining({ repoPath: "/main", ref: "7" }),
    );
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledTimes(1);
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledWith(
      "/main",
      [expect.objectContaining({ ref: "7" })],
      "me",
      false,
    );
  });

  it("a worktree with a legacy override of its own leaves the row both lifecycles", async () => {
    // Both folders resolve one identity that keys nothing; each carries a
    // different legacy override, and the global rules differ from both.
    identities.set("/main", "/main/.git");
    identities.set("/main-wt", "/main/.git");
    recents("/main");
    automations({
      schemaVersion: 2,
      lifecycles: {
        "pr-sync": { actions: BOTH_MODES },
        "pr-open": { actions: BOTH_MODES },
      },
      repos: {
        "/main": { lifecycles: { "pr-sync": SECURITY, "pr-open": SECURITY } },
        "/main-wt": { lifecycles: { "pr-sync": GENERAL, "pr-open": GENERAL } },
      },
    });
    noteWatcherPoll("/main/.git", Date.now() - 1_000, ALL, "/main-wt");

    await tick();

    expect(batchPaths()).toEqual(["/main"]);
    expect(polledPaths()).toEqual(["/main"]);
    expect(maybeFireSync).toHaveBeenCalledTimes(1);
    expect(maybeFireSync).toHaveBeenCalledWith(
      expect.objectContaining({ repoPath: "/main", ref: "7" }),
    );
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledTimes(1);
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledWith(
      "/main",
      [expect.objectContaining({ ref: "7" })],
      "me",
      false,
    );
  });

  it("a worktree whose identity git spells differently leaves the row both lifecycles", async () => {
    // The row's override is keyed under the main folder's spelling of the
    // identity; the worktree resolves another spelling, which keys nothing.
    identities.set("C:\\Repos\\Demo", "C:\\Repos\\Demo\\.git");
    identities.set("C:\\Repos\\Demo-wt", "c:/repos/demo/.git");
    recents("C:\\Repos\\Demo");
    automations({
      schemaVersion: 2,
      lifecycles: { "pr-sync": { actions: ON }, "pr-open": { actions: ON } },
      repos: {
        "C:\\Repos\\Demo\\.git": {
          lifecycles: { "pr-sync": SECURITY, "pr-open": SECURITY },
        },
      },
    });
    noteWatcherPoll(
      "c:/repos/demo/.git",
      Date.now() - 1_000,
      ALL,
      "C:\\Repos\\Demo-wt",
    );

    await tick();

    expect(batchPaths()).toEqual(["C:\\Repos\\Demo"]);
    expect(polledPaths()).toEqual(["C:\\Repos\\Demo"]);
    expect(maybeFireSync).toHaveBeenCalledTimes(1);
    expect(maybeFireSync).toHaveBeenCalledWith(
      expect.objectContaining({ repoPath: "C:\\Repos\\Demo", ref: "7" }),
    );
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledTimes(1);
    expect(maybeCatchUpMissedOpen).toHaveBeenCalledWith(
      "C:\\Repos\\Demo",
      [expect.objectContaining({ ref: "7" })],
      "me",
      false,
    );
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
