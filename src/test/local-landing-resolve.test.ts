import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgePrHeadRef, repoOriginPath, validateRepo } from "@/lib/git/api";
import type { PrHeadRef, RepoInfo, RepoOrigin } from "@/lib/git/types";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import {
  type LocalLandingTarget,
  type LocalMatch,
  type LocalResolveTarget,
  openableMatches,
} from "@/lib/local-landing/match";
import {
  clonedOrigin,
  LOCAL_LANDING_BUDGET_MS,
  type LocalLanding,
  remoteStillNames,
  resolveLocalLanding,
} from "@/lib/local-landing/resolve";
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
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));

const validate = vi.mocked(validateRepo);
const origin = vi.mocked(repoOriginPath);
const headRef = vi.mocked(forgePrHeadRef);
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
const ISSUE: LocalLandingTarget = { ...PR, isPullRequest: false };
/** The repository alone, with no item to number. */
const REPO: LocalResolveTarget = { ...PR, number: null, isPullRequest: false };

const PROVEN_ORIGIN: RepoOrigin = {
  host: "github.com",
  authority: "github.com",
  path: "acme/widgets",
  provider: "github",
};

const recent = (path: string, extra: Partial<RecentRepo> = {}): RecentRepo => ({
  path,
  name: path.split("/").at(-1) ?? path,
  lastOpenedAt: "2026-01-01T00:00:00Z",
  host: "github.com",
  owner: "acme",
  repoName: "widgets",
  ...extra,
});

const tree = (path: string, branch: string, isMain = false): UserWorktree => ({
  path,
  branch,
  // The resolver never reads the head sha.
  head: "",
  isMain,
  isDetached: branch === "",
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
});

/** validate_repo's canonical spelling of a path, so a landing that went through
 *  it is distinguishable from one that kept the recents path. */
