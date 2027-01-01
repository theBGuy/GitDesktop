import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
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
import { keptLocalReason } from "@/features/repository/sync-controls-state";
import {
  type PushHoldFacts,
  type PushHoldKind,
  pushHoldKindOf,
  remotePlaceName,
  upstreamRemoteOf,
  usePushBranch,
} from "@/features/repository/use-push-branch";
import { forgeStatus, gitRemotes } from "@/lib/git/api";
import {
  BRANCH_PUSH_ELSEWHERE_MESSAGE,
  beginHeaderDetection,
  endHeaderDetection,
  forgeStatusOptions,
  usePublishRepo,
} from "@/lib/git/queries";
import type { Branch, ForgeStatus } from "@/lib/git/types";
import { OFFLINE_WRITE_REASON } from "@/lib/offline-writes";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The push and publish callees are reached only through their spies:
// publish-hold-routes lets no file but their one hook import them by name.
const pushSpy = vi.hoisted(() => vi.fn());
const publishSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitRemotes: vi.fn(),
  forgeStatus: vi.fn(),
  gitPush: pushSpy,
  forgePublishRepo: publishSpy,
}));

const REPO = "C:/repos/push";
/** Another worktree of REPO's repository, and another repository. */
const SIBLING = "C:/repos/push-wt";
const OTHER = "C:/repos/other";
const IDENTITIES = new Map([
  [REPO, `${REPO}/.git`],
  [SIBLING, `${REPO}/.git`],
  [OTHER, `${OTHER}/.git`],
]);
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => IDENTITIES.get(path),
  repoIdentityStrict: async (path: string) => IDENTITIES.get(path),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

/** `feat`, two commits ahead of origin/feat, its named push routed there. */
const row = (over: Partial<Branch> = {}): Branch => ({
  name: "feat",
  isCurrent: false,
  upstream: "origin/feat",
  lastCommitDate: "2026-12-01T10:00:00Z",
  archived: false,
  upstreamAhead: 2,
  upstreamBehind: 0,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamRemoteRef: "refs/heads/feat",
  keepLocal: false,
  upstreamIsRemoteDefault: false,
  namedPushRemote: "origin",
  namedPushBranch: "feat",
  ...over,
});
/** The same branch under another name, tracking its own. */
const OTHER_ROW: Partial<Branch> = {
  name: "other",
  upstream: "origin/other",
  upstreamRemoteRef: "refs/heads/other",
  namedPushBranch: "other",
};
const UNTRACKED: Partial<Branch> = {
  upstream: null,
  upstreamRemote: null,
  upstreamRemoteRef: null,
};
const ON_FORK: Partial<Branch> = {
  upstream: "fork/feat",
  upstreamRemote: "fork",
  namedPushRemote: "fork",
};

const UNPUBLISHED =
  "This branch isn't on a remote yet. Create a pull request, or publish it from the branch menu.";
const ELSEWHERE =
  "This branch pushes to another name or remote. Push it from the branch menu.";

let queryClient: QueryClient;
let info: ReturnType<typeof vi.spyOn>;
let success: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
let headerTokens: object[];

beforeEach(() => {
  vi.clearAllMocks();
  headerTokens = [];
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  vi.mocked(gitRemotes).mockResolvedValue(["origin", "fork"]);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
  } as ForgeStatus);
  pushSpy.mockResolvedValue(undefined);
  publishSpy.mockImplementation(() => new Promise(() => undefined));
  info = vi.spyOn(toast, "info");
  success = vi.spyOn(toast, "success");
  error = vi.spyOn(toast, "error");
  useUiStore.setState({ repoPath: REPO });
});
afterEach(() => {
  cleanup();
  for (const t of headerTokens) endHeaderDetection(t);
  onlineManager.setOnline(true);
  queryClient.clear();
  vi.restoreAllMocks();
});

const inClient = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

