import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendResult,
  loadPersistedSessions,
  removeTranscript,
} from "@/features/sessions/persistence";
import { type AgentSession, useSessionsStore } from "@/features/sessions/store";
import { isWatchingAgentSurface } from "@/features/sessions/watching";
import {
  endSessionShell,
  releaseFolder,
} from "@/features/terminal/session-shells";
import {
  type AgentKind,
  type AgentSessionArgs,
  type ReviewEvent,
  runAgentSession,
} from "@/lib/ai/agent";
import {
  CONTAINER_BLOCKED_REASON,
  CONTAINER_BLOCKED_REASON_IN_SETTINGS,
} from "@/lib/ai/agent-capabilities";
import {
  cleanupContainerSandbox,
  cleanupHostAgentHome,
  stopTestContainer,
} from "@/lib/ai/sandbox";
import { presentError } from "@/lib/error-summary";
import { gitOpState, gitStatus, pathKind } from "@/lib/git/api";
import type { FileEntry, RepoOpState, RepoStatus } from "@/lib/git/types";
import {
  removeWorktree,
  squashWorktree,
  type WorktreeRemoveOutcome,
  type WorktreeRemoveRefusal,
  worktreeRemoveRefusal,
} from "@/lib/git/worktree";
import { emitNotification } from "@/lib/notifications/emit";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { certainRemoveRefusal } from "@/lib/stores/worktree-removal";
import { toastError } from "@/lib/toast";
import {
  forgetSpy,
  releaseHandle,
  releaseHandles,
} from "./folder-release-handle";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentSession: vi.fn(),
  cancelAgentSession: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/sandbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox")>()),
  cleanupContainerSandbox: vi.fn(async () => undefined),
  cleanupHostAgentHome: vi.fn(async () => undefined),
  stopTestContainer: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
  createTranscript: vi.fn(async () => undefined),
  appendTurn: vi.fn(async () => undefined),
  appendResult: vi.fn(async () => undefined),
  removeTranscript: vi.fn(async () => undefined),
  setKept: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitOpState: vi.fn(),
  gitStatus: vi.fn(),
  pathKind: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  createWorktree: vi.fn(async () => ({
    id: "wt-1",
    path: "C:/wt/wt-1",
    branch: "gd/session/wt-1",
    base: "base",
  })),
  commitWorktreeAll: vi.fn(async () => null),
  pruneWorktrees: vi.fn(async () => undefined),
  // The repository is reachable but holds no session worktree: every
  // non-kept session in it is an orphan.
  listWorktrees: vi.fn(async () => []),
  // "deleted" has no KEPT_BRANCH_NOTES entry, so the discard raises no toast.
  removeWorktree: vi.fn(async () => ({ branchCleanup: "deleted" })),
  squashWorktree: vi.fn(async () => true),
  worktreeRemoveRefusal: vi.fn(),
}));
vi.mock("@/features/terminal/session-shells", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/terminal/session-shells")
  >()),
  endSessionShell: vi.fn(async () => undefined),
  releaseFolder: vi.fn(async () => undefined),
}));
vi.mock("@/lib/stores/worktree-removal", () => ({
  certainRemoveRefusal: vi.fn(async () => null),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
// Passes through to the real read unless a test answers for it.
vi.mock("@/lib/settings/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/api")>();
  return { ...actual, loadSettings: vi.fn(actual.loadSettings) };
});
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/features/sessions/watching", () => ({
  isWatchingAgentSurface: vi.fn(() => true),
}));

const REPO = "C:/repo";
const WT = "C:/wt/wt-1";
const OUTCOME: WorktreeRemoveOutcome = {
  branchCleanup: "deleted",
  branchTip: "base",
  branchKeptLocal: false,
  branchUpstream: null,
  tipMoved: null,
};

const IDLE: RepoOpState = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
  editPaused: false,
  rebaseStop: null,
};

/** The order of the shell end, the folder release, the squash, the delete and
 *  the forget. */
let log: string[] = [];

interface Run {
  args: AgentSessionArgs;
  finish: () => void;
}

let runs: Run[] = [];

const find = (id: string) =>
  useSessionsStore.getState().sessions.find((s) => s.id === id);

/** Starts a session through the public `start` and lets its first turn finish. */
async function startAndFinish(
  isolation: "container" | "worktree",
  agent: AgentKind = "opencode",
) {
  const id = await useSessionsStore
    .getState()
    .start(REPO, "Do it", "", agent, "", undefined, undefined, isolation);
  expect(id).toBe("wt-1");
  const run = runs[0];
  if (!run) throw new Error("runAgentSession was not called");
  run.finish();
  await vi.waitFor(() => expect(find("wt-1")?.running).toBe(false));
  return run;
}

beforeEach(() => {
  runs = [];
  vi.mocked(cleanupContainerSandbox).mockClear();
  vi.mocked(cleanupHostAgentHome).mockReset();
  vi.mocked(cleanupHostAgentHome).mockResolvedValue(undefined);
  vi.mocked(removeWorktree).mockClear();
  vi.mocked(stopTestContainer).mockClear();
  vi.mocked(removeTranscript).mockClear();
  vi.mocked(toastError).mockClear();
  log = [];
  vi.mocked(endSessionShell).mockReset();
  vi.mocked(endSessionShell).mockImplementation(async (id) => {
    log.push(`end:${id}`);
  });
  vi.mocked(releaseFolder).mockReset();
  vi.mocked(releaseFolder).mockImplementation(async (folder) => {
    log.push(`release:${folder}`);
    return releaseHandle(folder);
  });
  forgetSpy.mockReset();
  forgetSpy.mockImplementation(async (folder) => {
    log.push(`forget:${folder}`);
  });
  vi.mocked(removeWorktree).mockImplementation(async () => {
    log.push("removeWorktree");
    return OUTCOME;
  });
  // A clean tree on the session's branch, still at its base.
  vi.mocked(pathKind).mockReset();
  vi.mocked(pathKind).mockResolvedValue("dir");
  vi.mocked(gitOpState).mockReset();
  vi.mocked(gitOpState).mockResolvedValue(IDLE);
  vi.mocked(worktreeRemoveRefusal).mockReset();
  vi.mocked(worktreeRemoveRefusal).mockRejectedValue(new Error("no read"));
  vi.mocked(gitStatus).mockReset();
  vi.mocked(gitStatus).mockImplementation(
    async (path) =>
      ({
        branch: { oid: "base", name: `gd/session/${path.split("/").pop()}` },
        entries: [],
      }) as unknown as RepoStatus,
  );
  vi.mocked(runAgentSession).mockImplementation(
    (args) =>
      new Promise<ReviewEvent | null>((resolve) => {
        runs.push({ args, finish: () => resolve(null) });
      }),
  );
  useSessionsStore.setState({
    sessions: [],
    hydrated: true,
    activeId: null,
    busyId: null,
    creating: false,
  });
});

