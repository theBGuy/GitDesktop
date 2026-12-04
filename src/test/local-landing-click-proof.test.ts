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
import { resolveAtClick } from "@/lib/local-landing/click-proof";
import type { LocalLandingTarget, LocalMatch } from "@/lib/local-landing/match";
import type { LocalLanding } from "@/lib/local-landing/resolve";
import type { RecentRepo } from "@/lib/settings/api";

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
});

/** Starts an open and records when it settles. */
function start() {
  const state: { result?: LocalLanding; at?: number } = {};
  const t0 = Date.now();
  void resolveAtClick(queryClient, PR, [FORK_MATCH], {
    preferWorktree: true,
    superseded: () => false,
    recheck: false,
    navPath: (p) => p,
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

  it("nothing provable takes the browser", async () => {
    headInWorktree();
    status.mockImplementation(() => never());
    const state = start();
    await vi.advanceTimersByTimeAsync(1600);
    expect(state.result).toEqual({ kind: "browser", reason: "unproven" });
  });
});