const canonical = (path: string): RepoInfo => ({
  root: path.replace(/\//g, "\\"),
  name: `${path.split("/").at(-1)}-validated`,
});

const never = <T>() => new Promise<T>(() => undefined);

/** A bare recent is an origin-side match, the shape every pre-fork case used. */
type Candidate = RecentRepo | LocalMatch;
const asMatches = (candidates: readonly Candidate[]): LocalMatch[] =>
  candidates.map((c) => ("recent" in c ? c : { recent: c, side: "origin" }));

/** Every IPC answers at once: each path validates, every origin proves, no
 *  linked worktrees, no head. Cases override what they exercise. */
beforeEach(() => {
  vi.useFakeTimers();
  validate.mockReset().mockImplementation(async (p) => canonical(p));
  origin.mockReset().mockResolvedValue(PROVEN_ORIGIN);
  headRef.mockReset().mockResolvedValue(null as unknown as PrHeadRef);
  worktrees.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  h.isWindows = true;
  h.isMac = false;
});

interface StartOptions {
  preferWorktree?: boolean;
  superseded?: () => boolean;
  openPath?: string | null;
}

/** Starts a resolve and records when it settles, so a case can step the clock
 *  and read whether it has answered yet. */
function start(
  target: LocalResolveTarget,
  candidates: readonly Candidate[],
  opts: StartOptions = {},
) {
  const state: { result?: LocalLanding; rejected?: unknown } = {};
  resolveLocalLanding(target, asMatches(candidates), {
    preferWorktree: opts.preferWorktree ?? true,
    superseded: opts.superseded ?? (() => false),
    openPath: opts.openPath,
  }).then(
    (r) => {
      state.result = r;
    },
    (e: unknown) => {
      state.rejected = e;
    },
  );
  return state;
}

async function settle(
  target: LocalResolveTarget,
  candidates: readonly Candidate[],
  opts: StartOptions = {},
) {
  const state = start(target, candidates, opts);
  await vi.advanceTimersByTimeAsync(LOCAL_LANDING_BUDGET_MS);
  expect(state.rejected).toBeUndefined();
  return state.result;
}

const ipcCalls = () =>
  validate.mock.calls.length +
  origin.mock.calls.length +
  headRef.mock.calls.length +
  worktrees.mock.calls.length;

describe("resolveLocalLanding", () => {
  it("R1: no candidates opens the browser without an IPC", async () => {
    expect(await settle(PR, [])).toEqual({
      kind: "browser",
      reason: "no-candidate",
    });
    expect(ipcCalls()).toBe(0);
  });

  it("R2: a first folder check that never settles ends at the budget", async () => {
    validate.mockImplementation(() => never());
    const state = start(PR, [recent("C:/a")]);
    await vi.advanceTimersByTimeAsync(LOCAL_LANDING_BUDGET_MS - 1);
    expect(state.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.result).toEqual({ kind: "browser", reason: "unproven" });
    expect(origin).not.toHaveBeenCalled();
    expect(worktrees).not.toHaveBeenCalled();
  });

  it("R2: a budget the caller already spent checks no folder", async () => {
    const state: { result?: LocalLanding } = {};
    void resolveLocalLanding(PR, asMatches([recent("C:/a")]), {
      preferWorktree: true,
      superseded: () => false,
      deadline: Date.now(),
    }).then((r) => {
      state.result = r;
    });
    await vi.advanceTimersByTimeAsync(LOCAL_LANDING_BUDGET_MS);
    expect(validate).not.toHaveBeenCalled();
    expect(state.result).toEqual({ kind: "browser", reason: "unproven" });
  });

  it("R2: a first-check timeout never tries the next candidate", async () => {
    validate.mockImplementation(() => never());
    expect(await settle(PR, [recent("C:/a"), recent("C:/b")])).toEqual({
      kind: "browser",
      reason: "unproven",
    });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(origin).not.toHaveBeenCalled();
  });

  it("R3: one stale candidate reports its path and error", async () => {
    const error = { kind: "notARepo", message: "gone" };
    validate.mockRejectedValue(error);
    expect(await settle(PR, [recent("C:/gone")])).toEqual({
      kind: "browser",
      reason: "stale",
      path: "C:/gone",
      error,
    });
    expect(ipcCalls()).toBe(1);
  });

  it("R4: a stale first candidate falls through to a second that proves", async () => {
    validate.mockRejectedValueOnce({ kind: "notARepo", message: "gone" });
    origin.mockImplementation(async (p) =>
      p === "C:/b" ? PROVEN_ORIGIN : Promise.reject(new Error("no repo")),
    );
    expect(await settle(PR, [recent("C:/a"), recent("C:/b")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/b",
      name: "b",
    });
    expect(origin.mock.calls.map((c) => c[0])).toEqual(["C:/b"]);
  });

  it("R4: a stale first candidate whose origin would still prove is never read", async () => {
    // The default origin mock proves every path, as the backend's remote-URL
    // cache can for a folder that no longer opens.
    validate.mockRejectedValueOnce({ kind: "notARepo", message: "gone" });
    expect(await settle(PR, [recent("C:/a"), recent("C:/b")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/b",
      name: "b",
    });
    expect(origin.mock.calls.map((c) => c[0])).toEqual(["C:/b"]);
  });

  it("R4: of three candidates, a failed first is skipped and the proof goes on past an unproven second", async () => {
    validate.mockRejectedValueOnce({ kind: "notARepo", message: "gone" });
    origin.mockImplementation(async (p) =>
      p === "C:/b" ? { ...PROVEN_ORIGIN, path: "acme/other" } : PROVEN_ORIGIN,
    );
    expect(
      await settle(PR, [recent("C:/a"), recent("C:/b"), recent("C:/c")]),
    ).toEqual({ kind: "local", side: "origin", path: "C:/c", name: "c" });
    expect(origin.mock.calls.map((c) => c[0])).toEqual(["C:/b", "C:/c"]);
  });

  it("R4: a first check failing with another kind leaves that clone out even when it would prove", async () => {
    validate.mockRejectedValueOnce({
      kind: "git",
      message: "fatal",
      code: 128,
      stderr: "fatal: unsafe repository",
    });
    origin.mockImplementation(async (p) =>
      p === "C:/a" ? PROVEN_ORIGIN : { ...PROVEN_ORIGIN, path: "acme/other" },
    );
    expect(await settle(PR, [recent("C:/a"), recent("C:/b")])).toEqual({
      kind: "browser",
      reason: "unproven",
    });
    expect(origin.mock.calls.map((c) => c[0])).toEqual(["C:/b"]);
  });

  it("R4: two clones that both prove land on the first, with no second origin read", async () => {
    expect(await settle(ISSUE, [recent("C:/a"), recent("C:/b")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/a",
      name: "a",
    });
    expect(origin.mock.calls.map((c) => c[0])).toEqual(["C:/a"]);
  });

  it("R4: the GitLab ambiguous key proves only the second clone", async () => {
    const gl: LocalLandingTarget = {
      ...PR,
      provider: "gitlab",
      host: "gitlab.com",
      authority: "gitlab.com",
      repoOwner: "sub",
      repoFullName: "team-b/sub/widgets",
    };
    origin.mockImplementation(async (p) => ({
      host: "gitlab.com",
      authority: "gitlab.com",
      path: p === "C:/a" ? "team-a/sub/widgets" : "team-b/sub/widgets",
      provider: "gitlab",
    }));
    // The app keys a subgroup project by its immediate parent, so both clones match.
    const glRecent = { host: "gitlab.com", owner: "sub", provider: "gitlab" };
    const candidates = openableMatches(gl, [
      recent("C:/a", glRecent),
      recent("C:/b", glRecent),
    ]);
    expect(candidates.map((m) => m.recent.path)).toEqual(["C:/a", "C:/b"]);
    expect(await settle(gl, candidates)).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/b",
      name: "b",
    });
  });

  it.each<[string, Partial<RepoOrigin> | null, Partial<LocalLandingTarget>]>([
    ["path", { path: "acme/gadgets" }, {}],
    ["host", { host: "github.example.com" }, {}],
    ["provider", { provider: "gitlab" }, {}],
    ["empty host", { host: "" }, {}],
    ["empty authority", { authority: "" }, {}],
    ["empty path", { path: "" }, {}],
    ["empty provider", { provider: "" }, {}],
    ["no origin", null, {}],
    ["unknown target authority", {}, { authority: null }],
    [
      "ported authority",
      { host: "git.example.com", authority: "git.example.com" },
      { host: "git.example.com", authority: "git.example.com:8443" },
    ],
  ])("R5: the proof refuses on %s", async (_axis, over, targetOver) => {
    origin.mockResolvedValue(
      over === null
        ? (null as unknown as RepoOrigin)
        : { ...PROVEN_ORIGIN, ...over },
    );
    expect(await settle({ ...PR, ...targetOver }, [recent("C:/a")])).toEqual({
      kind: "browser",
      reason: "unproven",
    });
    expect(worktrees).not.toHaveBeenCalled();
  });

  it("R6: the worktree list never prunes", async () => {
    await settle(PR, [recent("C:/a")]);
    expect(worktrees).toHaveBeenCalledTimes(1);
    expect(worktrees).toHaveBeenCalledWith("C:/a", { prune: false });
  });

  it("R7: a matched linked worktree lands on the main workspace", async () => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/wt", "feat"),
    ]);
    for (const target of [ISSUE, PR]) {
      expect(await settle(target, [recent("C:/wt")])).toEqual({
        kind: "local",
        side: "origin",
        path: "C:\\main",
        name: "main-validated",
      });
    }
    expect(validate).toHaveBeenLastCalledWith("C:/main");
  });

  it("R8: a PR whose head is in another worktree lands there, unless the main workspace is asked for", async () => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/feat", "feat"),
    ]);
    headRef.mockResolvedValue({
      headRefName: "feat",
      headRepoFullName: "ACME/widgets",
    });
    expect(await settle(PR, [recent("C:/main")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:\\feat",
      name: "feat-validated",
    });
    expect(headRef).toHaveBeenCalledWith("github", "C:/main", 12);

    headRef.mockClear();
    expect(
      await settle(PR, [recent("C:/main")], { preferWorktree: false }),
    ).toEqual({ kind: "local", side: "origin", path: "C:/main", name: "main" });
    expect(headRef).not.toHaveBeenCalled();

    expect(await settle(ISSUE, [recent("C:/main")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/main",
      name: "main",
    });
    expect(headRef).not.toHaveBeenCalled();
  });

  it("F2: a head's worktree whose remotes prove nothing keeps the proven checkout", async () => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/feat", "feat"),
    ]);
    headRef.mockResolvedValue({
      headRefName: "feat",
      headRepoFullName: "ACME/widgets",
    });
    origin.mockImplementation(async (p) =>
      p === "C:\\feat"
        ? { ...PROVEN_ORIGIN, path: "someone/else" }
        : PROVEN_ORIGIN,
    );
    expect(await settle(PR, [recent("C:/main")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/main",
      name: "main",
    });
    expect(origin).toHaveBeenCalledWith("C:\\feat");
  });

  it("F2: a main workspace whose origin read fails keeps the matched worktree", async () => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/wt", "feat"),
    ]);
    origin.mockImplementation(async (p) => {
      if (p === "C:\\main") throw new Error("git");
      return PROVEN_ORIGIN;
    });
    expect(await settle(ISSUE, [recent("C:/wt")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/wt",
      name: "wt",
    });
  });

  it("L1: a head-ref read that outlives the budget still lands the proven main workspace", async () => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/wt", "feat"),
    ]);
    headRef.mockImplementation(() => never());
    // The main workspace's proof takes 0.2 s: it fits only when it runs beside
    // the head-ref read rather than after it.
    origin.mockImplementation((p) =>
      p === "C:\\main"
        ? new Promise<RepoOrigin>((resolve) => {
            setTimeout(() => resolve(PROVEN_ORIGIN), 200);
          })
        : Promise.resolve(PROVEN_ORIGIN),
    );
    const state = start(PR, [recent("C:/wt")]);
    await vi.advanceTimersByTimeAsync(LOCAL_LANDING_BUDGET_MS - 1);
    expect(state.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.result).toEqual({
      kind: "local",
      side: "origin",
      path: "C:\\main",
      name: "main-validated",
    });
    expect(headRef).toHaveBeenCalledTimes(1);
  });

  it("L1: a branch leg that moves off the main workspace lands only where the branch target proves", async () => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/wt", "wip"),
      tree("C:/feat", "feat"),
    ]);
    headRef.mockResolvedValue({
      headRefName: "feat",
      headRepoFullName: "acme/widgets",
    });
    expect(await settle(PR, [recent("C:/wt")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:\\feat",
      name: "feat-validated",
    });
    // The main workspace proves, the branch target doesn't: its own proof
    // decides, and a refused move keeps the proven checkout.
    origin.mockImplementation(async (p) =>
      p === "C:\\feat"
        ? { ...PROVEN_ORIGIN, path: "someone/else" }
        : PROVEN_ORIGIN,
    );
    expect(await settle(PR, [recent("C:/wt")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/wt",
      name: "wt",
    });
    expect(origin).toHaveBeenCalledWith("C:\\main");
    expect(origin).toHaveBeenCalledWith("C:\\feat");
  });

  it("R9: a head checked out in the matched checkout stays there", async () => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/wt", "feat"),
    ]);
    headRef.mockResolvedValue({
      headRefName: "feat",
      headRepoFullName: "acme/widgets",
    });
    expect(await settle(PR, [recent("C:/wt")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/wt",
      name: "wt",
    });
  });

  it("R10: a head from a foreign repository lands on the main workspace", async () => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/wt", "feat"),
    ]);
    headRef.mockResolvedValue({
      headRefName: "feat",
      headRepoFullName: "fork/widgets",
    });
    expect(await settle(PR, [recent("C:/wt")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:\\main",
      name: "main-validated",
    });
  });

  it("R10: a worktree list that times out keeps the proven checkout", async () => {
    worktrees.mockImplementation(() => never());
    expect(await settle(PR, [recent("C:/wt")])).toEqual({
      kind: "local",
      side: "origin",
      path: "C:/wt",
      name: "wt",
    });
    expect(headRef).not.toHaveBeenCalled();
  });

  describe("R11: supersession after each leg stops the resolve", () => {
    beforeEach(() => {
      worktrees.mockResolvedValue([
        tree("C:/main", "master", true),
        tree("C:/feat", "feat"),
      ]);
      headRef.mockResolvedValue({
        headRefName: "feat",
        headRepoFullName: "acme/widgets",
      });
    });

    it("after the folder check", async () => {
      let gone = false;
      validate.mockImplementation(async (p) => {
        gone = true;
        return canonical(p);
      });
      expect(
        await settle(PR, [recent("C:/main")], { superseded: () => gone }),
      ).toEqual({ kind: "superseded" });
      expect(origin).not.toHaveBeenCalled();
    });

    it("after the proof", async () => {
      let gone = false;
      origin.mockImplementation(async () => {
        gone = true;
        return PROVEN_ORIGIN;
      });
      expect(
        await settle(PR, [recent("C:/main")], { superseded: () => gone }),
      ).toEqual({ kind: "superseded" });
      expect(worktrees).not.toHaveBeenCalled();
    });

    it("after the worktree list", async () => {
      let gone = false;
      worktrees.mockImplementation(async () => {
        gone = true;
        return [tree("C:/main", "master", true), tree("C:/wt", "feat")];
      });
      expect(
        await settle(PR, [recent("C:/wt")], { superseded: () => gone }),
      ).toEqual({ kind: "superseded" });
      expect(validate).toHaveBeenCalledTimes(1);
      expect(headRef).not.toHaveBeenCalled();
    });

    it("after the main-worktree validation", async () => {
      worktrees.mockResolvedValue([
        tree("C:/main", "master", true),
        tree("C:/wt", "feat"),
      ]);
      let gone = false;
      validate.mockImplementation(async (p) => {
        if (p === "C:/main") gone = true;
        return canonical(p);
      });
      expect(
        await settle(PR, [recent("C:/wt")], { superseded: () => gone }),
      ).toEqual({ kind: "superseded" });
      expect(validate).toHaveBeenCalledTimes(2);
      expect(headRef).not.toHaveBeenCalled();
    });

    it("after the head-ref read", async () => {
      let gone = false;
      headRef.mockImplementation(async () => {
        gone = true;
        return { headRefName: "feat", headRepoFullName: "acme/widgets" };
      });
      expect(
        await settle(PR, [recent("C:/main")], { superseded: () => gone }),
      ).toEqual({ kind: "superseded" });
      expect(validate).toHaveBeenCalledTimes(1);
    });

    it("after the branch-worktree validation", async () => {
      let gone = false;
      validate.mockImplementation(async (p) => {
        if (p === "C:/feat") gone = true;
        return canonical(p);
      });
      expect(
        await settle(PR, [recent("C:/main")], { superseded: () => gone }),
      ).toEqual({ kind: "superseded" });
      expect(validate).toHaveBeenCalledTimes(2);
      expect(ipcCalls()).toBe(5);
    });
  });

  it("R12: every IPC rejecting still resolves, to the browser", async () => {
    validate.mockRejectedValue(new Error("ipc"));
    origin.mockRejectedValue(new Error("ipc"));
    headRef.mockRejectedValue(new Error("ipc"));
    worktrees.mockRejectedValue(new Error("ipc"));
    expect(await settle(PR, [recent("C:/a")])).toMatchObject({
      kind: "browser",
      reason: "stale",
    });
    expect(await settle(PR, [recent("C:/a"), recent("C:/b")])).toEqual({
      kind: "browser",
      reason: "unproven",
    });
  });

  it("R13: an unknown stored provider reads the head through the target's", async () => {
    const gl: LocalLandingTarget = {
      ...PR,
      provider: "gitlab",
      host: "gitlab.com",
      authority: "gitlab.com",
    };
    origin.mockResolvedValue({
      ...PROVEN_ORIGIN,
      host: "gitlab.com",
      authority: "gitlab.com",
      provider: "gitlab",
    });
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/feat", "feat"),
    ]);
    await settle(gl, [recent("C:/main", { provider: "forgejo" })]);
    expect(headRef).toHaveBeenCalledWith("gitlab", "C:/main", 12);
  });

  it("F1: the proof gets only what the folder check left of the one budget", async () => {
    validate.mockImplementation(
      (p) =>
        new Promise<RepoInfo>((resolve) => {
          setTimeout(() => resolve(canonical(p)), 1000);
        }),
    );
    origin.mockImplementation(() => never());
    const state = start(PR, [recent("C:/a")]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(origin).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LOCAL_LANDING_BUDGET_MS - 1 - 1000);
    expect(state.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.result).toEqual({ kind: "browser", reason: "unproven" });
  });

  it("F6: a retired open starts no further origin read", async () => {
    let gone = false;
    origin.mockImplementation(async () => {
      gone = true;
      return { ...PROVEN_ORIGIN, path: "acme/gadgets" };
    });
    expect(
      await settle(PR, [recent("C:/a"), recent("C:/b")], {
        superseded: () => gone,
      }),
    ).toEqual({ kind: "superseded" });
    expect(origin).toHaveBeenCalledTimes(1);
  });

  it("F7: an IPC answer of an unexpected shape resolves to the browser", async () => {
    origin.mockResolvedValue({
      ...PROVEN_ORIGIN,
      path: null,
    } as unknown as RepoOrigin);
    expect(await settle(PR, [recent("C:/a")])).toEqual({
      kind: "browser",
      reason: "unproven",
    });
  });

  it("N1: a leg that throws after the open was retired resolves to superseded", async () => {
    let gone = false;
    origin.mockImplementation(async () => {
      gone = true;
      return { ...PROVEN_ORIGIN, path: null } as unknown as RepoOrigin;
    });
    expect(
      await settle(PR, [recent("C:/a")], { superseded: () => gone }),
    ).toEqual({ kind: "superseded" });
  });
});