afterEach(async () => {
  // No run outlives its test: the unsettled count is module state, keyed by id.
  for (const r of runs) r.finish();
  await tick();
});

describe("sessions store: container sandbox cleanup", () => {
  it("discard cleans the sandbox under the id the run was started with", async () => {
    const run = await startAndFinish("container");
    await useSessionsStore.getState().discard("wt-1");
    expect(find("wt-1")).toBeUndefined();
    expect(vi.mocked(cleanupContainerSandbox).mock.calls).toEqual([
      [run.args.sessionId],
    ]);
    expect(run.args.sessionId).not.toBe("wt-1");
    expect(run.args.sessionId).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("deleting a kept session cleans under the run's id", async () => {
    const run = await startAndFinish("container");
    useSessionsStore.setState((st) => ({
      sessions: st.sessions.map((s) =>
        s.id === "wt-1" ? { ...s, kept: true } : s,
      ),
    }));
    useSessionsStore.getState().deleteSession("wt-1");
    expect(find("wt-1")).toBeUndefined();
    expect(vi.mocked(cleanupContainerSandbox).mock.calls).toEqual([
      [run.args.sessionId],
    ]);
  });

  it("a worktree session's discard cleans nothing", async () => {
    await startAndFinish("worktree");
    await useSessionsStore.getState().discard("wt-1");
    expect(find("wt-1")).toBeUndefined();
    expect(cleanupContainerSandbox).not.toHaveBeenCalled();
    expect(cleanupHostAgentHome).not.toHaveBeenCalled();
  });

  it("hydrate cleans an orphaned container session under its run id only", async () => {
    const orphan = (id: string, isolation: "container" | "worktree") =>
      ({
        id,
        repoPath: REPO,
        worktreePath: `C:/wt/${id}`,
        branch: `gd/session/${id}`,
        base: "base",
        headHash: "base",
        claudeSessionId: `cs-${id}`,
        model: "",
        effort: "",
        isolation,
        agent: "opencode",
        running: false,
        kept: false,
        turns: [],
      }) satisfies AgentSession;
    vi.mocked(loadPersistedSessions).mockResolvedValueOnce([
      orphan("box", "container"),
      orphan("tree", "worktree"),
    ]);
    useSessionsStore.setState({ hydrated: false });
    await useSessionsStore.getState().hydrate();
    expect(useSessionsStore.getState().sessions).toEqual([]);
    expect(vi.mocked(cleanupContainerSandbox).mock.calls).toEqual([["cs-box"]]);
  });

  it("a failed worktree removal keeps the sandbox and the session; the retry cleans once", async () => {
    const run = await startAndFinish("container");
    const boom = new Error("the worktree is in use");
    vi.mocked(removeWorktree).mockRejectedValueOnce(boom);
    await useSessionsStore.getState().discard("wt-1");
    expect(cleanupContainerSandbox).not.toHaveBeenCalled();
    expect(removeTranscript).not.toHaveBeenCalled();
    expect(find("wt-1")).toMatchObject({
      claudeSessionId: run.args.sessionId,
    });
    expect(useSessionsStore.getState().busyId).toBeNull();
    expect(vi.mocked(toastError).mock.calls).toEqual([[boom]]);

    await useSessionsStore.getState().discard("wt-1");
    expect(find("wt-1")).toBeUndefined();
    expect(vi.mocked(cleanupContainerSandbox).mock.calls).toEqual([
      [run.args.sessionId],
    ]);
    expect(removeWorktree).toHaveBeenCalledTimes(2);
  });

  it("the sandbox is cleaned only after the removal resolved", async () => {
    const run = await startAndFinish("container");
    let release!: (value: WorktreeRemoveOutcome) => void;
    vi.mocked(removeWorktree).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const discarding = useSessionsStore.getState().discard("wt-1");
    await new Promise((r) => setTimeout(r, 0));
    expect(stopTestContainer).toHaveBeenCalled();
    expect(cleanupContainerSandbox).not.toHaveBeenCalled();
    release({
      branchCleanup: "deleted",
      branchTip: "base",
      branchKeptLocal: false,
      branchUpstream: null,
      tipMoved: null,
    });
    await discarding;
    expect(vi.mocked(cleanupContainerSandbox).mock.calls).toEqual([
      [run.args.sessionId],
    ]);
  });
});

/** A finished session record, seeded straight into the store. */
const seeded = (id: string, extra: Partial<AgentSession> = {}) =>
  ({
    id,
    repoPath: REPO,
    worktreePath: `C:/wt/${id}`,
    branch: `gd/session/${id}`,
    base: "base",
    headHash: "base",
    claudeSessionId: `cs-${id}`,
    model: "",
    effort: "",
    isolation: "worktree",
    agent: "opencode",
    running: false,
    kept: false,
    turns: [],
    ...extra,
  }) satisfies AgentSession;

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("sessions store: Antigravity's session folder", () => {
  it("discarding an Antigravity session removes its folder under the run's id", async () => {
    const run = await startAndFinish("worktree", "antigravity");
    await useSessionsStore.getState().discard("wt-1");
    expect(find("wt-1")).toBeUndefined();
    expect(vi.mocked(cleanupHostAgentHome).mock.calls).toEqual([
      [run.args.sessionId],
    ]);
    expect(cleanupContainerSandbox).not.toHaveBeenCalled();
  });

  it("deleting a kept Antigravity session removes it", async () => {
    const run = await startAndFinish("worktree", "antigravity");
    useSessionsStore.setState((st) => ({
      sessions: st.sessions.map((s) =>
        s.id === "wt-1" ? { ...s, kept: true } : s,
      ),
    }));
    useSessionsStore.getState().deleteSession("wt-1");
    expect(vi.mocked(cleanupHostAgentHome).mock.calls).toEqual([
      [run.args.sessionId],
    ]);
  });

  it("hydrate removes an orphaned Antigravity session's folder", async () => {
    vi.mocked(loadPersistedSessions).mockResolvedValueOnce([
      {
        id: "agy",
        repoPath: REPO,
        worktreePath: "C:/wt/agy",
        branch: "gd/session/agy",
        base: "base",
        headHash: "base",
        claudeSessionId: "cs-agy",
        model: "",
        effort: "",
        isolation: "worktree",
        agent: "antigravity",
        running: false,
        kept: false,
        turns: [],
      } satisfies AgentSession,
    ]);
    useSessionsStore.setState({ hydrated: false });
    await useSessionsStore.getState().hydrate();
    expect(vi.mocked(cleanupHostAgentHome).mock.calls).toEqual([["cs-agy"]]);
  });

  it("a failed worktree removal removes nothing", async () => {
    await startAndFinish("worktree", "antigravity");
    vi.mocked(removeWorktree).mockRejectedValueOnce(new Error("in use"));
    await useSessionsStore.getState().discard("wt-1");
    expect(find("wt-1")).toBeDefined();
    expect(cleanupHostAgentHome).not.toHaveBeenCalled();
  });

  it("a rejected cleanup still discards", async () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    vi.mocked(cleanupHostAgentHome).mockRejectedValue(new Error("busy"));
    await startAndFinish("worktree", "antigravity");
    await useSessionsStore.getState().discard("wt-1");
    expect(find("wt-1")).toBeUndefined();
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    error.mockRestore();
  });
});

describe("sessions store: Antigravity under container isolation", () => {
  it("start refuses Antigravity in a container", async () => {
    const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const { createWorktree } = await import("@/lib/git/worktree");
    vi.mocked(createWorktree).mockClear();
    const id = await useSessionsStore
      .getState()
      .start(
        REPO,
        "Do it",
        "",
        "antigravity",
        "",
        undefined,
        undefined,
        "container",
      );
    expect(id).toBeNull();
    expect(createWorktree).not.toHaveBeenCalled();
    expect(toastSpy.mock.calls).toEqual([
      [CONTAINER_BLOCKED_REASON.antigravity],
    ]);
    expect(useSessionsStore.getState().creating).toBe(false);
    toastSpy.mockRestore();
  });

  it("start refuses Antigravity with no override and a stored Container setting", async () => {
    const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const { createWorktree } = await import("@/lib/git/worktree");
    vi.mocked(createWorktree).mockClear();
    const read = vi.mocked(loadSettings);
    const passThrough = read.getMockImplementation();
    read.mockImplementation(async () => ({
      ...structuredClone(DEFAULT_SETTINGS),
      agentIsolation: "container",
    }));
    try {
      const id = await useSessionsStore
        .getState()
        .start(REPO, "Do it", "", "antigravity", "");
      expect(id).toBeNull();
      expect(createWorktree).not.toHaveBeenCalled();
      expect(toastSpy.mock.calls).toEqual([
        [CONTAINER_BLOCKED_REASON_IN_SETTINGS.antigravity],
      ]);
      expect(useSessionsStore.getState().creating).toBe(false);
    } finally {
      if (passThrough) read.mockImplementation(passThrough);
      toastSpy.mockRestore();
    }
  });

  it("Antigravity on Worktree starts", async () => {
    await startAndFinish("worktree", "antigravity");
    expect(runs[0]?.args.agent).toBe("antigravity");
  });

  it("a best-of-N run of Claude and Antigravity under Container starts only Claude", async () => {
    const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const ids = await useSessionsStore.getState().startEnsemble(
      REPO,
      "Do it",
      [
        { agent: "claude", model: "", effort: "" },
        { agent: "antigravity", model: "", effort: "" },
      ],
      undefined,
      "container",
    );
    expect(ids).toEqual(["wt-1"]);
    expect(runs.map((r) => r.args.agent)).toEqual(["claude"]);
    expect(toastSpy.mock.calls).toEqual([
      [CONTAINER_BLOCKED_REASON.antigravity],
    ]);
    toastSpy.mockRestore();
  });
});

describe("sessions store: a settings read that fails", () => {
  it("starts nothing without an override, and an explicit override still starts", async () => {
    const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const { createWorktree } = await import("@/lib/git/worktree");
    vi.mocked(createWorktree).mockClear();
    const read = vi.mocked(loadSettings);
    const passThrough = read.getMockImplementation();
    read.mockImplementation(async () => {
      throw new Error("settings unreadable");
    });
    try {
      const id = await useSessionsStore
        .getState()
        .start(REPO, "Do it", "", "opencode", "");
      expect(id).toBeNull();
      expect(createWorktree).not.toHaveBeenCalled();
      expect(runs).toEqual([]);
      expect(useSessionsStore.getState().sessions).toEqual([]);
      expect(useSessionsStore.getState().creating).toBe(false);
      expect(toastSpy.mock.calls).toEqual([
        [
          "Couldn't read your settings, so the session was not started. Try again.",
        ],
      ]);

      await startAndFinish("worktree");
      expect(createWorktree).toHaveBeenCalledTimes(1);
    } finally {
      if (passThrough) read.mockImplementation(passThrough);
      toastSpy.mockRestore();
    }
  });
});

describe("sessions store: a run that rejects", () => {
  /** Starts a session whose run waits, unwatched; returns the run's reject. */
  async function startRejectable(agent: AgentKind) {
    let reject!: (e: unknown) => void;
    vi.mocked(runAgentSession).mockImplementationOnce(
      (args) =>
        new Promise<ReviewEvent | null>((_, rej) => {
          runs.push({ args, finish: () => undefined });
          reject = rej;
        }),
    );
    const id = await useSessionsStore
      .getState()
      .start(REPO, "Do it", "", agent, "", undefined, undefined, "worktree");
    expect(id).toBe("wt-1");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    return (e: unknown) => reject(e);
  }

  beforeEach(() => {
    vi.mocked(isWatchingAgentSurface).mockReturnValue(false);
    vi.mocked(emitNotification).mockClear();
    vi.mocked(appendResult).mockClear();
  });
  afterEach(() => {
    vi.mocked(isWatchingAgentSurface).mockReturnValue(true);
  });

  for (const agent of ["opencode", "antigravity", "claude"] as const) {
    it(`a ${agent} turn stopped before its run rejects stays Cancelled., with no failure notice`, async () => {
      const reject = await startRejectable(agent);
      await useSessionsStore.getState().cancel("wt-1");
      reject(new Error("the agent could not start"));
      await vi.waitFor(() => expect(appendResult).toHaveBeenCalled());
      expect(find("wt-1")?.turns[0]).toMatchObject({
        status: "error",
        error: "Cancelled.",
      });
      expect(find("wt-1")?.running).toBe(false);
      expect(emitNotification).not.toHaveBeenCalled();
    });
  }

  const lateTerminals: [string, ReviewEvent][] = [
    [
      "error event",
      {
        kind: "error",
        message: "the agent was killed",
        partialText: null,
        timedOut: false,
      },
    ],
    [
      "errored done",
      { kind: "done", text: "the agent was killed", isError: true, costUsd: 0 },
    ],
  ];
  for (const [name, event] of lateTerminals) {
    it(`a turn stopped before a late ${name} arrives stays Cancelled., with no failure notice`, async () => {
      await useSessionsStore
        .getState()
        .start(
          REPO,
          "Do it",
          "",
          "opencode",
          "",
          undefined,
          undefined,
          "worktree",
        );
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      const run = runs[0];
      if (!run) throw new Error("runAgentSession was not called");
      await useSessionsStore.getState().cancel("wt-1");
      run.args.onEvent(event);
      run.finish();
      await vi.waitFor(() => expect(appendResult).toHaveBeenCalled());
      expect(find("wt-1")?.turns[0]).toMatchObject({
        status: "error",
        error: "Cancelled.",
      });
      expect(find("wt-1")?.running).toBe(false);
      expect(emitNotification).not.toHaveBeenCalled();
    });
  }

  it("a running turn whose run rejects shows the error and notifies", async () => {
    const reject = await startRejectable("opencode");
    reject(new Error("the agent could not start"));
    await vi.waitFor(() => expect(appendResult).toHaveBeenCalled());
    expect(find("wt-1")?.turns[0]).toMatchObject({
      status: "error",
      error: "the agent could not start",
    });
    expect(vi.mocked(emitNotification).mock.calls[0]?.[0]).toMatchObject({
      row: { title: "Agent failed" },
    });
  });
});

describe("sessions store: what runs in the worktree stops before it is deleted", () => {
  it("discard releases the folder, its shell included, before the delete, then forgets", async () => {
    await startAndFinish("worktree");
    const gate = deferred();
    vi.mocked(releaseFolder).mockImplementationOnce(async (folder) => {
      log.push(`release:${folder}`);
      await gate.promise;
      return releaseHandle(folder);
    });
    const discarding = useSessionsStore.getState().discard("wt-1");
    await tick();
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(log).toEqual([`release:${WT}`]);
    gate.resolve();
    await discarding;
    expect(log).toEqual([`release:${WT}`, "removeWorktree", `forget:${WT}`]);
    expect(find("wt-1")).toBeUndefined();
  });

  it("a container discard releases after the container stop", async () => {
    await startAndFinish("container");
    vi.mocked(stopTestContainer).mockImplementationOnce(async () => {
      log.push("stopContainer");
    });
    await useSessionsStore.getState().discard("wt-1");
    expect(log).toEqual([
      "stopContainer",
      `release:${WT}`,
      "removeWorktree",
      `forget:${WT}`,
    ]);
  });

  it("a rejected removal forgets nothing and keeps the session", async () => {
    await startAndFinish("worktree");
    const boom = new Error("the worktree is in use");
    vi.mocked(removeWorktree).mockImplementationOnce(async () => {
      log.push("removeWorktree");
      throw boom;
    });
    await useSessionsStore.getState().discard("wt-1");
    expect(log).toEqual([`release:${WT}`, "removeWorktree"]);
    expect(forgetSpy).not.toHaveBeenCalled();
    expect(find("wt-1")).toBeDefined();
    expect(useSessionsStore.getState().busyId).toBeNull();
    expect(vi.mocked(toastError).mock.calls).toEqual([[boom]]);
  });

  it("a rejected release never deletes, forgets nothing and keeps the session", async () => {
    await startAndFinish("worktree");
    const boom = new Error("the task did not stop");
    vi.mocked(releaseFolder).mockRejectedValueOnce(boom);
    await useSessionsStore.getState().discard("wt-1");
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
    expect(find("wt-1")).toBeDefined();
    expect(useSessionsStore.getState().busyId).toBeNull();
    expect(vi.mocked(toastError).mock.calls).toEqual([[boom]]);
  });

  it("keep with a squash releases first, then squashes and deletes, then forgets", async () => {
    useSessionsStore.setState({
      sessions: [seeded("k", { headHash: "head" })],
    });
    vi.mocked(squashWorktree).mockImplementationOnce(async () => {
      log.push("squash");
      return true;
    });
    await useSessionsStore.getState().keep("k", true);
    expect(log).toEqual([
      "release:C:/wt/k",
      "squash",
      "removeWorktree",
      "forget:C:/wt/k",
    ]);
    expect(find("k")?.kept).toBe(true);
  });

  it("a failed squash after the release deletes nothing, forgets nothing and lifts the hold", async () => {
    useSessionsStore.setState({
      sessions: [seeded("k", { headHash: "head" })],
    });
    const boom = new Error("squash failed");
    vi.mocked(squashWorktree).mockRejectedValueOnce(boom);
    await useSessionsStore.getState().keep("k", true);
    expect(log).toEqual(["release:C:/wt/k"]);
    expect(forgetSpy).not.toHaveBeenCalled();
    expect(releaseHandles.at(-1)?.done).toHaveBeenCalledTimes(1);
    expect(endSessionShell).not.toHaveBeenCalled();
    expect(find("k")?.kept).toBe(false);
    expect(vi.mocked(toastError).mock.calls).toEqual([[boom]]);
  });

  it("a rejected removal on keep forgets nothing", async () => {
    useSessionsStore.setState({ sessions: [seeded("k")] });
    vi.mocked(removeWorktree).mockImplementationOnce(async () => {
      log.push("removeWorktree");
      throw new Error("in use");
    });
    await useSessionsStore.getState().keep("k", false);
    expect(log).toEqual(["release:C:/wt/k", "removeWorktree"]);
    expect(find("k")?.kept).toBe(false);
    expect(useSessionsStore.getState().busyId).toBeNull();
  });

  it("deleting a kept session ends its shell without a release or a forget", () => {
    useSessionsStore.setState({ sessions: [seeded("k", { kept: true })] });
    useSessionsStore.getState().deleteSession("k");
    expect(log).toEqual(["end:k"]);
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
    expect(find("k")).toBeUndefined();
  });

  it("a rejected shell end is toasted, and the record still goes", async () => {
    useSessionsStore.setState({ sessions: [seeded("k", { kept: true })] });
    const gone = new Error("gone");
    vi.mocked(endSessionShell).mockRejectedValueOnce(gone);
    useSessionsStore.getState().deleteSession("k");
    await tick();
    expect(find("k")).toBeUndefined();
    expect(toastError).toHaveBeenCalledExactlyOnceWith(gone);
  });

  it("a keep git is certain to refuse shows that refusal, stopping nothing and running no git", async () => {
    useSessionsStore.setState({ sessions: [seeded("k")] });
    const refusal = { kind: "git", message: "fatal: refused", code: 128 };
    vi.mocked(certainRemoveRefusal).mockResolvedValueOnce(refusal as never);
    await useSessionsStore.getState().keep("k", false);
    expect(toastError).toHaveBeenCalledExactlyOnceWith(refusal);
    expect(log).toEqual([]);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(find("k")?.kept).toBe(false);
    expect(useSessionsStore.getState().busyId).toBeNull();
  });

  describe("keep over what it would lose or rewrite", () => {
    const onBranch = (name: string | null, ...entries: Partial<FileEntry>[]) =>
      ({
        branch: { oid: "head", name },
        entries: entries.map((e) => ({ staged: null, unstaged: null, ...e })),
      }) as RepoStatus;
    const holding = (...entries: Partial<FileEntry>[]) =>
      onBranch("gd/session/k", ...entries);
    const fresh = (path: string) => ({ path, unstaged: "untracked" as const });
    const edited = (path: string) => ({ path, unstaged: "modified" as const });
    const ONE =
      "This session's worktree has 1 file whose edits aren't committed. Send the agent a message to commit them, or commit them yourself, then keep the session.";
    const TWO =
      "This session's worktree has 2 files whose edits aren't committed. Send the agent a message to commit them, or commit them yourself, then keep the session.";
    const ON_SCRATCH =
      "This session's worktree is on scratch, not on the session's own branch, so its latest work may not be on gd/session/k. Bring any work over and switch the worktree back to gd/session/k, then keep the session.";
    const DETACHED =
      "This session's worktree isn't on the session's own branch, so its latest work may not be on gd/session/k. Bring any work over and switch the worktree back to gd/session/k, then keep the session.";
    const refusals = () =>
      vi.mocked(toastError).mock.calls.map(([e]) => presentError(e).summary);
    beforeEach(() => {
      vi.mocked(squashWorktree).mockClear();
      useSessionsStore.setState({
        sessions: [
          seeded("k", { headHash: "head", ensembleId: "e" }),
          seeded("sibling", { ensembleId: "e" }),
        ],
      });
    });
    const expectUntouched = () => {
      expect(squashWorktree).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(find("k")?.kept).toBe(false);
      expect(find("sibling")).toBeDefined();
      expect(useSessionsStore.getState().busyId).toBeNull();
    };

    it.each([
      ["a new file, with a squash", true, [fresh("a")], ONE],
      ["an edit, with a squash", true, [edited("a")], ONE],
      ["an edit, with no squash", false, [edited("a")], ONE],
      ["both kinds", false, [edited("a"), fresh("b")], TWO],
      [
        "a staged edit edited again",
        true,
        [
          {
            path: "a",
            staged: "modified" as const,
            unstaged: "modified" as const,
          },
        ],
        ONE,
      ],
      ["one path listed twice", true, [edited("a"), fresh("a")], ONE],
    ])(
      "%s refuses before anything stops",
      async (_case, squash, list, text) => {
        vi.mocked(gitStatus).mockResolvedValueOnce(holding(...list));
        await useSessionsStore.getState().keepWinner("k", squash);
        expect(refusals()).toEqual([text]);
        expect(releaseFolder).not.toHaveBeenCalled();
        expectUntouched();
      },
    );

    it.each([
      ["with a squash on another branch", true, "scratch", ON_SCRATCH],
      ["with a squash on a detached head", true, null, DETACHED],
      ["with no squash on another branch", false, "scratch", ON_SCRATCH],
      ["with no squash on a detached head", false, null, DETACHED],
    ])(
      "a keep %s refuses, before and after the stop",
      async (_case, squash, name, text) => {
        // Ahead of the loose edits, whose advice would commit onto that branch.
        vi.mocked(gitStatus).mockResolvedValueOnce(onBranch(name, edited("a")));
        await useSessionsStore.getState().keepWinner("k", squash);
        expect(releaseFolder).not.toHaveBeenCalled();
        expectUntouched();
        vi.mocked(gitStatus)
          .mockResolvedValueOnce(holding())
          .mockResolvedValueOnce(onBranch(name));
        await useSessionsStore.getState().keepWinner("k", squash);
        expect(refusals()).toEqual([text, text]);
        expect(log).toEqual(["release:C:/wt/k"]);
        expectUntouched();
      },
    );

    it("a file the squash's own hook left refuses before the removal", async () => {
      vi.mocked(gitStatus)
        .mockResolvedValueOnce(holding())
        .mockResolvedValueOnce(holding())
        .mockResolvedValueOnce({
          ...holding(fresh("a")),
          branch: { oid: "squashed", name: "gd/session/k" },
        } as RepoStatus);
      await useSessionsStore.getState().keepWinner("k", true);
      expect(refusals()).toEqual([
        `This session's commits were already combined into one. ${ONE}`,
      ]);
      expect(squashWorktree).toHaveBeenCalledTimes(1);
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(find("k")?.headHash).toBe("squashed");
      expect(releaseHandles.at(-1)?.done).toHaveBeenCalledTimes(1);
      expect(find("k")?.kept).toBe(false);
      expect(find("sibling")).toBeDefined();
      expect(useSessionsStore.getState().busyId).toBeNull();
    });

    it("one written by what ran inside refuses after the stop, before the squash", async () => {
      vi.mocked(gitStatus)
        .mockResolvedValueOnce(holding())
        .mockResolvedValueOnce(holding(fresh("a")));
      await useSessionsStore.getState().keepWinner("k", true);
      expect(refusals()).toEqual([ONE]);
      expect(log).toEqual(["release:C:/wt/k"]);
      expect(releaseHandles.at(-1)?.done).toHaveBeenCalledTimes(1);
      expectUntouched();
    });

    it.each([
      ["before the stop", 0],
      ["after it", 1],
    ])("a failed read %s refuses with its own error", async (_case, reads) => {
      const boom = new Error("no git");
      if (reads === 1) vi.mocked(gitStatus).mockResolvedValueOnce(holding());
      vi.mocked(gitStatus).mockRejectedValueOnce(boom);
      await useSessionsStore.getState().keep("k", true);
      expect(vi.mocked(toastError).mock.calls).toEqual([[boom]]);
      expect(releaseFolder).toHaveBeenCalledTimes(reads);
      expectUntouched();
    });

    // No squash can run in a folder that is gone, so the turns' commits stay.
    it.each([
      ["gone", false, 0],
      ["gone, with a squash asked for", true, 0],
      ["gone since the first look, with a squash asked for", true, 1],
    ])("a folder that is %s keeps the session", async (_case, squash, seen) => {
      if (seen === 1) vi.mocked(gitStatus).mockResolvedValueOnce(holding());
      vi.mocked(gitStatus).mockRejectedValue(new Error("no such folder"));
      vi.mocked(pathKind).mockResolvedValue("missing");
      await useSessionsStore.getState().keep("k", squash);
      expect(toastError).not.toHaveBeenCalled();
      expect(vi.mocked(pathKind).mock.calls).toEqual(
        Array(2 - seen).fill(["C:/wt", "k"]),
      );
      expect(squashWorktree).not.toHaveBeenCalled();
      expect(log).toEqual([
        "release:C:/wt/k",
        "removeWorktree",
        "forget:C:/wt/k",
      ]);
      expect(find("k")?.kept).toBe(true);
    });

    it.each<[string, () => void]>([
      [
        "a folder that is there but unreadable",
        () => vi.mocked(pathKind).mockResolvedValue("dir"),
      ],
      [
        "a folder that can't be looked up",
        () => vi.mocked(pathKind).mockRejectedValue(new Error("denied")),
      ],
    ])("%s refuses with the status read's error", async (_case, arrange) => {
      const boom = new Error("no git");
      vi.mocked(gitStatus).mockRejectedValue(boom);
      arrange();
      await useSessionsStore.getState().keep("k", false);
      expect(pathKind).toHaveBeenCalledTimes(1);
      expect(vi.mocked(toastError).mock.calls).toEqual([[boom]]);
      expect(releaseFolder).not.toHaveBeenCalled();
      expectUntouched();
    });

    const STOPPED = (op: string) =>
      `This session's worktree is in the middle of a ${op}. Finish or abort the ${op} in a terminal, then keep the session.`;
    const OPS = [
      ["rebase", "rebasing"],
      ["merge", "merging"],
      ["cherry-pick", "cherryPicking"],
      ["revert", "reverting"],
    ] as const;
    it.each(OPS)(
      "a stopped %s replaces the advice git would refuse, for either reason",
      async (op) => {
        // Every later operation's marker is set too: the first in the order is named.
        const at = OPS.findIndex(([name]) => name === op);
        const flags = OPS.slice(at).map(([, flag]) => [flag, true]);
        vi.mocked(gitOpState).mockResolvedValue({
          ...IDLE,
          ...Object.fromEntries(flags),
        });
        for (const seen of [onBranch(null), holding(edited("a"))]) {
          vi.mocked(gitStatus).mockResolvedValueOnce(seen);
          await useSessionsStore.getState().keep("k", true);
        }
        expect(refusals()).toEqual([STOPPED(op), STOPPED(op)]);
        expect(releaseFolder).not.toHaveBeenCalled();
        expectUntouched();
      },
    );

    it("a failed look at what git is doing keeps the usual advice", async () => {
      vi.mocked(gitOpState).mockRejectedValue(new Error("no git"));
      for (const seen of [onBranch(null), holding(edited("a"))]) {
        vi.mocked(gitStatus).mockResolvedValueOnce(seen);
        await useSessionsStore.getState().keep("k", true);
      }
      expect(refusals()).toEqual([DETACHED, ONE]);
      expectUntouched();
    });

    it("staged leftovers with no squash to take them name the way out", async () => {
      vi.mocked(gitStatus).mockResolvedValueOnce(
        holding({ path: "s", staged: "added" }),
      );
      await useSessionsStore.getState().keep("k", false);
      expect(refusals()).toEqual([ONE]);
      expect(releaseFolder).not.toHaveBeenCalled();
      expectUntouched();
    });

    describe("a folder a blocked removal left behind", () => {
      const NOT_A_REPO = new Error("not a git repository");
      const left = (leftover?: "empty" | "files") =>
        vi.mocked(worktreeRemoveRefusal).mockResolvedValue({
          locked: null,
          lockReason: null,
          dirty: null,
          submodules: null,
          leftover,
        } satisfies WorktreeRemoveRefusal);
      const keep = () => useSessionsStore.getState().keep("k", true);

      it("keeps when it is empty, squashing nothing", async () => {
        vi.mocked(gitStatus).mockRejectedValue(NOT_A_REPO);
        left("empty");
        await keep();
        expect(toastError).not.toHaveBeenCalled();
        expect(squashWorktree).not.toHaveBeenCalled();
        expect(vi.mocked(removeWorktree).mock.calls).toEqual([
          [REPO, "C:/wt/k", null, false, null, true],
        ]);
        expect(find("k")?.kept).toBe(true);
      });

      it("refuses with git's error when the read names no leftover", async () => {
        vi.mocked(gitStatus).mockRejectedValue(NOT_A_REPO);
        left(undefined);
        await keep();
        expect(vi.mocked(toastError).mock.calls).toEqual([[NOT_A_REPO]]);
        expectUntouched();
      });

      it("never deletes files after its own blocked removal, and finishes once the folder is gone", async () => {
        const held = { kind: "command", message: "Close any program" };
        vi.mocked(removeWorktree).mockRejectedValueOnce(held);
        await keep();
        expect(vi.mocked(toastError).mock.calls).toEqual([[held]]);
        expect(find("k")?.kept).toBe(false);
        vi.mocked(gitStatus).mockRejectedValue(NOT_A_REPO);
        left("files");
        await keep();
        expect(refusals().slice(1)).toEqual([
          "Git has already removed this session's worktree, but there are still files in its folder, C:/wt/k. Move out what you need, delete the folder, then keep the session again.",
        ]);
        expect(removeWorktree).toHaveBeenCalledTimes(1);
        expect(find("k")?.kept).toBe(false);
        vi.mocked(pathKind).mockResolvedValue("missing");
        await keep();
        expect(toastError).toHaveBeenCalledTimes(2);
        expect(find("k")?.kept).toBe(true);
        // The squash ran once, before the first removal.
        expect(squashWorktree).toHaveBeenCalledTimes(1);
      });
    });

    it("a failed look after a squash that combined nothing doesn't say it did", async () => {
      vi.mocked(squashWorktree).mockResolvedValueOnce(false);
      vi.mocked(gitStatus)
        .mockResolvedValueOnce(holding())
        .mockResolvedValueOnce(holding())
        .mockResolvedValueOnce(holding(fresh("a")));
      await useSessionsStore.getState().keep("k", true);
      expect(refusals()).toEqual([ONE]);
      expect(removeWorktree).not.toHaveBeenCalled();
    });

    it("staged leftovers alone still squash and keep", async () => {
      const staged = holding({ path: "s", staged: "added" });
      vi.mocked(gitStatus)
        .mockResolvedValueOnce(staged)
        .mockResolvedValueOnce(staged);
      await useSessionsStore.getState().keep("k", true);
      expect(toastError).not.toHaveBeenCalled();
      expect(vi.mocked(squashWorktree).mock.calls).toEqual([
        ["C:/wt/k", "base", expect.any(String), "gd/session/k"],
      ]);
      expect(find("k")?.kept).toBe(true);
    });

    it("a discard reads nothing and takes them", async () => {
      vi.mocked(gitStatus).mockClear();
      await useSessionsStore.getState().discard("k");
      expect(gitStatus).not.toHaveBeenCalled();
      expect(find("k")).toBeUndefined();
    });
  });

  it("a keep before a stopped run settles does nothing, and discards no sibling", async () => {
    const info = vi.spyOn(toast, "info").mockImplementation(() => 0);
    try {
      await useSessionsStore
        .getState()
        .start(REPO, "Do it", "", "opencode", "", "e", undefined, "worktree");
      await vi.waitFor(() => expect(runs).toHaveLength(1));
      useSessionsStore.setState((st) => ({
        sessions: [...st.sessions, seeded("sibling", { ensembleId: "e" })],
      }));
      await useSessionsStore.getState().cancel("wt-1");
      await useSessionsStore.getState().keepWinner("wt-1", true);
      expect(info.mock.calls).toEqual([
        [
          "GitDesktop is still saving this session's last turn. Try again in a moment.",
        ],
      ]);
      expect(log).toEqual([]);
      expect(find("wt-1")?.kept).toBe(false);
      expect(find("sibling")).toBeDefined();
      expect(useSessionsStore.getState().busyId).toBeNull();

      runs[0]?.finish();
      await tick();
      await useSessionsStore.getState().keepWinner("wt-1", false);
      expect(info.mock.calls.slice(1)).toEqual([]);
      expect(find("wt-1")?.kept).toBe(true);
      expect(find("sibling")).toBeUndefined();
    } finally {
      info.mockRestore();
    }
  });

  it("keepWinner discards failed and stopped arms with uncommitted edits, never a running one", async () => {
    const ended = (error: string) => ({
      prompt: "Do it",
      narration: "",
      status: "error" as const,
      statusText: "",
      commitHash: null,
      costUsd: null,
      error,
    });
    useSessionsStore.setState({
      sessions: [
        seeded("a", { ensembleId: "e", headHash: "h1" }),
        seeded("failed", { ensembleId: "e", turns: [ended("boom")] }),
        seeded("stopped", { ensembleId: "e", turns: [ended("Cancelled.")] }),
        seeded("busy", { ensembleId: "e", running: true }),
      ],
    });
    // Every loser's worktree holds edits, a new file included.
    vi.mocked(gitStatus).mockImplementation(
      async (path) =>
        ({
          branch: { oid: "base", name: `gd/session/${path.split("/").pop()}` },
          entries:
            path === "C:/wt/a"
              ? []
              : [
                  { path: "t", staged: null, unstaged: "modified" },
                  { path: "n", staged: null, unstaged: "untracked" },
                ],
        }) as unknown as RepoStatus,
    );
    await useSessionsStore.getState().keepWinner("a", false);
    // The winner keeps its branch; each loser goes by force, branch included.
    expect(vi.mocked(removeWorktree).mock.calls).toEqual([
      [REPO, "C:/wt/a", null, false, null, true],
      [REPO, "C:/wt/failed", "gd/session/failed", true, null, false],
      [REPO, "C:/wt/stopped", "gd/session/stopped", true, null, false],
    ]);
    expect(
      useSessionsStore.getState().sessions.map((s) => [s.id, s.kept]),
    ).toEqual([
      ["a", true],
      ["busy", false],
    ]);
  });

  it("keepWinner's sibling discards each release their own worktree", async () => {
    useSessionsStore.setState({
      sessions: [
        seeded("a", { ensembleId: "e" }),
        seeded("b", { ensembleId: "e" }),
        seeded("c", { ensembleId: "e" }),
      ],
    });
    await useSessionsStore.getState().keepWinner("a", false);
    expect(log).toEqual([
      "release:C:/wt/a",
      "removeWorktree",
      "forget:C:/wt/a",
      "release:C:/wt/b",
      "removeWorktree",
      "forget:C:/wt/b",
      "release:C:/wt/c",
      "removeWorktree",
      "forget:C:/wt/c",
    ]);
    expect(useSessionsStore.getState().sessions.map((s) => s.id)).toEqual([
      "a",
    ]);
  });

  /** Keeps arm "a", setting arm `id`'s `running` while a's folder is released. */
  async function keepWhile(id: string, running: boolean) {
    vi.mocked(releaseFolder).mockImplementationOnce(async (folder) => {
      useSessionsStore.setState({
        sessions: useSessionsStore
          .getState()
          .sessions.map((s) => (s.id === id ? { ...s, running } : s)),
      });
      return releaseHandle(folder);
    });
    await useSessionsStore.getState().keepWinner("a", false);
  }

  it("keepWinner leaves an arm that finishes while the keep runs", async () => {
    useSessionsStore.setState({
      sessions: [
        seeded("a", { ensembleId: "e" }),
        seeded("confirmed", { ensembleId: "e" }),
        seeded("late", { ensembleId: "e", running: true }),
      ],
    });
    await keepWhile("late", false);
    expect(useSessionsStore.getState().sessions.map((s) => s.id)).toEqual([
      "a",
      "late",
    ]);
    expect(find("late")?.running).toBe(false);
    expect(vi.mocked(removeWorktree).mock.calls.map((c) => c[1])).toEqual([
      "C:/wt/a",
      "C:/wt/confirmed",
    ]);
  });

  it.each(["took another turn", "has a stopped run still settling"])(
    "keepWinner leaves a confirmed arm that %s",
    async (why) => {
      const { send, cancel, keepWinner } = useSessionsStore.getState();
      const info = vi.spyOn(toast, "info").mockImplementation(() => 0);
      useSessionsStore.setState({
        sessions: [
          seeded("a", { ensembleId: "e" }),
          seeded("ran", { ensembleId: "e" }),
          seeded("confirmed", { ensembleId: "e" }),
        ],
      });
      const run = async () => {
        const sent = send("ran", "more");
        await vi.waitFor(() => expect(runs).toHaveLength(1));
        return sent;
      };
      if (why === "took another turn")
        vi.mocked(releaseFolder).mockImplementationOnce(async (folder) => {
          const sent = run();
          await vi.waitFor(() => expect(runs).toHaveLength(1));
          runs[0].finish();
          await sent;
          return releaseHandle(folder);
        });
      else {
        void run();
        await vi.waitFor(() => expect(runs).toHaveLength(1));
        await cancel("ran");
      }
      await keepWinner("a", false);
      const said = info.mock.calls;
      info.mockRestore();
      expect(find("ran")?.running).toBe(false);
      expect(vi.mocked(removeWorktree).mock.calls.map((c) => c[1])).toEqual([
        "C:/wt/a",
        "C:/wt/confirmed",
      ]);
      expect(said).toEqual([
        [
          "1 session wasn't discarded, because its agent was still working after you confirmed.",
        ],
      ]);
    },
  );

  it("keepWinner leaves a confirmed arm that is running again", async () => {
    useSessionsStore.setState({
      sessions: [
        seeded("a", { ensembleId: "e" }),
        seeded("again", { ensembleId: "e" }),
        seeded("confirmed", { ensembleId: "e" }),
      ],
    });
    await keepWhile("again", true);
    expect(useSessionsStore.getState().sessions.map((s) => s.id)).toEqual([
      "a",
      "again",
    ]);
    expect(vi.mocked(removeWorktree).mock.calls.map((c) => c[1])).toEqual([
      "C:/wt/a",
      "C:/wt/confirmed",
    ]);
  });
});
