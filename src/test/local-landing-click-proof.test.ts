import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgePrHeadRef,
  forgeStatus,
  gitRemotes,
  repoOriginPath,
  validateRepo,
} from "@/lib/git/api";
import type { ForgeStatus, PrHeadRef, RepoOrigin } from "@/lib/git/types";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import {
  type ClickOpenOptions,
  freshOpenKind,
  resolveAtClick,
} from "@/lib/local-landing/click-proof";
import type { LocalLandingTarget, LocalMatch } from "@/lib/local-landing/match";
import type { OpenKind } from "@/lib/local-landing/open-kind";
import type { LocalLanding } from "@/lib/local-landing/resolve";
import type { RecentRepo } from "@/lib/settings/api";

const h = vi.hoisted(() => ({ isWindows: true, isMac: false }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return h.isWindows;
  },
  get isMac() {
    return h.isMac;
  },
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: vi.fn(),
  repoOriginPath: vi.fn(),
  forgePrHeadRef: vi.fn(),
  forgeStatus: vi.fn(),
  gitRemotes: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));

const validate = vi.mocked(validateRepo);
const origin = vi.mocked(repoOriginPath);
const headRef = vi.mocked(forgePrHeadRef);
const status = vi.mocked(forgeStatus);
const remotes = vi.mocked(gitRemotes);
const worktrees = vi.mocked(listUserWorktrees);

const PR: LocalLandingTarget = {
  provider: "github",
  host: "github.com",
  authority: "github.com",
  repoOwner: "acme",
  repoName: "widgets",
  repoFullName: "acme/widgets",
  number: 12,
  isPullRequest: true,
};
const FORK: RecentRepo = {
  path: "C:/fork",
  name: "fork",
  lastOpenedAt: "2026-01-01T00:00:00Z",
  host: "github.com",
  owner: "me",
  repoName: "widgets",
  isFork: true,
  forkParent: "acme/widgets",
};
const FORK_MATCH: LocalMatch = { recent: FORK, side: "upstream" };
const FORK_ORIGIN: RepoOrigin = {
  host: "github.com",
  authority: "github.com",
  path: "me/widgets",
  provider: "github",
};
/** The fork clone's lens inputs: signed in to GitHub. */
const SIGNED_IN = {
  provider: "github",
  authenticated: true,
} as unknown as ForgeStatus;
const WT = "C:/fork-wt";

const tree = (path: string, branch: string, isMain = false): UserWorktree => ({
  path,
  branch,
  head: "",
  isMain,
  isDetached: branch === "",
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
});
const never = <T>() => new Promise<T>(() => undefined);
const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
/** The worktree holding the PR's head, provable as the fork's own branch. */
function headInWorktree() {
  worktrees.mockResolvedValue([
    tree("C:/fork", "main", true),
    tree(WT, "feat"),
  ]);
  headRef.mockResolvedValue({
    headRefName: "feat",
    headRepoFullName: "me/widgets",
  });
}

let queryClient: QueryClient;

beforeEach(() => {
  vi.useFakeTimers();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  validate.mockReset().mockImplementation(async (p) => ({
    root: p,
    name: p.split("/").at(-1) ?? p,
  }));
  origin
    .mockReset()
    .mockImplementation(async (_p, remote) =>
      remote === "upstream"
        ? { ...FORK_ORIGIN, path: "acme/widgets" }
        : FORK_ORIGIN,
    );
  headRef.mockReset().mockResolvedValue(null as unknown as PrHeadRef);
  worktrees.mockReset().mockResolvedValue([]);
  status.mockReset().mockResolvedValue(SIGNED_IN);
  remotes.mockReset().mockResolvedValue(["origin", "upstream"]);
});

afterEach(() => {
  vi.useRealTimers();
  h.isWindows = true;
  h.isMac = false;
});

/** Starts an open and records when it settles. */
function start(opts: Partial<ClickOpenOptions> = {}) {
  const state: { result?: LocalLanding; at?: number } = {};
  const t0 = Date.now();
  void resolveAtClick(queryClient, PR, [FORK_MATCH], {
    preferWorktree: true,
    superseded: () => false,
    recheck: false,
    navPath: (p) => p,
    ...opts,
  }).then((r) => {
    state.result = r;
    state.at = Date.now() - t0;
  });
  return state;
}

/** A forge status cached two minutes ago: past its 60 s staleTime. */
function cacheStaleStatus(path: string) {
  queryClient.setQueryData(["repo", path, "forge-status"], SIGNED_IN);
  vi.setSystemTime(Date.now() + 120_000);
}