describe("resolveLocalLanding: a fork clone (upstream side)", () => {
  const FORK = recent("C:/fork", {
    owner: "me",
    isFork: true,
    forkParent: "acme/widgets",
  });
  const FORK_MATCH: LocalMatch = { recent: FORK, side: "upstream" };
  const FORK_ORIGIN: RepoOrigin = { ...PROVEN_ORIGIN, path: "me/widgets" };
  type Answer = Partial<RepoOrigin> | "reject" | "never";
  /** Origin is the fork and upstream the target, unless a case overrides. */
  function identities(over: { origin?: Answer; upstream?: Answer } = {}) {
    origin.mockImplementation(async (_path, remote) => {
      const base = remote === "upstream" ? PROVEN_ORIGIN : FORK_ORIGIN;
      const answer = remote === "upstream" ? over.upstream : over.origin;
      if (answer === "reject") throw { kind: "git", message: "boom" };
      if (answer === "never") return never<RepoOrigin>();
      return { ...base, ...answer };
    });
  }

  it("upstream naming the target proves, and the landing carries the side", async () => {
    identities();
    expect(await settle(PR, [FORK_MATCH])).toEqual({
      kind: "local",
      path: "C:/fork",
      name: "fork",
      side: "upstream",
    });
    expect(origin).toHaveBeenCalledWith("C:/fork", "upstream");
  });

  it.each<[string, { origin?: Answer; upstream?: Answer }]>([
    ["upstream path mismatch", { upstream: { path: "other/widgets" } }],
    [
      "upstream on another host",
      { upstream: { host: "ghe.example.com", authority: "ghe.example.com" } },
    ],
    ["upstream all-empty", { upstream: { host: "", authority: "", path: "" } }],
    [
      "origin on another instance",
      { origin: { host: "ghe.example.com", authority: "ghe.example.com" } },
    ],
    ["origin host drifted from its authority", { origin: { host: "ghe.io" } }],
    ["origin on another port", { origin: { authority: "github.com:8443" } }],
    [
      "upstream host drifted from its authority",
      { upstream: { host: "ghe.io" } },
    ],
    [
      "upstream on another port",
      { upstream: { authority: "github.com:8443" } },
    ],
    ["origin classified GitLab", { origin: { provider: "gitlab" } }],
    ["an upstream read rejecting", { upstream: "reject" }],
    ["an upstream read never settling", { upstream: "never" }],
  ])("%s is unproven", async (_label, over) => {
    identities(over);
    expect(await settle(PR, [FORK_MATCH])).toEqual({
      kind: "browser",
      reason: "unproven",
    });
  });

  it("a GitLab fork never lands and reads no remote", async () => {
    identities();
    const gl: LocalLandingTarget = {
      ...PR,
      provider: "gitlab",
      host: "gitlab.com",
      authority: "gitlab.com",
    };
    const glFork: LocalMatch = {
      recent: { ...FORK, host: "gitlab.com", provider: "gitlab" },
      side: "upstream",
    };
    expect(await settle(gl, [glFork])).toEqual({
      kind: "browser",
      reason: "unproven",
    });
    expect(origin).not.toHaveBeenCalled();
  });

  it("an origin match listed first lands on the origin side", async () => {
    identities();
    origin.mockImplementation(async (path, remote) =>
      path === "C:/a"
        ? PROVEN_ORIGIN
        : { ...FORK_ORIGIN, ...(remote === "upstream" ? PROVEN_ORIGIN : {}) },
    );
    expect(await settle(PR, [recent("C:/a"), FORK_MATCH])).toMatchObject({
      kind: "local",
      path: "C:/a",
      side: "origin",
    });
  });

  it("a fork clone opened as a linked worktree lands on its main workspace, still upstream", async () => {
    identities();
    worktrees.mockResolvedValue([
      tree("C:/fork-main", "main", true),
      tree("C:/fork", "feat/x"),
    ]);
    expect(await settle(PR, [FORK_MATCH])).toEqual({
      kind: "local",
      path: "C:\\fork-main",
      name: "fork-main-validated",
      side: "upstream",
    });
  });

  it("L4: host-only origins on both checkouts name no fork, so the move is refused", async () => {
    identities({ origin: { path: "" } });
    worktrees.mockResolvedValue([
      tree("C:/fork-main", "main", true),
      tree("C:/fork", "feat/x"),
    ]);
    expect(await settle(PR, [FORK_MATCH])).toEqual({
      kind: "local",
      path: "C:/fork",
      name: "fork",
      side: "upstream",
    });
  });

  describe("the worktree leg", () => {
    beforeEach(() => {
      identities();
      worktrees.mockResolvedValue([
        tree("C:/fork", "main", true),
        tree("C:/fork-wt", "feat/x"),
      ]);
    });

    it("a head living in the fork lands in the worktree holding its branch, asked through the upstream lens", async () => {
      headRef.mockResolvedValue({
        headRefName: "feat/x",
        headRepoFullName: "ME/Widgets",
      });
      expect(await settle(PR, [FORK_MATCH])).toEqual({
        kind: "local",
        path: "C:\\fork-wt",
        name: "fork-wt-validated",
        side: "upstream",
      });
      expect(headRef).toHaveBeenCalledTimes(1);
      expect(headRef).toHaveBeenCalledWith("github", "C:/fork", 12, "upstream");
    });

    it("L2: a head's worktree whose upstream proves but whose origin is another fork stays on the proven checkout", async () => {
      headRef.mockResolvedValue({
        headRefName: "feat/x",
        headRepoFullName: "me/widgets",
      });
      const worktreeOrigin = (path: string) =>
        origin.mockImplementation(async (p, remote) =>
          remote === "upstream"
            ? PROVEN_ORIGIN
            : p === "C:\\fork-wt"
              ? { ...FORK_ORIGIN, path }
              : FORK_ORIGIN,
        );
      worktreeOrigin("you/widgets");
      expect(await settle(PR, [FORK_MATCH])).toEqual({
        kind: "local",
        path: "C:/fork",
        name: "fork",
        side: "upstream",
      });
      expect(origin).toHaveBeenCalledWith("C:\\fork-wt", "upstream");
      // The same fork spelled in another case is the proven head repository.
      worktreeOrigin("ME/Widgets");
      expect(await settle(PR, [FORK_MATCH])).toEqual({
        kind: "local",
        path: "C:\\fork-wt",
        name: "fork-wt-validated",
        side: "upstream",
      });
    });

    it("asking for the main workspace reads no head and stays there", async () => {
      headRef.mockResolvedValue({
        headRefName: "feat/x",
        headRepoFullName: "me/widgets",
      });
      expect(await settle(PR, [FORK_MATCH], { preferWorktree: false })).toEqual(
        {
          kind: "local",
          path: "C:/fork",
          name: "fork",
          side: "upstream",
        },
      );
      expect(headRef).not.toHaveBeenCalled();
    });

    it("a same-named local branch whose PR head lives in the parent stays on the main workspace", async () => {
      headRef.mockResolvedValue({
        headRefName: "feat/x",
        headRepoFullName: "acme/widgets",
      });
      expect(await settle(PR, [FORK_MATCH])).toEqual({
        kind: "local",
        path: "C:/fork",
        name: "fork",
        side: "upstream",
      });
      expect(headRef).toHaveBeenCalledWith("github", "C:/fork", 12, "upstream");
    });

    it.each<[string, PrHeadRef | null]>([
      ["an empty head", { headRefName: "", headRepoFullName: "me/widgets" }],
      ["an unread head", null],
      [
        "a head in another fork",
        { headRefName: "feat/x", headRepoFullName: "you/widgets" },
      ],
    ])("%s stays on the main workspace", async (_label, head) => {
      headRef.mockResolvedValue(head as PrHeadRef);
      expect(await settle(PR, [FORK_MATCH])).toEqual({
        kind: "local",
        path: "C:/fork",
        name: "fork",
        side: "upstream",
      });
    });

    it("an origin that answers no path proves no head", async () => {
      identities({ origin: { path: "" } });
      headRef.mockResolvedValue({
        headRefName: "feat/x",
        headRepoFullName: "",
      });
      expect(await settle(PR, [FORK_MATCH])).toEqual({
        kind: "local",
        path: "C:/fork",
        name: "fork",
        side: "upstream",
      });
      expect(headRef).not.toHaveBeenCalled();
    });

    it("a head checked out in the matched checkout itself keeps it", async () => {
      worktrees.mockResolvedValue([
        tree("C:/fork-main", "main", true),
        tree("C:/fork", "feat/x"),
      ]);
      headRef.mockResolvedValue({
        headRefName: "feat/x",
        headRepoFullName: "me/widgets",
      });
      expect(await settle(PR, [FORK_MATCH])).toEqual({
        kind: "local",
        path: "C:/fork",
        name: "fork",
        side: "upstream",
      });
    });

    it("an issue reads no head", async () => {
      expect(await settle(ISSUE, [FORK_MATCH])).toMatchObject({
        kind: "local",
        path: "C:/fork",
        side: "upstream",
      });
      expect(headRef).not.toHaveBeenCalled();
    });
  });
});