/** One mount of the hook, its remotes, identity and forge reads settled. */
async function mountHook(repo = REPO, own?: { detecting?: () => boolean }) {
  const view = renderHook(() => usePushBranch(repo, own), {
    wrapper: inClient,
  });
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
    expect(
      queryClient.getQueryState(forgeStatusOptions(repo).queryKey)?.status,
    ).not.toBe("pending");
  });
  return view;
}

/** A push that stays in flight until the returned function lands it. */
function pendingPush() {
  let land = (): void => undefined;
  pushSpy.mockImplementation(
    () =>
      new Promise<undefined>((resolve) => {
        land = () => resolve(undefined);
      }),
  );
  return () => land();
}

describe("push", () => {
  it("pushes the branch by name to its live upstream, never publishing", async () => {
    const { result } = await mountHook();
    let landed: boolean | undefined;
    await act(async () => {
      landed = await result.current.push(row());
    });
    expect(landed).toBe(true);
    expect(pushSpy.mock.calls).toEqual([
      [
        REPO,
        false,
        false,
        "feat",
        "origin",
        undefined,
        { creates: false, expectedBranch: undefined, expectedHead: undefined },
      ],
    ]);
    expect(success.mock.calls).toEqual([["Pushed feat to origin/feat"]]);
  });

  it("titles the success toast with `done`, given the upstream's remote", async () => {
    const { result } = await mountHook();
    await act(async () => {
      await result.current.push(row(ON_FORK), {
        done: (remote) => `Sent 2 commits to ${remote}`,
      });
    });
    expect(pushSpy.mock.calls[0][4]).toBe("fork");
    expect(success.mock.calls).toEqual([["Sent 2 commits to fork"]]);
  });

  it("names its repository when the user left it while the push ran", async () => {
    const land = pendingPush();
    const { result } = await mountHook();
    let pushed: Promise<boolean> | undefined;
    act(() => {
      pushed = result.current.push(row(), { done: () => "Pushed" });
    });
    await waitFor(() => expect(pushSpy).toHaveBeenCalledTimes(1));
    act(() => useUiStore.setState({ repoPath: OTHER }));
    await act(async () => {
      land();
      await pushed;
    });
    expect(success.mock.calls).toEqual([["Pushed in push"]]);
  });

  it("starts nothing once another repository is open", async () => {
    const { result } = await mountHook();
    act(() => useUiStore.setState({ repoPath: OTHER }));
    let landed: boolean | undefined;
    await act(async () => {
      landed = await result.current.push(row());
    });
    expect(landed).toBe(false);
    expect(pushSpy).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([
      [
        "You switched repositories before the push started — nothing was pushed in push.",
      ],
    ]);
  });

  it("reports a failed push and resolves false", async () => {
    pushSpy.mockRejectedValue(new Error("remote rejected"));
    const { result } = await mountHook();
    let landed: boolean | undefined;
    await act(async () => {
      landed = await result.current.push(row(), { done: () => "Pushed" });
    });
    expect(landed).toBe(false);
    expect(success).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("a branch behind its upstream is not pushed", async () => {
    const { result } = await mountHook();
    let landed: boolean | undefined;
    await act(async () => {
      landed = await result.current.push(row({ upstreamBehind: 2 }));
    });
    expect(pushSpy).not.toHaveBeenCalled();
    expect(landed).toBe(false);
    expect(info.mock.calls).toEqual([
      ["GitHub has 2 commits this session doesn't have."],
    ]);
  });

  for (const [what, over, sentence] of [
    ["without an upstream", UNTRACKED, UNPUBLISHED],
    ["whose upstream is gone", { upstreamGone: true }, UNPUBLISHED],
    ["marked Keep local", { keepLocal: true }, keptLocalReason("feat", "push")],
    ["routed to another remote", { namedPushRemote: "fork" }, ELSEWHERE],
  ] as const) {
    it(`a branch ${what} is not pushed`, async () => {
      const { result } = await mountHook();
      await act(async () => {
        await result.current.push(row(over));
      });
      expect(pushSpy).not.toHaveBeenCalled();
      expect(info.mock.calls).toEqual([[sentence]]);
    });
  }
});

describe("holdOf", () => {
  it("a push started by another mount holds this one", async () => {
    const land = pendingPush();
    const { result } = await mountHook();
    const other = await mountHook();
    expect(result.current.holdOf(row())).toBeNull();
    let pushed: Promise<boolean> | undefined;
    act(() => {
      pushed = other.result.current.push(row(OTHER_ROW), {
        done: () => "Pushed",
      });
    });
    await waitFor(() =>
      expect(result.current.holdOf(row())).toBe("A push is running."),
    );
    await act(async () => {
      land();
      await pushed;
    });
    await waitFor(() => expect(result.current.holdOf(row())).toBeNull());
  });

  it("another worktree's push holds only the branch it sends", async () => {
    pendingPush();
    const { result } = await mountHook();
    const sibling = await mountHook(SIBLING);
    act(() => useUiStore.setState({ repoPath: SIBLING }));
    act(() => {
      void sibling.result.current.push(row());
    });
    await waitFor(() =>
      expect(result.current.holdOf(row())).toBe(BRANCH_PUSH_ELSEWHERE_MESSAGE),
    );
    expect(result.current.holdOf(row(OTHER_ROW))).toBeNull();
  });

  it("holds while the repository is being published", async () => {
    const { result } = await mountHook();
    const publisher = renderHook(() => usePublishRepo(SIBLING), {
      wrapper: inClient,
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    act(() => {
      void publisher.result.current.mutateAsync({
        provider: "github",
        name: "push",
        isPrivate: true,
        description: "",
        homepage: "",
        topics: [],
      });
    });
    await waitFor(() =>
      expect(result.current.holdOf(row())).toBe("A publish is running."),
    );
  });

  it("holds while a check that ends in a push runs, here or in the sync bar", async () => {
    let checking = true;
    const { result } = await mountHook(REPO, { detecting: () => checking });
    expect(result.current.holdOf(row())).toBe("A push is running.");
    checking = false;
    expect(result.current.holdOf(row())).toBeNull();
    act(() => {
      headerTokens.push(beginHeaderDetection(REPO, "main"));
    });
    expect(result.current.holdOf(row())).toBe("A push is running.");
  });

  it("holds offline and lets go when the connection returns", async () => {
    const { result } = await mountHook();
    act(() => onlineManager.setOnline(false));
    expect(result.current.holdOf(row())).toBe(OFFLINE_WRITE_REASON);
    act(() => onlineManager.setOnline(true));
    expect(result.current.holdOf(row())).toBeNull();
  });

  for (const [what, status, over, sentence] of [
    [
      "the host by its name for origin",
      "gitlab",
      { upstreamBehind: 1 },
      "GitLab has 1 commit this session doesn't have.",
    ],
    [
      "another remote by its own name",
      "github",
      { ...ON_FORK, upstreamBehind: 2 },
      "fork has 2 commits this session doesn't have.",
    ],
    [
      "origin by its own name on a host nobody knows",
      null,
      { upstreamBehind: 2 },
      "origin has 2 commits this session doesn't have.",
    ],
    [
      "origin by its own name after the status failed",
      "failed",
      { upstreamBehind: 2 },
      "origin has 2 commits this session doesn't have.",
    ],
  ] as const) {
    it(`calls ${what}`, async () => {
      if (status === "failed")
        vi.mocked(forgeStatus).mockRejectedValue(new Error("no network"));
      else
        vi.mocked(forgeStatus).mockResolvedValue({
          provider: status,
        } as ForgeStatus);
      const { result } = await mountHook();
      expect(result.current.holdOf(row(over))).toBe(sentence);
    });
  }
});

const FREE: PushHoldFacts = {
  publishing: false,
  pushing: false,
  offline: false,
  remotes: ["origin", "fork"],
};

describe("pushHoldKindOf", () => {
  it("answers by the first hold that stands", () => {
    // Every hold at once, then each taken away in the order they rank.
    const all = { publishing: true, pushing: true, offline: true };
    const steps: [Partial<Branch>, Partial<PushHoldFacts>, PushHoldKind][] = [
      [{ ...UNTRACKED, keepLocal: true }, all, "keptLocal"],
      [UNTRACKED, all, "publishing"],
      [UNTRACKED, { ...all, publishing: false }, "pushing"],
      [UNTRACKED, { offline: true }, "offline"],
      [{ ...UNTRACKED, upstreamBehind: 1 }, {}, "unpublished"],
      [{ namedPushRemote: "fork", upstreamBehind: 1 }, {}, "elsewhere"],
      [{ upstreamBehind: 1 }, {}, "behind"],
    ];
    for (const [over, live, kind] of steps)
      expect(pushHoldKindOf(row(over), { ...FREE, ...live })).toBe(kind);
    expect(pushHoldKindOf(row(), FREE)).toBeNull();
  });

  for (const [what, over, live, kind] of [
    ["ahead and behind", { upstreamBehind: 3 }, {}, "behind"],
    ["level with its upstream", { upstreamAhead: 0 }, {}, null],
    ["tracking a local branch", { upstreamRemote: "." }, {}, "unpublished"],
    [
      "tracking a remote that was removed",
      {},
      { remotes: ["fork"] },
      "unpublished",
    ],
    ["while the remotes aren't read", {}, { remotes: undefined }, null],
    [
      "tracking another name",
      {
        upstream: "origin/old",
        upstreamRemoteRef: "refs/heads/old",
        namedPushBranch: "old",
      },
      {},
      "elsewhere",
    ],
    [
      "tracking a pull request's ref, with its routing unread",
      {
        upstreamRemoteRef: "refs/pull/7/head",
        namedPushRemote: null,
        namedPushBranch: null,
      },
      {},
      "elsewhere",
    ],
    [
      "whose push the backend refuses",
      { namedPushRemote: null, namedPushBranch: null, namedPushRefused: true },
      {},
      "elsewhere",
    ],
    [
      "whose routing isn't known",
      { namedPushRemote: undefined, namedPushBranch: undefined },
      {},
      null,
    ],
  ] as const)
    it(`a branch ${what}: ${kind ?? "no hold"}`, () => {
      expect(
        pushHoldKindOf(row(over as Partial<Branch>), {
          ...FREE,
          ...(live as Partial<PushHoldFacts>),
        }),
      ).toBe(kind);
    });
});

describe("upstreamRemoteOf", () => {
  it("is the live upstream's remote, else null", () => {
    expect(upstreamRemoteOf(row())).toBe("origin");
    expect(upstreamRemoteOf(row(ON_FORK))).toBe("fork");
    expect(upstreamRemoteOf(row(UNTRACKED))).toBeNull();
    expect(upstreamRemoteOf(row({ upstreamGone: true }))).toBeNull();
    expect(upstreamRemoteOf(row({ upstreamRemote: "." }))).toBeNull();
  });
});

describe("remotePlaceName", () => {
  it("origin is called by the provider the status identified", () => {
    expect(remotePlaceName("origin", { provider: "github" })).toBe("GitHub");
    expect(remotePlaceName("origin", { provider: "gitlab" })).toBe("GitLab");
    expect(remotePlaceName("origin", { provider: "bitbucket" })).toBe(
      "Bitbucket",
    );
  });

  it("another remote is called by its name", () => {
    expect(remotePlaceName("fork", { provider: "github" })).toBe("fork");
  });

  it("a status still read says origin", () => {
    expect(remotePlaceName("origin", undefined)).toBe("origin");
    expect(remotePlaceName("origin", null)).toBe("origin");
  });

  it("a host nobody knows says origin", () => {
    expect(remotePlaceName("origin", { provider: null })).toBe("origin");
  });
});