const landed = (path: string, name: string) => ({
  kind: "local",
  path,
  name,
  side: "upstream",
});

describe("resolveAtClick: an upstream-side landing's lens", () => {
  it("a head ref answering after the deadline, the status cached: lands in the main workspace", async () => {
    worktrees.mockResolvedValue([
      tree("C:/fork", "main", true),
      tree(WT, "feat"),
    ]);
    headRef.mockImplementation(() =>
      after(2000, { headRefName: "feat", headRepoFullName: "me/widgets" }),
    );
    cacheStaleStatus("C:/fork");
    status.mockImplementation(() => never());
    const state = start();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual(landed("C:/fork", "fork"));
    expect(status).not.toHaveBeenCalled();
  });

  it("a stale but cached status lands without a refetch on the critical path", async () => {
    cacheStaleStatus("C:/fork");
    status.mockImplementation(() => never());
    const state = start();
    await vi.advanceTimersByTimeAsync(10);
    expect(state.result).toEqual(landed("C:/fork", "fork"));
    expect(status).not.toHaveBeenCalled();
  });

  it("a cold status read started at the click lands when it answers inside the budget", async () => {
    // The folder check takes 1 s and the status 0.8 s: only reads that ran
    // beside the resolver fit.
    validate.mockImplementation((p) => after(1000, { root: p, name: "fork" }));
    status.mockImplementation(() => after(800, SIGNED_IN));
    const state = start();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual(landed("C:/fork", "fork"));
    expect(state.at).toBe(1000);
  });

  it("a worktree's status read starts once it validated, ahead of its proof", async () => {
    headInWorktree();
    headRef.mockImplementation(() =>
      after(300, { headRefName: "feat", headRepoFullName: "me/widgets" }),
    );
    // The worktree's own proof takes 0.6 s and its status 0.8 s.
    origin.mockImplementation((p, remote) => {
      const answer =
        remote === "upstream"
          ? { ...FORK_ORIGIN, path: "acme/widgets" }
          : FORK_ORIGIN;
      return p === WT ? after(600, answer) : Promise.resolve(answer);
    });
    status.mockImplementation((p) =>
      p === WT ? after(800, SIGNED_IN) : Promise.resolve(SIGNED_IN),
    );
    const state = start();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual(landed(WT, "fork-wt"));
  });

  it("a moved landing whose status read times out lands in the proven checkout", async () => {
    headInWorktree();
    status.mockImplementation((p) =>
      p === WT ? never() : Promise.resolve(SIGNED_IN),
    );
    const state = start();
    await vi.advanceTimersByTimeAsync(1600);
    expect(status).toHaveBeenCalledWith(WT);
    expect(state.result).toEqual(landed("C:/fork", "fork"));
  });

  it.each([
    {
      host: "Linux",
      isWindows: false,
      isMac: false,
      what: "another checkout",
      result: landed("C:/fork", "fork"),
    },
    {
      host: "macOS",
      isWindows: false,
      isMac: true,
      what: "another checkout",
      result: landed("C:/fork", "fork"),
    },
    {
      host: "Windows",
      isWindows: true,
      isMac: false,
      what: "the proven one",
      result: { kind: "browser", reason: "unproven" },
    },
  ])(
    "a landing that differs from the match in letter case alone is $what on $host",
    async ({ isWindows, isMac, result }) => {
      Object.assign(h, { isWindows, isMac });
      headInWorktree();
      validate.mockImplementation(async (p) =>
        p === WT
          ? { root: "C:/Fork", name: "Fork" }
          : { root: p, name: p.split("/").at(-1) ?? p },
      );
      status.mockImplementation((p) =>
        p === "C:/fork" ? Promise.resolve(SIGNED_IN) : never(),
      );
      const state = start();
      await vi.advanceTimersByTimeAsync(1600);
      expect(state.result).toEqual(result);
    },
  );

  it("nothing provable takes the browser", async () => {
    headInWorktree();
    status.mockImplementation(() => never());
    const state = start();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual({ kind: "browser", reason: "unproven" });
  });
});