describe("resolveLocalLanding: a later candidate's folder", () => {
  /** C:/a validates but names another repository; C:/b and C:/c prove. */
  const proveAfterFirst = () =>
    origin.mockImplementation(async (p) =>
      p === "C:/a" ? { ...PROVEN_ORIGIN, path: "acme/other" } : PROVEN_ORIGIN,
    );

  it("A1.8: a proven later candidate whose folder check fails is skipped for the next", async () => {
    proveAfterFirst();
    validate.mockImplementation(async (p) => {
      if (p === "C:/b") throw { kind: "notARepo", message: "gone" };
      return canonical(p);
    });
    expect(
      await settle(PR, [recent("C:/a"), recent("C:/b"), recent("C:/c")]),
    ).toEqual({ kind: "local", path: "C:/c", name: "c", side: "origin" });
    expect(validate.mock.calls.map(([p]) => p)).toEqual([
      "C:/a",
      "C:/b",
      "C:/c",
    ]);
  });

  it("A1.8: a later candidate's folder check outliving the budget ends unproven", async () => {
    proveAfterFirst();
    validate.mockImplementation((p) =>
      p === "C:/b" ? never<RepoInfo>() : Promise.resolve(canonical(p)),
    );
    expect(
      await settle(PR, [recent("C:/a"), recent("C:/b"), recent("C:/c")]),
    ).toEqual({ kind: "browser", reason: "unproven" });
  });
});

describe("resolveLocalLanding: the checkout on screen", () => {
  const local = (path: string, name: string, side = "origin") => ({
    kind: "local",
    side,
    path,
    name,
  });

  beforeEach(() => {
    worktrees.mockResolvedValue([
      tree("C:/main", "master", true),
      tree("C:/wt", "wip"),
      tree("C:/feat", "feat"),
    ]);
  });

  it.each<[string, LocalResolveTarget]>([
    ["a repository", REPO],
    ["an issue", ISSUE],
    ["a pull request with no proven head", PR],
  ])(
    "a linked worktree on screen stays there for %s",
    async (_label, target) => {
      // The main workspace is the match; the store holds validate_repo's spelling.
      expect(
        await settle(target, [recent("C:/main")], { openPath: "C:\\wt" }),
      ).toEqual(local("C:\\wt", "wt-validated"));
    },
  );

  it("a linked worktree on screen that is the match itself makes no move", async () => {
    expect(
      await settle(REPO, [recent("C:/wt")], { openPath: "C:\\wt" }),
    ).toEqual(local("C:/wt", "wt"));
    expect(validate.mock.calls.map(([p]) => p)).toEqual(["C:/wt"]);
  });

  it("the main workspace on screen is where a matched worktree lands", async () => {
    expect(
      await settle(REPO, [recent("C:/wt")], { openPath: "C:\\main" }),
    ).toEqual(local("C:\\main", "main-validated"));
  });

  it.each<[string, string | null]>([
    ["another repository's checkout", "C:/elsewhere"],
    ["nothing", null],
  ])(
    "%s on screen leaves the main workspace the landing",
    async (_label, openPath) => {
      expect(await settle(REPO, [recent("C:/wt")], { openPath })).toEqual(
        local("C:\\main", "main-validated"),
      );
    },
  );

  it.each([
    ["Windows", true, "C:/Wt"],
    ["any other system", false, "C:/main"],
  ])(
    "a folder that differs from it in letter case alone, on %s",
    async (_label, isWindows, lands) => {
      h.isWindows = isWindows;
      validate.mockImplementation(async (root) => ({
        root,
        name: "validated",
      }));
      worktrees.mockResolvedValue([
        tree("C:/main", "master", true),
        tree("C:/Wt", "wip"),
      ]);
      expect(
        await settle(REPO, [recent("C:/clone")], { openPath: "C:/wt" }),
      ).toEqual(local(lands, "validated"));
    },
  );

  it("a worktree holding the pull request's proven head goes first", async () => {
    headRef.mockResolvedValue({
      headRefName: "feat",
      headRepoFullName: "acme/widgets",
    });
    expect(
      await settle(PR, [recent("C:/main")], { openPath: "C:/wt" }),
    ).toEqual(local("C:\\feat", "feat-validated"));
    // The head in the main workspace, with the match itself on screen.
    headRef.mockResolvedValue({
      headRefName: "master",
      headRepoFullName: "acme/widgets",
    });
    expect(await settle(PR, [recent("C:/wt")], { openPath: "C:/wt" })).toEqual(
      local("C:\\main", "main-validated"),
    );
  });

  it("a checkout on screen whose own remotes prove nothing keeps the proven one", async () => {
    origin.mockImplementation(async (p) =>
      p === "C:\\wt"
        ? { ...PROVEN_ORIGIN, path: "someone/else" }
        : PROVEN_ORIGIN,
    );
    expect(
      await settle(REPO, [recent("C:/main")], { openPath: "C:/wt" }),
    ).toEqual(local("C:/main", "main"));
    expect(origin).toHaveBeenCalledWith("C:\\wt");
  });

  it("a checkout on screen that doesn't validate keeps the proven one", async () => {
    validate.mockImplementation(async (p) => {
      if (p === "C:/wt") throw { kind: "notARepo", message: "gone" };
      return canonical(p);
    });
    expect(
      await settle(REPO, [recent("C:/main")], { openPath: "C:/wt" }),
    ).toEqual(local("C:/main", "main"));
  });

  it("a fork clone's worktree on screen stays there on the upstream side", async () => {
    origin.mockImplementation(async (_p, remote) =>
      remote === "upstream"
        ? PROVEN_ORIGIN
        : { ...PROVEN_ORIGIN, path: "me/widgets" },
    );
    const fork: LocalMatch = { recent: recent("C:/main"), side: "upstream" };
    expect(await settle(REPO, [fork], { openPath: "C:/wt" })).toEqual(
      local("C:\\wt", "wt-validated", "upstream"),
    );
  });
});