describe("freshOpenKind: two fork clones", () => {
  const STALLED: LocalMatch = {
    recent: { ...FORK, path: "C:/fork-a", name: "fork-a" },
    side: "upstream",
  };
  const ANSWERING: LocalMatch = {
    recent: { ...FORK, path: "C:/fork-b", name: "fork-b" },
    side: "upstream",
  };
  const ELSEWHERE = { ...FORK_ORIGIN, path: "other/widgets" };

  /** Runs the kind over both forks and records when it settles. */
  function kindOf() {
    const state: { kind?: OpenKind; landed?: string | null; at?: number } = {};
    const t0 = Date.now();
    void freshOpenKind(queryClient, PR, [STALLED, ANSWERING], t0 + 1500).then(
      (k) => {
        state.kind = k.kind;
        state.landed = k.landed?.recent.path ?? null;
        state.at = Date.now() - t0;
      },
    );
    return state;
  }

  /** fork-a's reads never settle; fork-b is the fork whose upstream is the target. */
  function stalledFirst() {
    origin.mockImplementation((p, remote) => {
      if (p === "C:/fork-a") return never();
      return after(
        100,
        remote === "upstream"
          ? { ...FORK_ORIGIN, path: "acme/widgets" }
          : FORK_ORIGIN,
      );
    });
  }

  it("L3: one fresh answer that lands decides at once, beside a stalled read", async () => {
    stalledFirst();
    const state = kindOf();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state).toEqual({ kind: "local", landed: "C:/fork-b", at: 100 });
  });

  it("L3: a cannot-land kind waits on every answer", async () => {
    origin.mockImplementation((p) =>
      after(p === "C:/fork-a" ? 300 : 100, ELSEWHERE),
    );
    const state = kindOf();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state).toEqual({
      kind: "upstream-elsewhere",
      landed: null,
      at: 300,
    });
  });

  it("a failed read decides nothing: a later answer that lands still names its fork", async () => {
    origin.mockImplementation((p) =>
      p === "C:/fork-a"
        ? new Promise((_, reject) =>
            setTimeout(() => reject(new Error("no remote")), 20),
          )
        : after(100, { ...FORK_ORIGIN, path: "acme/widgets" }),
    );
    const state = kindOf();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state).toEqual({ kind: "local", landed: "C:/fork-b", at: 100 });
  });

  it("reads that all fail settle once the last one has, on the aggregate kind", async () => {
    origin.mockImplementation(
      (p) =>
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("no remote")),
            p === "C:/fork-a" ? 20 : 100,
          ),
        ),
    );
    const state = kindOf();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state).toEqual({ kind: "local", landed: null, at: 100 });
  });

  it("L1: a re-check that lands the second fork lands there, though the first stalls", async () => {
    stalledFirst();
    const state: { result?: LocalLanding } = {};
    void resolveAtClick(queryClient, PR, [STALLED, ANSWERING], {
      preferWorktree: true,
      superseded: () => false,
      recheck: true,
      navPath: (p) => p,
    }).then((r) => {
      state.result = r;
    });
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual(landed("C:/fork-b", "fork-b"));
  });
});

describe("resolveAtClick: a throwing re-check", () => {
  it("L3: a throw in the zero-fork kind resolves to the browser, never rejects", async () => {
    const throwing = {
      ...PR,
      get isPullRequest(): boolean {
        throw new Error("boom");
      },
    };
    await expect(
      resolveAtClick(queryClient, throwing, [], {
        preferWorktree: true,
        superseded: () => false,
        recheck: true,
        navPath: (p) => p,
      }),
    ).resolves.toEqual({ kind: "browser", reason: "unproven" });
  });
});

describe("resolveAtClick: what a caller may add", () => {
  it("the checkout on screen stays, once its own lens holds", async () => {
    worktrees.mockResolvedValue([
      tree("C:/fork", "main", true),
      tree(WT, "wip"),
    ]);
    const state = start({ openPath: WT });
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual(landed(WT, "fork-wt"));
    expect(status).toHaveBeenCalledWith(WT);
  });

  it("the proven match is named even when no lens lets the open land", async () => {
    remotes.mockResolvedValue(["origin"]);
    const onProven = vi.fn();
    const state = start({ onProven });
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual({ kind: "browser", reason: "unproven" });
    expect(onProven.mock.calls).toEqual([[FORK_MATCH]]);
  });

  it("no match is named when nothing proves", async () => {
    origin.mockResolvedValue({ ...FORK_ORIGIN, path: "other/widgets" });
    const onProven = vi.fn();
    const state = start({ onProven });
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual({ kind: "browser", reason: "unproven" });
    expect(onProven).not.toHaveBeenCalled();
  });

  it("a wider budget covers the folder check and the lens alike", async () => {
    validate.mockImplementation((p) => after(2000, { root: p, name: "fork" }));
    status.mockImplementation(() => after(4000, SIGNED_IN));
    const standard = start();
    const wide = start({ budgetMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(standard).toEqual({
      result: { kind: "browser", reason: "unproven" },
      at: 1500,
    });
    expect(wide).toEqual({ result: landed("C:/fork", "fork"), at: 4000 });
  });
});