describe("resolveLocalLanding: two folders whose names differ in letter case alone", () => {
  const APP = "/work/App";
  const TWIN = "/work/app";
  const OTHER = "/work/other";
  const HOSTS = [
    { host: "Linux", isWindows: false, isMac: false },
    { host: "Windows", isWindows: true, isMac: false },
    { host: "macOS", isWindows: false, isMac: true },
  ];
  const at = (path: string) => ({
    kind: "local",
    side: "origin",
    path,
    name: "validated",
  });
  /** The checkouts whose remotes name another repository. */
  let foreign: Set<string>;
  beforeEach(() => {
    foreign = new Set();
    validate.mockImplementation(async (root) => ({ root, name: "validated" }));
    origin.mockImplementation(async (path) =>
      foreign.has(path)
        ? { ...PROVEN_ORIGIN, path: "acme/another" }
        : PROVEN_ORIGIN,
    );
    headRef.mockResolvedValue({
      headRefName: "feat",
      headRepoFullName: "acme/widgets",
    });
  });
  const land = (target: LocalResolveTarget, match = APP) =>
    settle(target, [{ ...recent(match), name: "validated" }]);

  it.each(HOSTS)(
    "are one checkout on Windows alone: $host",
    async ({ host, isWindows, isMac }) => {
      Object.assign(h, { isWindows, isMac });
      worktrees.mockResolvedValue([
        tree(TWIN, "master", true),
        tree(APP, "wip"),
      ]);
      expect(await land(REPO)).toEqual(at(host === "Windows" ? APP : TWIN));
    },
  );

  it.each(HOSTS)(
    "never pass for each other's remotes: $host",
    async ({ host, isWindows, isMac }) => {
      Object.assign(h, { isWindows, isMac });
      foreign.add(TWIN);
      worktrees.mockResolvedValue([
        tree(TWIN, "master", true),
        tree(APP, "wip"),
      ]);
      expect(await land(REPO)).toEqual(at(APP));
      const read = origin.mock.calls.map(([path]) => path);
      expect(read.includes(TWIN)).toBe(host !== "Windows");
    },
  );

  it.each(HOSTS)(
    "a pull request's branch in the twin lands there, but for Windows: $host",
    async ({ host, isWindows, isMac }) => {
      Object.assign(h, { isWindows, isMac });
      worktrees.mockResolvedValue([
        tree(APP, "master", true),
        tree(TWIN, "feat"),
      ]);
      expect(await land(PR)).toEqual(at(host === "Windows" ? APP : TWIN));
      expect(headRef).toHaveBeenCalledTimes(host === "Windows" ? 0 : 1);
    },
  );

  it.each(HOSTS)(
    "a pull request's branch in the match's own folder keeps the match on Windows: $host",
    async ({ host, isWindows, isMac }) => {
      Object.assign(h, { isWindows, isMac });
      worktrees.mockResolvedValue([
        tree(OTHER, "master", true),
        tree(TWIN, "feat"),
      ]);
      expect(await land(PR)).toEqual(at(host === "Windows" ? APP : TWIN));
    },
  );

  // A Mac volume can tell letter case apart, so no proof passes from one to the other.
  it.each(HOSTS)(
    "the main workspace's proof is the twin's on Windows alone: $host",
    async ({ host, isWindows, isMac }) => {
      Object.assign(h, { isWindows, isMac });
      foreign.add(TWIN);
      worktrees.mockResolvedValue([
        tree(APP, "master", true),
        tree(TWIN, "feat"),
        tree(OTHER, "wip"),
      ]);
      expect(await land(PR, OTHER)).toEqual(
        at(host === "Windows" ? TWIN : OTHER),
      );
    },
  );

  it.each(HOSTS)(
    "the match's proof is that of a move into the twin on Windows alone: $host",
    async ({ host, isWindows, isMac }) => {
      Object.assign(h, { isWindows, isMac });
      foreign.add(TWIN);
      // Git lists the main workspace in a spelling that validates as the twin.
      validate.mockImplementation(async (root) => ({
        root: root === OTHER ? TWIN : root,
        name: "validated",
      }));
      worktrees.mockResolvedValue([
        tree(OTHER, "master", true),
        tree(APP, "wip"),
      ]);
      expect(await land(REPO)).toEqual(at(host === "Windows" ? TWIN : APP));
    },
  );
});

describe("resolveLocalLanding: a repository with no item number", () => {
  const FORK_MATCH: LocalMatch = { recent: recent("C:/a"), side: "upstream" };

  it("reads no pull request head, worktrees preferred or not", async () => {
    worktrees.mockResolvedValue([
      tree("C:/a", "master", true),
      tree("C:/feat", "feat"),
    ]);
    headRef.mockResolvedValue({
      headRefName: "feat",
      headRepoFullName: "acme/widgets",
    });
    for (const preferWorktree of [true, false]) {
      expect(await settle(REPO, [recent("C:/a")], { preferWorktree })).toEqual({
        kind: "local",
        side: "origin",
        path: "C:/a",
        name: "a",
      });
    }
    expect(headRef).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<RepoOrigin>, "local" | "browser"]>([
    ["the target's own", {}, "local"],
    ["another letter case", { path: "Acme/Widgets" }, "local"],
    ["another repository on the host", { path: "acme/gadgets" }, "browser"],
    ["another host", { host: "github.example.com" }, "browser"],
    ["another port", { authority: "github.com:8443" }, "browser"],
    ["another provider", { provider: "gitlab" }, "browser"],
    ["an unread path", { path: "" }, "browser"],
  ])("proves like an item's on both sides: %s", async (_label, over, kind) => {
    origin.mockResolvedValue({ ...PROVEN_ORIGIN, ...over });
    for (const candidate of [recent("C:/a"), FORK_MATCH]) {
      const alone = await settle(REPO, [candidate]);
      expect(alone).toMatchObject({ kind });
      expect(alone).toEqual(await settle(PR, [candidate]));
    }
  });
});

describe("clonedOrigin", () => {
  const WORK: RepoOrigin = {
    host: "github-work",
    authority: "GitHub-Work",
    path: "acme/widgets",
    provider: "github",
  };

  it("is what origin answers, which then still names it", async () => {
    origin.mockResolvedValue(WORK);
    const identity = await clonedOrigin(REPO, "C:/a");
    expect(origin.mock.calls).toEqual([["C:/a", "origin", { fresh: true }]]);
    expect(await remoteStillNames(identity, "C:/a", "origin")).toBe(true);
    expect(await remoteStillNames(REPO, "C:/a", "origin")).toBe(false);
    origin.mockResolvedValue({ ...WORK, path: "evil/widgets" });
    expect(await remoteStillNames(identity, "C:/a", "origin")).toBe(false);
  });

  it.each<[string, () => void]>([
    ["the read failed", () => origin.mockRejectedValue(new Error("no"))],
    ...(["host", "authority", "path", "provider"] as const).map(
      (part): [string, () => void] => [
        `it lacks its ${part}`,
        () => origin.mockResolvedValue({ ...WORK, [part]: "" }),
      ],
    ),
  ])("is the target when %s", async (_label, spoil) => {
    spoil();
    expect(await clonedOrigin(REPO, "C:/a")).toBe(REPO);
  });
});

describe("remoteStillNames", () => {
  const ask = (side: "origin" | "upstream", target = REPO) =>
    remoteStillNames(target, "C:/a", side);

  it.each(["origin", "upstream"] as const)(
    "asks git itself about the one remote: %s",
    async (side) => {
      expect(await ask(side)).toBe(true);
      expect(origin.mock.calls).toEqual([["C:/a", side, { fresh: true }]]);
    },
  );

  it.each<[string, Partial<RepoOrigin>, boolean]>([
    ["another letter case", { path: "Acme/Widgets" }, true],
    ["another repository on the host", { path: "acme/gadgets" }, false],
    ["another host", { host: "github.example.com" }, false],
    ["another port", { authority: "github.com:8443" }, false],
    ["no path", { path: "" }, false],
    ["no host", { host: "" }, false],
    ["no authority", { authority: "" }, false],
  ])("answers alike for both remotes: %s", async (_label, over, is) => {
    origin.mockResolvedValue({ ...PROVEN_ORIGIN, ...over });
    expect(await ask("origin")).toBe(is);
    expect(await ask("upstream")).toBe(is);
  });

  it("asks origin for its integration, which is origin's for an upstream too", async () => {
    origin.mockResolvedValue({ ...PROVEN_ORIGIN, provider: "gitlab" });
    expect(await ask("origin")).toBe(false);
    expect(await ask("upstream")).toBe(true);
  });

  it.each<[string, () => void]>([
    ["a failed read", () => origin.mockRejectedValue(new Error("no"))],
    [
      "an answer of an unexpected shape",
      () => origin.mockResolvedValue(undefined as unknown as RepoOrigin),
    ],
  ])("answers no for %s", async (_label, spoil) => {
    spoil();
    expect(await ask("origin")).toBe(false);
    expect(await ask("upstream")).toBe(false);
  });

  it("answers no for a target with no authority", async () => {
    const target = { ...REPO, authority: null };
    expect(await ask("origin", target)).toBe(false);
    expect(await ask("upstream", target)).toBe(false);
  });
});
