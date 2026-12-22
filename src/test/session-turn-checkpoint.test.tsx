import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabPanel } from "@/features/repository/TabPanel";
import { appendResult } from "@/features/sessions/persistence";
import { SessionConversation } from "@/features/sessions/SessionConversation";
import { SessionChanges, SessionView } from "@/features/sessions/SessionView";
import { sessionStatus } from "@/features/sessions/status";
import {
  type AgentSession,
  type SessionTurn,
  sessionHasWork,
  transcriptWritesSettled,
  useSessionsStore,
} from "@/features/sessions/store";
import { isWatchingAgentSurface } from "@/features/sessions/watching";
import { releaseFolder } from "@/features/terminal/session-shells";
import {
  type AgentSessionArgs,
  type ReviewEvent,
  runAgentSession,
} from "@/lib/ai/agent";
import { gitBranchAheadCount, gitDiffFile, gitStatus } from "@/lib/git/api";
import type { FileDiff, FileEntry, RepoStatus } from "@/lib/git/types";
import { commitWorktreeAll, removeWorktree } from "@/lib/git/worktree";
import { dispatchAction } from "@/lib/hotkeys/handler-registry";
import { emitNotification } from "@/lib/notifications/emit";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { releaseHandle } from "./folder-release-handle";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentSession: vi.fn(),
  cancelAgentSession: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchAheadCount: vi.fn(),
  gitDiffFile: vi.fn(),
  gitStatus: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  commitWorktreeAll: vi.fn(),
  removeWorktree: vi.fn(async () => ({ branchCleanup: "deleted" })),
  resumeWorktree: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
  appendTurn: vi.fn(async () => undefined),
  appendResult: vi.fn(async () => undefined),
  removeTranscript: vi.fn(async () => undefined),
  setKept: vi.fn(async () => undefined),
}));
vi.mock("@/features/terminal/session-shells", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/terminal/session-shells")
  >()),
  releaseFolder: vi.fn(async (folder: string) => releaseHandle(folder)),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/features/sessions/watching", () => ({
  isWatchingAgentSurface: vi.fn(() => true),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/pulls/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/audit")>()),
  usePrAuditByBranch: () => new Map(),
}));
vi.mock("@/features/sessions/SessionComposer", () => ({
  SessionComposer: () => null,
}));
vi.mock("@/features/terminal/TerminalDock", () => ({
  TerminalDock: () => null,
}));
vi.mock("@/features/compare/BranchDiffView", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/compare/BranchDiffView")
  >()),
  BranchDiffView: () => <p>Branch diff view</p>,
}));
vi.mock("@/features/diff/DiffSurfaceLazy", async () => {
  const { useReportPaneSettled } = await import(
    "@/features/diff/diff-pane-hold"
  );
  function DiffSurface({ filePath }: { filePath: string }) {
    useReportPaneSettled(true);
    return <div data-open-file={filePath} />;
  }
  return { DiffSurface, DiffContent: DiffSurface };
});

interface Run {
  args: AgentSessionArgs;
  emit: (ev: ReviewEvent) => void;
  finish: () => void;
  reject: (e: unknown) => void;
}
let runs: Run[] = [];
/** Order of the commits, the persisted results and the agent starts. */
let log: string[] = [];

const REPO = "C:/repo";
const NOTE =
  "GitDesktop couldn't commit this turn's edits when it ended, so they stayed uncommitted in the session's worktree: ";
const HOOK_REFUSAL = new Error("pre-commit hook refused");

const session = (over: Partial<AgentSession> = {}): AgentSession => ({
  id: "a",
  repoPath: REPO,
  worktreePath: `C:/wt/${over.id ?? "a"}`,
  branch: `gd/session/${over.id ?? "a"}`,
  base: "base",
  headHash: "base",
  claudeSessionId: `cs-${over.id ?? "a"}`,
  model: "",
  effort: "",
  isolation: "worktree",
  agent: "claude",
  running: false,
  kept: false,
  turns: [],
  ...over,
});
const turnOf = (over: Partial<SessionTurn> = {}): SessionTurn => ({
  prompt: "earlier",
  narration: "",
  status: "done",
  statusText: "",
  commitHash: null,
  costUsd: null,
  error: null,
  ...over,
});
const status = (
  oid: string | null,
  paths: string[] = [],
  name: string | null = "gd/session/a",
): RepoStatus =>
  ({
    branch: { oid, name },
    entries: paths.map(
      (path) => ({ path, staged: null, unstaged: "modified" }) as FileEntry,
    ),
  }) as RepoStatus;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const store = () => useSessionsStore.getState();
const find = (id = "a") => store().sessions.find((s) => s.id === id);
const seed = (...sessions: AgentSession[]) =>
  useSessionsStore.setState({ sessions, activeId: sessions[0]?.id ?? null });
const failure = (message: string): ReviewEvent => ({
  kind: "error",
  message,
  partialText: null,
  timedOut: false,
});
/** Each persisted result as [seq, status, commitHash, error]. */
async function persisted() {
  await transcriptWritesSettled();
  return vi
    .mocked(appendResult)
    .mock.calls.map((c) => [c[1], c[2], c[5], c[7]]);
}
const commits = () => vi.mocked(commitWorktreeAll).mock.calls;

beforeEach(async () => {
  await transcriptWritesSettled();
  vi.clearAllMocks();
  runs = [];
  log = [];
  vi.mocked(isWatchingAgentSurface).mockReturnValue(true);
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitStatus).mockReset();
  vi.mocked(gitStatus).mockImplementation(async () => status("base"));
  vi.mocked(gitBranchAheadCount).mockReset();
  vi.mocked(gitBranchAheadCount).mockResolvedValue(1);
  vi.mocked(commitWorktreeAll).mockReset();
  vi.mocked(commitWorktreeAll).mockImplementation(async (_p, msg) => {
    log.push(`commit:${msg}`);
    return `hash-${msg}`;
  });
  vi.mocked(appendResult).mockImplementation(async (_id, seq) => {
    log.push(`result:${seq}`);
  });
  vi.mocked(runAgentSession).mockImplementation((args) => {
    log.push(`agent:${args.userPrompt}`);
    return new Promise((resolve, reject) => {
      runs.push({
        args,
        emit: args.onEvent,
        finish: () => resolve(null),
        reject,
      });
    });
  });
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: REPO, repoTab: "agent" });
  useSessionsStore.setState(useSessionsStore.getInitialState(), true);
  useSessionsStore.setState({ hydrated: true });
});

afterEach(async () => {
  // No run outlives its test: the unsettled count is module state.
  for (const r of runs) r.finish();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("a turn that fails or is stopped keeps its edits", () => {
  it("a CLI error event after edits is checkpointed", async () => {
    seed(session());
    vi.mocked(isWatchingAgentSurface).mockReturnValue(false);
    const sent = store().send("a", "one");
    runs[0].emit(failure("bad model"));
    const commit = deferred<string | null>();
    vi.mocked(commitWorktreeAll).mockImplementationOnce(() => commit.promise);
    runs[0].finish();
    await vi.waitFor(() =>
      expect(commits()).toEqual([["C:/wt/a", "one", "gd/session/a"]]),
    );
    // The session stays busy until the edits are committed.
    expect(find()?.running).toBe(true);
    commit.resolve("h1");
    await sent;
    expect(find()).toMatchObject({ headHash: "h1", running: false });
    expect(find()?.turns[0]).toMatchObject({
      status: "error",
      error: "bad model",
      commitHash: "h1",
    });
    expect(await persisted()).toEqual([[0, "error", "h1", "bad model"]]);
    expect(sessionStatus(find() as AgentSession).label).toBe("Failed");
    expect(
      vi.mocked(emitNotification).mock.calls.map(([n]) => n.row.title),
    ).toEqual(["Agent failed"]);
  });

  it("a rejected run after edits is checkpointed", async () => {
    seed(session());
    const sent = store().send("a", "one");
    runs[0].reject(new Error("spawn died"));
    await sent;
    expect(find()).toMatchObject({ headHash: "hash-one", running: false });
    expect(find()?.turns[0]).toMatchObject({
      status: "error",
      error: "spawn died",
      commitHash: "hash-one",
    });
    expect(await persisted()).toEqual([[0, "error", "hash-one", "spawn died"]]);
  });

  it("a second turn that fails moves the head past the first's commit", async () => {
    seed(session({ headHash: "h0", turns: [turnOf({ commitHash: "h0" })] }));
    const sent = store().send("a", "two");
    runs[0].emit(failure("boom"));
    runs[0].finish();
    await sent;
    expect(find()?.headHash).toBe("hash-two");
    expect(find()?.turns.map((t) => t.commitHash)).toEqual(["h0", "hash-two"]);
    expect(await persisted()).toEqual([[1, "error", "hash-two", "boom"]]);
  });

  it("a failed ensemble arm keeps its edits and leaves its siblings alone", async () => {
    seed(session({ ensembleId: "e" }), session({ id: "b", ensembleId: "e" }));
    const sent = store().send("a", "one");
    runs[0].emit(failure("boom"));
    runs[0].finish();
    await sent;
    expect(find("a")?.headHash).toBe("hash-one");
    expect(find("b")?.headHash).toBe("base");
  });

  it("a setup failure commits nothing", async () => {
    vi.mocked(loadSettings).mockResolvedValueOnce({
      mcpServers: [{ id: "srv", scope: 7 }],
    } as never);
    seed(session({ mcpServers: ["srv"] }));
    await store().send("a", "one");
    expect(runs).toHaveLength(0);
    expect(find()?.turns[0]).toMatchObject({
      status: "error",
      commitHash: null,
    });
    expect(commits()).toEqual([]);
  });

  it("a stopped turn is checkpointed once its run settles", async () => {
    seed(session());
    vi.mocked(isWatchingAgentSurface).mockReturnValue(false);
    const sent = store().send("a", "one");
    await store().cancel("a");
    expect(find()?.running).toBe(false);
    expect(commits()).toEqual([]);
    runs[0].finish();
    await sent;
    expect(commits()).toEqual([["C:/wt/a", "one", "gd/session/a"]]);
    expect(find()?.headHash).toBe("hash-one");
    expect(find()?.turns[0]).toMatchObject({
      status: "error",
      error: "Cancelled.",
      commitHash: "hash-one",
    });
    expect(await persisted()).toEqual([[0, "error", "hash-one", "Cancelled."]]);
    expect(sessionStatus(find() as AgentSession).label).toBe("Ready to review");
    expect(emitNotification).not.toHaveBeenCalled();
  });

  it("Stop, re-send: the next turn's start commits the leftovers, once", async () => {
    seed(session());
    const first = store().send("a", "one");
    await store().cancel("a");
    void store().send("a", "two");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    runs[0].finish();
    await first;
    expect(commits()).toEqual([["C:/wt/a", "one", "gd/session/a"]]);
    expect(find()?.turns.map((t) => t.commitHash)).toEqual(["hash-one", null]);
    expect(find()).toMatchObject({ headHash: "hash-one", running: true });
    // Written by the next turn's start, then again by the stopped run as it settles.
    const row = [0, "error", "hash-one", "Cancelled."];
    expect(await persisted()).toEqual([row, row]);
  });

  it("a re-send during a stopped turn's checkpoint waits for it, not a second one", async () => {
    seed(session());
    const commit = deferred<string | null>();
    vi.mocked(commitWorktreeAll).mockImplementationOnce(() => commit.promise);
    const first = store().send("a", "one");
    await store().cancel("a");
    runs[0].finish();
    await vi.waitFor(() => expect(commits()).toHaveLength(1));
    void store().send("a", "two");
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toHaveLength(1);
    commit.resolve("h1");
    await first;
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(commits()).toHaveLength(1);
    expect(find()?.turns.map((t) => t.commitHash)).toEqual(["h1", null]);
    expect(find()?.running).toBe(true);
  });

  it("a Stop while the leftovers are committed spawns nothing", async () => {
    seed(session({ turns: [turnOf({ status: "error", error: "boom" })] }));
    const commit = deferred<string | null>();
    vi.mocked(commitWorktreeAll).mockImplementationOnce(() => commit.promise);
    const sent = store().send("a", "two");
    await store().cancel("a");
    commit.resolve("h0");
    await sent;
    expect(runs).toHaveLength(0);
    expect(commits()).toHaveLength(1);
    expect(find()?.turns.map((t) => t.commitHash)).toEqual(["h0", null]);
    expect(find()?.turns[1].error).toBe("Cancelled.");
  });

  const interrupted = () =>
    session({
      turns: [turnOf({ status: "error", error: "Interrupted by restart." })],
    });

  it("a restored interrupted turn's leftovers land under it before the agent starts", async () => {
    seed(interrupted());
    expect(commits()).toEqual([]);
    void store().send("a", "two");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    await transcriptWritesSettled();
    expect(log).toEqual(["commit:earlier", "result:0", "agent:two"]);
    expect(find()?.turns.map((t) => t.commitHash)).toEqual([
      "hash-earlier",
      null,
    ]);
    expect(find()?.headHash).toBe("hash-earlier");
    expect(await persisted()).toEqual([
      [0, "error", "hash-earlier", "Interrupted by restart."],
    ]);
  });

  const LEFT =
    "GitDesktop couldn't commit the edits an earlier turn left, so they are still uncommitted in the session's worktree: ";
  const OFF_BRANCH =
    "This session's worktree is on scratch, not on the session's own branch, so its edits weren't committed. Switch it back to gd/session/a, then send a message.";

  it.each(["finished", "failed", "stopped"])(
    "an off-branch refusal on a %s turn is told once, and nothing is re-sent",
    async (end) => {
      seed(session());
      vi.mocked(commitWorktreeAll).mockRejectedValue({
        kind: "command",
        message: OFF_BRANCH,
      });
      const sent = store().send("a", "one");
      if (end === "stopped") await store().cancel("a");
      if (end === "failed") runs[0].emit(failure("boom"));
      runs[0].finish();
      await sent;
      expect(find()).toMatchObject({ headHash: "base", running: false });
      if (end === "finished")
        expect(find()?.turns[0]).toMatchObject({
          status: "error",
          error: OFF_BRANCH,
        });
      else
        expect(find()?.turns[0].segments).toEqual([
          { type: "note", text: NOTE + OFF_BRANCH },
        ]);
      await flush();
      expect(runs).toHaveLength(1);
      // The next message's own try is refused too: that turn has said so already.
      void store().send("a", "two");
      await vi.waitFor(() => expect(runs).toHaveLength(2));
      expect(commits().map((c) => c[1])).toEqual(["one", "one"]);
      expect(find()?.turns[1].segments).toEqual([]);
    },
  );

  it("a refusal there still starts the agent and persists nothing", async () => {
    seed(interrupted());
    vi.mocked(commitWorktreeAll).mockRejectedValueOnce(HOOK_REFUSAL);
    void store().send("a", "two");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(find()?.turns[0].commitHash).toBeNull();
    expect(find()?.turns[0].segments).toBeUndefined();
    // The interrupted turn never told the user, so the new one does.
    expect(find()?.turns[1].segments).toEqual([
      { type: "note", text: `${LEFT}pre-commit hook refused` },
    ]);
    expect(await persisted()).toEqual([]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("a stopped turn refused over conflicts keeps its note, and the next turn starts", async () => {
    seed(session());
    const message =
      "Git still has unresolved conflicts in 2 files, so nothing was committed.";
    vi.mocked(commitWorktreeAll).mockRejectedValue({
      kind: "command",
      message,
    });
    const first = store().send("a", "one");
    await store().cancel("a");
    runs[0].finish();
    await first;
    const note = [{ type: "note", text: NOTE + message }];
    expect(find()?.turns[0]).toMatchObject({
      error: "Cancelled.",
      commitHash: null,
      segments: note,
    });
    void store().send("a", "two");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(find()?.turns[0].segments).toEqual(note);
    expect(find()?.running).toBe(true);
  });

  it("nothing to commit there persists nothing", async () => {
    seed(interrupted());
    vi.mocked(commitWorktreeAll).mockResolvedValueOnce(null);
    void store().send("a", "two");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(find()?.headHash).toBe("base");
    expect(await persisted()).toEqual([]);
  });

  it.each([
    ["failed", "boom"],
    ["stopped", "Cancelled."],
  ])(
    "a refused checkpoint on a %s turn keeps its error and says so",
    async (kind, error) => {
      seed(session());
      vi.mocked(commitWorktreeAll).mockRejectedValueOnce(HOOK_REFUSAL);
      const sent = store().send("a", "one");
      if (kind === "stopped") await store().cancel("a");
      else runs[0].emit(failure("boom"));
      runs[0].finish();
      await sent;
      expect(find()).toMatchObject({ headHash: "base", running: false });
      expect(find()?.turns[0]).toMatchObject({
        status: "error",
        error,
        commitHash: null,
        segments: [{ type: "note", text: `${NOTE}pre-commit hook refused` }],
      });
      expect(await persisted()).toEqual([[0, "error", null, error]]);
      expect(vi.mocked(appendResult).mock.calls[0][4]).toEqual(
        find()?.turns[0].segments,
      );
      expect(sessionStatus(find() as AgentSession).label).toBe(
        kind === "stopped" ? "Stopped" : "Failed",
      );
    },
  );

  it("a session kept before its stopped run settles is not checkpointed", async () => {
    seed(session({ headHash: "h0", turns: [turnOf({ commitHash: "h0" })] }));
    const sent = store().send("a", "two");
    await store().cancel("a");
    seed({ ...(find() as AgentSession), kept: true });
    runs[0].finish();
    await sent;
    expect(commits()).toEqual([]);
    expect(find()?.turns[1]).toMatchObject({
      error: "Cancelled.",
      commitHash: null,
      segments: [],
    });
    expect(await persisted()).toEqual([[1, "error", null, "Cancelled."]]);
  });

  it("a checkpoint that fails on a session kept meanwhile adds no note", async () => {
    seed(session({ headHash: "h0", turns: [turnOf({ commitHash: "h0" })] }));
    const commit = deferred<string | null>();
    vi.mocked(commitWorktreeAll).mockImplementationOnce(() => commit.promise);
    const sent = store().send("a", "two");
    await store().cancel("a");
    runs[0].finish();
    await vi.waitFor(() => expect(commits()).toHaveLength(1));
    seed({ ...(find() as AgentSession), kept: true });
    commit.reject(new Error("no such folder"));
    await sent;
    expect(find()?.turns[1].segments).toEqual([]);
  });

  it("a stopped run that settles under a newer one commits nothing", async () => {
    seed(session());
    vi.mocked(commitWorktreeAll).mockResolvedValue(null);
    const first = store().send("a", "one");
    await store().cancel("a");
    void store().send("a", "two");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    // The pre-send step found a clean tree, so turn 0 still has no hash.
    expect(commits()).toEqual([["C:/wt/a", "one", "gd/session/a"]]);
    vi.mocked(commitWorktreeAll).mockClear();
    runs[0].finish();
    await first;
    expect(commits()).toEqual([]);
    expect(find()?.running).toBe(true);
  });

  it("a turn stopped before its agent ran never takes the leftovers", async () => {
    seed(session());
    void store().send("a", "one");
    await store().cancel("a");
    const presend = deferred<string | null>();
    vi.mocked(commitWorktreeAll).mockImplementationOnce(() => presend.promise);
    const second = store().send("a", "two");
    await store().cancel("a");
    void store().send("a", "three");
    // Clean at that moment: turn 0's process hasn't written yet.
    presend.resolve(null);
    await second;
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(runs[1].args.userPrompt).toBe("three");
    expect(commits().map((c) => c[1])).toEqual(["one", "one"]);
    expect(find()?.turns.map((t) => t.commitHash)).toEqual([
      "hash-one",
      null,
      null,
    ]);
  });

  it("leftovers skip a turn that failed in setup and land under the one that ran", async () => {
    seed(session({ mcpServers: ["srv"] }));
    vi.mocked(commitWorktreeAll)
      .mockRejectedValueOnce(HOOK_REFUSAL)
      .mockRejectedValueOnce(HOOK_REFUSAL);
    const first = store().send("a", "one");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    runs[0].emit(failure("boom"));
    runs[0].finish();
    await first;
    vi.mocked(loadSettings).mockResolvedValueOnce({
      mcpServers: [{ id: "srv", scope: 7 }],
    } as never);
    await store().send("a", "two");
    expect(runs).toHaveLength(1);
    void store().send("a", "three");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(commits().map((c) => c[1])).toEqual(["one", "one", "one"]);
    expect(find()?.turns.map((t) => t.commitHash)).toEqual([
      "hash-one",
      null,
      null,
    ]);
    expect((await persisted()).at(-1)).toEqual([
      0,
      "error",
      "hash-one",
      "boom",
    ]);
  });

  it("nothing is committed early past a turn that ran and finished", async () => {
    seed(
      session({
        headHash: "h0",
        turns: [
          turnOf({ commitHash: "h0" }),
          turnOf({ status: "error", error: "setup", unstarted: true }),
        ],
      }),
    );
    void store().send("a", "three");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(commits()).toEqual([]);
  });

  it("a session removed during a refused checkpoint gets nothing", async () => {
    seed(session());
    const commit = deferred<string | null>();
    vi.mocked(commitWorktreeAll).mockImplementationOnce(() => commit.promise);
    const sent = store().send("a", "one");
    runs[0].emit(failure("boom"));
    runs[0].finish();
    await vi.waitFor(() => expect(commits()).toHaveLength(1));
    useSessionsStore.setState({ sessions: [] });
    commit.reject(new Error("no such folder"));
    await expect(sent).resolves.toBeUndefined();
    expect(store().sessions).toEqual([]);
    expect(await persisted()).toEqual([]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each(["done", "error"])(
    "an agent's own commit is the head of a turn that ends %s",
    async (end) => {
      seed(session());
      vi.mocked(commitWorktreeAll).mockResolvedValueOnce(null);
      vi.mocked(gitStatus).mockResolvedValueOnce(status("own"));
      const sent = store().send("a", "one");
      if (end === "error") runs[0].emit(failure("boom"));
      runs[0].finish();
      await sent;
      expect(find()?.headHash).toBe("own");
      expect(find()?.turns[0]).toMatchObject({
        status: end,
        commitHash: "own",
      });
      expect((await persisted())[0].slice(0, 3)).toEqual([0, end, "own"]);
    },
  );

  it("a later turn's own commit lands on that turn", async () => {
    seed(session({ headHash: "h1", turns: [turnOf({ commitHash: "h1" })] }));
    vi.mocked(commitWorktreeAll).mockResolvedValueOnce(null);
    vi.mocked(gitStatus).mockResolvedValueOnce(status("own"));
    const sent = store().send("a", "two");
    runs[0].finish();
    await sent;
    expect(find()?.headHash).toBe("own");
    expect(find()?.turns.map((t) => t.commitHash)).toEqual(["h1", "own"]);
  });

  it.each([
    ["changed nothing", status("h1")],
    ["left another branch out", status("own", [], "scratch")],
    ["left a detached head out", status("own", [], null)],
    ["reset its branch to base", status("base")],
  ])("a later turn that %s gets no commit", async (_case, answer) => {
    seed(session({ headHash: "h1", turns: [turnOf({ commitHash: "h1" })] }));
    vi.mocked(commitWorktreeAll).mockResolvedValueOnce(null);
    vi.mocked(gitStatus).mockResolvedValueOnce(answer);
    const sent = store().send("a", "two");
    runs[0].finish();
    await sent;
    expect(find()?.headHash).toBe("h1");
    expect(find()?.turns.map((t) => t.commitHash)).toEqual(["h1", null]);
  });

  it("a turn that changes nothing after a squashed Keep and a Resume gets no commit", async () => {
    seed(
      session({
        kept: true,
        headHash: "h1",
        turns: [turnOf({ commitHash: "h1" })],
      }),
    );
    vi.mocked(gitStatus).mockResolvedValue(status("squashed"));
    await store().resume("a");
    expect(find()).toMatchObject({ kept: false, headHash: "squashed" });
    vi.mocked(commitWorktreeAll).mockResolvedValueOnce(null);
    const sent = store().send("a", "two");
    runs[0].finish();
    await sent;
    expect(find()?.turns.map((t) => t.commitHash)).toEqual(["h1", null]);
  });

  it.each([
    ["an unread head", null],
    ["a head at base", "base"],
  ])("%s counts as nothing committed", async (_case, oid) => {
    seed(session());
    vi.mocked(commitWorktreeAll).mockResolvedValueOnce(null);
    if (oid === null)
      vi.mocked(gitStatus).mockRejectedValueOnce(new Error("no git"));
    const sent = store().send("a", "one");
    runs[0].finish();
    await sent;
    expect(find()?.headHash).toBe("base");
    expect(find()?.turns[0]).toMatchObject({
      status: "done",
      commitHash: null,
    });
  });
});

describe("sessionHasWork", () => {
  it.each<[string, Partial<AgentSession>]>([
    ["a kept session", { kept: true }],
    ["a committed one", { headHash: "h1" }],
  ])("%s has work, with no read", async (_case, over) => {
    seed(session(over));
    expect(await sessionHasWork("a")).toBe(true);
    expect(gitStatus).not.toHaveBeenCalled();
  });

  it("a stopped run that hasn't settled counts, and stops counting", async () => {
    seed(session());
    vi.mocked(commitWorktreeAll).mockResolvedValue(null);
    const sent = store().send("a", "one");
    await store().cancel("a");
    expect(await sessionHasWork("a")).toBe(true);
    runs[0].finish();
    await sent;
    expect(await sessionHasWork("a")).toBe(false);
  });

  it.each([
    ["a failed read", null],
    ["uncommitted entries", status("base", ["x.ts"])],
    ["an unknown head", status(null)],
    ["a moved head", status("own")],
    ["a detached head at base", status("base", [], null)],
    ["another branch at base", status("base", [], "scratch")],
  ])("%s counts", async (_case, answer) => {
    seed(session());
    if (answer) vi.mocked(gitStatus).mockResolvedValueOnce(answer);
    else vi.mocked(gitStatus).mockRejectedValueOnce(new Error("no git"));
    expect(await sessionHasWork("a")).toBe(true);
  });

  it("a clean tree at base is empty", async () => {
    seed(session());
    expect(await sessionHasWork("a")).toBe(false);
  });

  it("the session is re-read after the status", async () => {
    seed(session());
    const read = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation(() => read.promise);
    const gone = sessionHasWork("a");
    const missing = sessionHasWork("nope");
    useSessionsStore.setState({ sessions: [] });
    read.resolve(status("base", ["x.ts"]));
    expect(await gone).toBe(false);
    expect(await missing).toBe(false);
    seed(session());
    const later = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation(() => later.promise);
    const moved = sessionHasWork("a");
    seed(session({ headHash: "h1" }));
    later.resolve(status("base"));
    expect(await moved).toBe(true);
  });
});

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });
const mount = (ui: React.ReactNode, qc = client()) =>
  render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

describe("SessionView's Discard", () => {
  const discardButton = () => screen.getByRole("button", { name: "Discard" });
  const dialog = () => screen.queryByText("Discard this session?");

  it.each(["button", "hotkey"])(
    "asks over uncommitted edits (%s)",
    async (route) => {
      seed(session());
      vi.mocked(gitStatus).mockResolvedValue(status("base", ["x.ts"]));
      mount(<SessionView repoPath={REPO} />);
      if (route === "button") fireEvent.click(discardButton());
      else act(() => void dispatchAction("agent-discard-session"));
      await flush();
      expect(dialog()).not.toBeNull();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(find()).toBeDefined();
    },
  );

  it("asks at once when there are commits", () => {
    seed(session({ headHash: "h1" }));
    mount(<SessionView repoPath={REPO} />);
    fireEvent.click(discardButton());
    expect(dialog()).not.toBeNull();
    expect(gitStatus).not.toHaveBeenCalled();
  });

  it("stops an unasked discard when the worktree changed while it closed", async () => {
    seed(session());
    // What the stop itself lets through, so only a check after it can see the edit.
    vi.mocked(releaseFolder).mockImplementationOnce(async (folder) => {
      vi.mocked(gitStatus).mockResolvedValue(status("base", ["x.ts"]));
      return releaseHandle(folder);
    });
    mount(<SessionView repoPath={REPO} />);
    fireEvent.click(discardButton());
    await waitFor(() => expect(toasts()).toEqual([CHANGED]));
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(find()).toBeDefined();
    expect(store().busyId).toBeNull();
  });

  const CHANGED =
    "This session's worktree changed while GitDesktop was closing it, so nothing was deleted. Look at Changes before you discard it again.";
  const toasts = () =>
    vi.mocked(toastError).mock.calls.map(([e]) => (e as Error).message);

  it("never forces an unasked removal, and pins it to the empty tip", async () => {
    seed(session());
    mount(<SessionView repoPath={REPO} />);
    fireEvent.click(discardButton());
    await waitFor(() => expect(find()).toBeUndefined());
    expect(vi.mocked(removeWorktree).mock.calls).toEqual([
      [REPO, "C:/wt/a", "gd/session/a", false, "base", true],
    ]);
  });

  it("forces a confirmed one", async () => {
    seed(session({ headHash: "h1" }));
    await store().discard("a");
    expect(vi.mocked(removeWorktree).mock.calls).toEqual([
      [REPO, "C:/wt/a", "gd/session/a", true, null, false],
    ]);
  });

  const refusedByGit = { kind: "git", code: 128, message: "fatal: refused" };
  const HELD =
    "Couldn't remove the worktree. Close any program using that folder (editor, terminal, file watcher) and try again.";
  it.each<[string, () => void, string]>([
    [
      "an edit made while the removal waited",
      () =>
        vi.mocked(removeWorktree).mockImplementationOnce(async () => {
          vi.mocked(gitStatus).mockResolvedValue(status("base", ["x.ts"]));
          throw refusedByGit;
        }),
      CHANGED,
    ],
    [
      "a commit made while it waited",
      () =>
        vi.mocked(removeWorktree).mockResolvedValueOnce({
          branchCleanup: "sparedMoved",
          branchTip: null,
          branchKeptLocal: null,
          branchUpstream: null,
          tipMoved: { expected: "base", actual: "own" },
        }),
      CHANGED,
    ],
    [
      "a folder another program holds open, emptied and unregistered",
      () =>
        vi.mocked(removeWorktree).mockImplementationOnce(async () => {
          vi.mocked(gitStatus).mockRejectedValue(new Error("not a repository"));
          throw { kind: "command", message: HELD };
        }),
      HELD,
    ],
  ])(
    "an unasked discard keeps the session over %s",
    async (_case, arrange, text) => {
      seed(session());
      arrange();
      await store().discardUnasked("a");
      expect(toasts()).toEqual([text]);
      expect(find()).toBeDefined();
      expect(store().busyId).toBeNull();
    },
  );

  const SUBMODULE = {
    kind: "git",
    code: 128,
    message: "fatal: working trees containing submodules cannot be removed",
  };

  it("asks when git refuses an empty session's removal, and forces on confirm", async () => {
    seed(session());
    vi.mocked(removeWorktree).mockRejectedValueOnce(SUBMODULE);
    mount(<SessionView repoPath={REPO} />);
    fireEvent.click(discardButton());
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(toastError).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Discard",
      }),
    );
    await waitFor(() => expect(find()).toBeUndefined());
    expect(vi.mocked(removeWorktree).mock.calls.map((c) => c[3])).toEqual([
      false,
      true,
    ]);
  });

  it("asks nothing once the user left the session git refused", async () => {
    seed(session(), session({ id: "b" }));
    vi.mocked(removeWorktree).mockImplementationOnce(async () => {
      useSessionsStore.setState({ activeId: "b" });
      throw SUBMODULE;
    });
    mount(<SessionView repoPath={REPO} />);
    fireEvent.click(discardButton());
    await waitFor(() => expect(removeWorktree).toHaveBeenCalled());
    await waitFor(() => expect(store().busyId).toBeNull());
    act(() => useSessionsStore.setState({ activeId: "a" }));
    await flush();
    expect(dialog()).toBeNull();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("discards an empty session with no confirm, reading once per press pair", async () => {
    seed(session());
    const read = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation(() => read.promise);
    mount(<SessionView repoPath={REPO} />);
    fireEvent.click(discardButton());
    fireEvent.click(discardButton());
    expect(gitStatus).toHaveBeenCalledTimes(1);
    read.resolve(status("base"));
    await flush();
    expect(dialog()).toBeNull();
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(find()).toBeUndefined();
  });

  it.each([
    ["dirty", ["x.ts"]],
    ["clean", []],
  ])(
    "a switch during the read opens and discards nothing (%s)",
    async (_case, paths) => {
      seed(session(), session({ id: "b" }));
      const read = deferred<RepoStatus>();
      vi.mocked(gitStatus).mockImplementation(() => read.promise);
      mount(<SessionView repoPath={REPO} />);
      fireEvent.click(discardButton());
      act(() => useSessionsStore.setState({ activeId: "b" }));
      read.resolve(status("base", paths));
      await flush();
      expect(dialog()).toBeNull();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(store().sessions.map((s) => s.id)).toEqual(["a", "b"]);
      // Nor when the first session is shown again.
      act(() => useSessionsStore.setState({ activeId: "a" }));
      await flush();
      expect(dialog()).toBeNull();
    },
  );

  it.each([
    ["dirty", ["x.ts"]],
    ["clean", []],
  ])(
    "a tab hidden during the read opens and discards nothing (%s)",
    async (_case, paths) => {
      seed(session());
      const read = deferred<RepoStatus>();
      vi.mocked(gitStatus).mockImplementation(() => read.promise);
      const qc = client();
      const ui = (active: boolean) => (
        <QueryClientProvider client={qc}>
          <TabPanel active={active}>
            <SessionView repoPath={REPO} />
          </TabPanel>
        </QueryClientProvider>
      );
      const { rerender } = render(ui(true));
      fireEvent.click(discardButton());
      rerender(ui(false));
      expect(store().activeId).toBe("a");
      read.resolve(status("base", paths));
      await flush();
      rerender(ui(true));
      await flush();
      expect(dialog()).toBeNull();
      expect(removeWorktree).not.toHaveBeenCalled();
    },
  );

  it.each<[string, () => void]>([
    ["running", () => seed(session({ running: true }))],
    ["kept", () => seed(session({ kept: true }))],
    ["busy", () => useSessionsStore.setState({ busyId: "a" })],
  ])(
    "a session that is %s by the answer is left alone",
    async (_case, change) => {
      seed(session());
      const read = deferred<RepoStatus>();
      vi.mocked(gitStatus).mockImplementation(() => read.promise);
      mount(<SessionView repoPath={REPO} />);
      fireEvent.click(discardButton());
      act(change);
      // Dirty, so an answer taken after all would open the dialog.
      read.resolve(status("base", ["x.ts"]));
      await flush();
      expect(dialog()).toBeNull();
      expect(removeWorktree).not.toHaveBeenCalled();
    },
  );

  it("a failed first turn with a checkpoint reads Failed, offers Keep and marks Changes", () => {
    seed(
      session({
        headHash: "h1",
        turns: [turnOf({ status: "error", error: "boom", commitHash: "h1" })],
      }),
    );
    mount(<SessionView repoPath={REPO} />);
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Keep" }).disabled,
    ).toBe(false);
    expect(
      screen.getByRole("tab", { name: /changes ready to review/ }),
    ).toBeTruthy();
  });
});

describe("SessionView's Keep", () => {
  it("keeps focus on its button through a refusal", async () => {
    seed(session({ headHash: "h1" }));
    const read = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation(() => read.promise);
    mount(<SessionView repoPath={REPO} />);
    const keep = () =>
      screen.getByRole<HTMLButtonElement>("button", { name: "Keep" });
    const pressed = keep();
    act(() => pressed.focus());
    fireEvent.click(pressed);
    // Held, but never natively disabled: a browser would drop its focus.
    expect(keep().getAttribute("aria-disabled")).toBe("true");
    expect(keep().disabled).toBe(false);
    read.resolve({
      ...status("h1"),
      entries: [{ path: "n", staged: null, unstaged: "untracked" }],
    } as unknown as RepoStatus);
    await flush();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(keep().getAttribute("aria-disabled")).not.toBe("true");
    expect(keep()).toBe(pressed);
    expect(document.activeElement).toBe(pressed);
  });
});

describe("SessionView's Squash", () => {
  const box = (name: RegExp | string = /^Squash/) =>
    screen.queryByRole("checkbox", { name });
  const withCheckpoints = (n: number, over: Partial<AgentSession> = {}) =>
    session({
      headHash: "h1",
      turns: Array.from({ length: n }, (_, i) =>
        turnOf({ commitHash: `h${i}` }),
      ),
      ...over,
    });

  it("shows for one checkpoint until its commits are counted, then for more than one", async () => {
    const count = deferred<number>();
    vi.mocked(gitBranchAheadCount).mockImplementation(() => count.promise);
    seed(withCheckpoints(1));
    mount(<SessionView repoPath={REPO} />);
    expect(box("Squash")).not.toBeNull();
    count.resolve(3);
    expect(
      await screen.findByRole("checkbox", { name: "Squash 3" }),
    ).toBeTruthy();
    expect(vi.mocked(gitBranchAheadCount).mock.calls).toEqual([
      [REPO, "base^{commit}", "gd/session/a"],
    ]);
  });

  it("goes for a single commit, and comes back when the branch gains one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      seed(withCheckpoints(1));
      mount(<SessionView repoPath={REPO} />);
      await waitFor(() => expect(box()).toBeNull());
      vi.mocked(gitBranchAheadCount).mockResolvedValue(2);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(box("Squash 2")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("two checkpoints stand in until the branch's own count, which a squash can lower", async () => {
    const count = deferred<number>();
    vi.mocked(gitBranchAheadCount).mockImplementation(() => count.promise);
    seed(withCheckpoints(2));
    mount(<SessionView repoPath={REPO} />);
    expect(box("Squash 2")).not.toBeNull();
    count.resolve(1);
    await waitFor(() => expect(box()).toBeNull());
  });

  it.each<[string, AgentSession]>([
    ["no commits", session()],
    ["a kept session", withCheckpoints(1, { kept: true })],
    ["a running one", withCheckpoints(1, { running: true })],
  ])("counts nothing for %s", async (_case, s) => {
    seed(s);
    mount(<SessionView repoPath={REPO} />);
    await flush();
    expect(gitBranchAheadCount).not.toHaveBeenCalled();
  });

  it.each([
    ["one commit, the box hidden", 1, false],
    ["two commits, the box on", 2, true],
  ])("Keep over %s", async (_case, count, folded) => {
    const keep = vi.fn(async () => undefined);
    vi.mocked(gitBranchAheadCount).mockResolvedValue(count);
    seed(withCheckpoints(1));
    useSessionsStore.setState({ keep });
    mount(<SessionView repoPath={REPO} />);
    await waitFor(() => expect(box("Squash")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(keep).toHaveBeenCalledExactlyOnceWith("a", folded);
  });

  it("Keep & discard and Keep only fold nothing the box didn't show", async () => {
    const keep = vi.fn(async () => undefined);
    const keepWinner = vi.fn(async () => undefined);
    seed(
      withCheckpoints(1, { ensembleId: "e" }),
      session({ id: "b", ensembleId: "e" }),
    );
    useSessionsStore.setState({ keep, keepWinner });
    mount(<SessionView repoPath={REPO} />);
    await waitFor(() => expect(box()).toBeNull());
    for (const name of ["Keep only", "Keep & discard 1"]) {
      fireEvent.click(screen.getByRole("button", { name: "Keep" }));
      fireEvent.click(await screen.findByRole("button", { name }));
    }
    expect(keep).toHaveBeenCalledExactlyOnceWith("a", false);
    expect(keepWinner).toHaveBeenCalledExactlyOnceWith("a", false);
  });
});

describe("SessionChanges for an idle session with no commits", () => {
  const CHECKING = "Checking the session's worktree…";

  it("pending says it is checking, clean says no changes", async () => {
    const read = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation(() => read.promise);
    mount(<SessionChanges session={session()} />);
    expect(screen.getByText(CHECKING)).toBeTruthy();
    expect(screen.queryByText(/No changes yet/)).toBeNull();
    read.resolve(status("base"));
    expect(await screen.findByText(/No changes yet/)).toBeTruthy();
    expect(gitStatus).toHaveBeenCalledTimes(1);
  });

  it("a running turn's last clean poll never stands in for the check", async () => {
    const qc = client();
    qc.setQueryData(["session-worktree-status", "C:/wt/a"], status("base"));
    vi.mocked(gitStatus).mockImplementation(() => new Promise(() => undefined));
    mount(<SessionChanges session={session()} />, qc);
    expect(screen.getByText(CHECKING)).toBeTruthy();
    expect(screen.queryByText(/No changes yet/)).toBeNull();
  });

  const mountChanges = (s: AgentSession) => {
    const qc = client();
    const ui = (x: AgentSession) => (
      <QueryClientProvider client={qc}>
        <SessionChanges session={x} />
      </QueryClientProvider>
    );
    const { rerender } = render(ui(s));
    return (x: AgentSession) => rerender(ui(x));
  };

  it("a read in flight at the Stop is replaced, not joined", async () => {
    const poll = deferred<RepoStatus>();
    const after = deferred<RepoStatus>();
    vi.mocked(gitStatus)
      .mockImplementationOnce(() => poll.promise)
      .mockImplementationOnce(() => after.promise);
    const running = session({
      running: true,
      turns: [turnOf({ status: "running" })],
    });
    const update = mountChanges(running);
    expect(gitStatus).toHaveBeenCalledTimes(1);
    update({ ...running, running: false });
    poll.resolve(status("base"));
    await flush();
    expect(screen.queryByText(/No changes yet/)).toBeNull();
    expect(gitStatus).toHaveBeenCalledTimes(2);
    after.resolve(status("base", ["src/late.ts"]));
    expect(await screen.findByText("· uncommitted")).toBeTruthy();
  });

  it("a stopped turn whose late commit was refused is read again", async () => {
    vi.mocked(gitStatus).mockResolvedValue(status("base"));
    const stopped = turnOf({ status: "error", error: "Cancelled." });
    const update = mountChanges(session({ turns: [stopped] }));
    await screen.findByText(/No changes yet/);
    vi.mocked(gitStatus).mockResolvedValue(status("base", ["src/late.ts"]));
    // Same turn, same head: only the refusal's note arrived.
    update(session({ turns: [{ ...stopped }] }));
    expect(await screen.findByText("· uncommitted")).toBeTruthy();
    expect(
      document.querySelector('[data-open-file="src/late.ts"]'),
    ).not.toBeNull();
  });

  it("dirty shows the worktree's files", async () => {
    vi.mocked(gitStatus).mockResolvedValue(status("base", ["src/x.ts"]));
    mount(<SessionChanges session={session()} />);
    expect(await screen.findByText("· uncommitted")).toBeTruthy();
    expect(
      document.querySelector('[data-open-file="src/x.ts"]'),
    ).not.toBeNull();
  });

  it("a discard stops the idle polls, and a failed one resumes them", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(gitStatus).mockResolvedValue(status("base", ["src/x.ts"]));
      vi.mocked(gitDiffFile).mockResolvedValue({
        filePath: "src/x.ts",
        text: "x",
      } as FileDiff);
      mount(<SessionChanges session={session()} />);
      await screen.findByText("· uncommitted");
      await waitFor(() => expect(gitDiffFile).toHaveBeenCalled());
      act(() => useSessionsStore.setState({ busyId: "a" }));
      const reads = () =>
        vi.mocked(gitStatus).mock.calls.length +
        vi.mocked(gitDiffFile).mock.calls.length;
      const before = reads();
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(reads()).toBe(before);
      expect(screen.getByText("· uncommitted")).toBeTruthy();
      act(() => useSessionsStore.setState({ busyId: null }));
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(reads()).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed read shows the error with Retry, which recovers", async () => {
    vi.mocked(gitStatus).mockRejectedValue(new Error("no git"));
    mount(<SessionChanges session={session()} />);
    const retry = await screen.findByRole("button", { name: /retry/i });
    vi.mocked(gitStatus).mockResolvedValue(status("base"));
    fireEvent.click(retry);
    expect(await screen.findByText(/No changes yet/)).toBeTruthy();
  });

  it("a head the agent moved itself shows the branch diff", async () => {
    vi.mocked(gitStatus).mockResolvedValue(status("own"));
    mount(<SessionChanges session={session()} />);
    expect(await screen.findByText("Branch diff view")).toBeTruthy();
  });

  it("a moved head beside edits shows the branch diff, with the edits in the strip", async () => {
    vi.mocked(gitStatus).mockResolvedValue(status("own", ["x.ts"]));
    mount(<SessionChanges session={session()} />);
    const show = await screen.findByRole("button", { name: "Show them" });
    expect(screen.getByText("Branch diff view")).toBeTruthy();
    expect(screen.getAllByText("1 file has uncommitted edits.")).toHaveLength(
      2,
    );
    fireEvent.click(show);
    expect(await screen.findByText("· uncommitted")).toBeTruthy();
  });

  it.each([
    ["another branch", "scratch"],
    ["a detached head", null],
  ])("a head moved on %s is not the session's", async (_case, name) => {
    vi.mocked(gitStatus).mockResolvedValue(status("own", [], name));
    mount(<SessionChanges session={session()} />);
    expect(
      await screen.findByText(
        "No uncommitted changes in this session's worktree.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Branch diff view")).toBeNull();
  });

  it("polls beside commits only git knows of, and one failure keeps them shown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const poll = () => act(() => vi.advanceTimersByTimeAsync(1600));
      vi.mocked(gitStatus).mockResolvedValue(status("own"));
      mount(<SessionChanges session={session()} />);
      await screen.findByText("Branch diff view");
      vi.mocked(gitStatus).mockRejectedValue(new Error("no git"));
      await poll();
      expect(screen.queryByText("Branch diff view")).not.toBeNull();
      vi.mocked(gitStatus).mockResolvedValue(status("own", ["x.ts"]));
      await poll();
      expect(
        screen.queryByRole("button", { name: "Show them" }),
      ).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a session with no commits starts no poll of its own", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mount(<SessionChanges session={session()} />);
      await screen.findByText(/No changes yet/);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(gitStatus).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a Retry that finds commits and edits at once offers both", async () => {
    vi.mocked(gitStatus).mockRejectedValue(new Error("no git"));
    mount(<SessionChanges session={session()} />);
    const retry = await screen.findByRole("button", { name: /retry/i });
    vi.mocked(gitStatus).mockResolvedValue(status("own", ["x.ts"]));
    fireEvent.click(retry);
    expect(await screen.findByText("Branch diff view")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show them" }));
    expect(await screen.findByText("· uncommitted")).toBeTruthy();
    expect(document.querySelector('[data-open-file="x.ts"]')).not.toBeNull();
  });

  it.each([
    ["no readable head", status(null)],
    ["another branch at base", status("base", [], "scratch")],
    ["a detached head at base", status("base", [], null)],
  ])("a clean tree with %s is not called unchanged", async (_case, answer) => {
    vi.mocked(gitStatus).mockResolvedValue(answer);
    mount(<SessionChanges session={session()} />);
    expect(
      await screen.findByText(
        "No uncommitted changes in this session's worktree.",
      ),
    ).toBeTruthy();
  });

  it("a kept session starts no read", async () => {
    mount(<SessionChanges session={session({ kept: true })} />);
    await flush();
    expect(screen.getByText("Branch diff view")).toBeTruthy();
    expect(gitStatus).not.toHaveBeenCalled();
  });
});

describe("the line under a turn", () => {
  it("a long error wraps, and the cost and the button keep their size", () => {
    const error = "This session can't go on. ".repeat(20).trim();
    seed(
      session({ turns: [turnOf({ status: "error", error, costUsd: 0.002 })] }),
    );
    mount(<SessionView repoPath={REPO} />);
    expect(screen.getByText(error)).toHaveClass("min-w-0", "break-words");
    for (const kept of [
      screen.getByText("· $0.002"),
      screen.getByRole("button", { name: "Edit & resend" }),
    ])
      expect(kept).toHaveClass("shrink-0", "whitespace-nowrap");
  });
});

describe("SessionChanges for an idle session with commits", () => {
  const ONE = "1 file has uncommitted edits.";
  const UNCHECKED = "Couldn't check for uncommitted edits.";
  const KEY = ["session-worktree-status", "C:/wt/a"];
  const first = turnOf({ commitHash: "h1" });
  const done = (over: Partial<AgentSession> = {}) =>
    session({ headHash: "h1", turns: [first], ...over });
  const holding = (...list: Partial<FileEntry>[]) =>
    ({
      ...status("h1"),
      entries: list.map((e) => ({ staged: null, unstaged: null, ...e })),
    }) as RepoStatus;
  const staged = () => holding({ path: "a.txt", staged: "modified" });
  const mountChanges = (s: AgentSession, qc = client()) => {
    const ui = (x: AgentSession) => (
      <QueryClientProvider client={qc}>
        <SessionChanges session={x} />
      </QueryClientProvider>
    );
    const { rerender } = render(ui(s));
    return (x: AgentSession) => rerender(ui(x));
  };
  const showThem = () => screen.findByRole("button", { name: "Show them" });
  const strip = () =>
    screen.queryByRole("button", { name: /^Show (them|committed changes)$/ });
  const announced = () =>
    screen.getAllByRole("status").map((e) => e.textContent);
  const committedShown = () => screen.queryByText("Branch diff view") !== null;

  it("offers the edits and swaps both ways under one button", async () => {
    const read = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockResolvedValue(staged());
    vi.mocked(gitStatus).mockImplementationOnce(() => read.promise);
    mountChanges(done());
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    expect(strip()).toBeNull();
    read.resolve(staged());
    const show = await showThem();
    expect(gitStatus).toHaveBeenCalledTimes(1);
    expect(region.textContent).toBe(ONE);
    // The strip's own line and the region.
    expect(screen.getAllByText(ONE)).toHaveLength(2);
    expect(committedShown()).toBe(true);

    act(() => show.focus());
    fireEvent.click(show);
    expect(await screen.findByText("· uncommitted")).toBeTruthy();
    expect(document.querySelector('[data-open-file="a.txt"]')).not.toBeNull();
    expect(committedShown()).toBe(false);
    expect(document.activeElement).toBe(show);
    expect(show.textContent).toBe("Show committed changes");

    fireEvent.click(show);
    expect(committedShown()).toBe(true);
    expect(document.activeElement).toBe(show);
    expect(show.textContent).toBe("Show them");
  });

  it("the palette action swaps like the button, only while the strip shows", async () => {
    const run = () => dispatchAction("agent-toggle-uncommitted");
    vi.mocked(gitStatus).mockResolvedValue(staged());
    mountChanges(done());
    expect(run()).toBe(false);
    await showThem();
    act(() => expect(run()).toBe(true));
    expect(await screen.findByText("· uncommitted")).toBeTruthy();
    act(() => expect(run()).toBe(true));
    expect(committedShown()).toBe(true);
    act(() => useSessionsStore.setState({ busyId: "a" }));
    expect(run()).toBe(false);
  });

  it.each<[string, Partial<FileEntry>[], string]>([
    ["staged only", [{ path: "a", staged: "modified" }], ONE],
    ["unstaged only", [{ path: "a", unstaged: "modified" }], ONE],
    ["untracked only", [{ path: "a", unstaged: "untracked" }], ONE],
    [
      "one path twice",
      [
        { path: "a", staged: "deleted" },
        { path: "a", unstaged: "untracked" },
      ],
      ONE,
    ],
    [
      "three paths",
      [
        { path: "a", staged: "modified", unstaged: "modified" },
        { path: "b", unstaged: "deleted" },
        { path: "c", unstaged: "untracked" },
      ],
      "3 files have uncommitted edits.",
    ],
  ])("counts %s", async (_case, list, text) => {
    vi.mocked(gitStatus).mockResolvedValue(holding(...list));
    mountChanges(done());
    await showThem();
    expect(announced()).toContain(text);
  });

  it.each<[string, Partial<AgentSession>, () => void]>([
    [
      "a clean tree",
      {},
      () => vi.mocked(gitStatus).mockResolvedValue(status("h1")),
    ],
    ["a running turn", { running: true }, () => undefined],
    ["a kept session", { kept: true }, () => undefined],
    [
      "no commits",
      { headHash: "base" },
      () =>
        vi.mocked(gitStatus).mockResolvedValue({
          ...staged(),
          branch: status("base").branch,
        }),
    ],
    ["a discard", {}, () => useSessionsStore.setState({ busyId: "a" })],
  ])("no strip for %s", async (_case, over, arrange) => {
    vi.mocked(gitStatus).mockResolvedValue(staged());
    arrange();
    mountChanges(done(over));
    await flush();
    await flush();
    expect(strip()).toBeNull();
    expect(announced().join()).not.toContain("uncommitted edits");
    if (useSessionsStore.getState().busyId)
      expect(gitStatus).not.toHaveBeenCalled();
  });

  it.each(["nothing", "a turn's last poll"])(
    "a failed read over %s says so beside the committed diff",
    async (cached) => {
      const qc = client();
      if (cached !== "nothing") qc.setQueryData(KEY, staged());
      vi.mocked(gitStatus).mockRejectedValue(new Error("no git"));
      mountChanges(done(), qc);
      expect(strip()).toBeNull();
      await waitFor(() => expect(qc.getQueryState(KEY)?.status).toBe("error"));
      await flush();
      expect(strip()).toBeNull();
      expect(committedShown()).toBe(true);
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      expect(announced()).toEqual([UNCHECKED]);
    },
  );

  it("Retry keeps focus while it reads, and hands it to the view when it goes", async () => {
    vi.mocked(gitStatus).mockRejectedValue(new Error("no git"));
    mountChanges(done());
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const read = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation(() => read.promise);
    fireEvent.click(retry);
    await flush();
    expect(document.activeElement).toBe(retry);
    expect(announced()).toEqual([UNCHECKED]);
    read.resolve(staged());
    expect(await showThem()).toBeTruthy();
    expect(announced()).toEqual([ONE]);
    expect(document.activeElement).toBe(
      screen.getByRole("group", { name: "Changes" }),
    );
  });

  it("polls beside the committed diff: new edits raise the strip, two failures the note", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const poll = () => act(() => vi.advanceTimersByTimeAsync(1600));
      vi.mocked(gitStatus).mockResolvedValue(status("h1"));
      mountChanges(done());
      await poll();
      expect(strip()).toBeNull();
      vi.mocked(gitStatus).mockResolvedValue(staged());
      await poll();
      expect(strip()).not.toBeNull();
      // One failure keeps the last good answer: the strip, or none.
      vi.mocked(gitStatus).mockRejectedValue(new Error("no git"));
      await poll();
      expect(announced()).toEqual([ONE]);
      await poll();
      expect(announced()).toEqual([`${ONE} ${UNCHECKED}`]);
      const note = screen.getByRole("button", { name: "Retry" });
      expect(
        strip()?.compareDocumentPosition(note) ===
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBe(true);
      vi.mocked(gitStatus).mockResolvedValue(status("h1"));
      await poll();
      expect(announced()).toEqual([""]);
      vi.mocked(gitStatus).mockRejectedValueOnce(new Error("no git"));
      await poll();
      expect(announced()).toEqual([""]);
      await poll();
      vi.mocked(gitStatus).mockRejectedValue(new Error("no git"));
      await poll();
      expect(announced()).toEqual([""]);
      await poll();
      expect(announced()).toEqual([UNCHECKED]);
      const line = screen.getByRole("status").firstChild;
      await poll();
      // The same text node: a later failure announces nothing again.
      expect(screen.getByRole("status").firstChild).toBe(line);
      vi.mocked(gitStatus).mockResolvedValue(staged());
      await poll();
      expect(announced()).toEqual([ONE]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a discard hides the strip and stops the reads; a failed one brings it back", async () => {
    vi.mocked(gitStatus).mockResolvedValue(staged());
    mountChanges(done());
    await showThem();
    act(() => useSessionsStore.setState({ busyId: "a" }));
    expect(strip()).toBeNull();
    await flush();
    expect(gitStatus).toHaveBeenCalledTimes(1);
    act(() => useSessionsStore.setState({ busyId: null }));
    expect(await showThem()).toBeTruthy();
  });

  it("the next turn's commit takes the strip and the choice with it", async () => {
    vi.mocked(gitStatus).mockResolvedValue(staged());
    const update = mountChanges(done());
    fireEvent.click(await showThem());
    await screen.findByText("· uncommitted");
    update(
      done({ running: true, turns: [first, turnOf({ status: "running" })] }),
    );
    expect(strip()).toBeNull();
    expect(await screen.findByText("· uncommitted this turn")).toBeTruthy();
    // The cache still holds the turn's last poll when it ends.
    const read = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation(() => read.promise);
    update(done({ headHash: "h2", turns: [first, turnOf()] }));
    await flush();
    expect(strip()).toBeNull();
    expect(committedShown()).toBe(true);
    read.resolve(status("h2"));
    await flush();
    expect(strip()).toBeNull();
    expect(committedShown()).toBe(true);
  });

  it("a poll the turn left in flight never stands in for the read after it", async () => {
    const poll = deferred<RepoStatus>();
    const after = deferred<RepoStatus>();
    vi.mocked(gitStatus)
      .mockImplementationOnce(() => poll.promise)
      .mockImplementationOnce(() => after.promise);
    const update = mountChanges(done({ running: true }));
    update(done({ headHash: "h2" }));
    poll.resolve(staged());
    await flush();
    expect(strip()).toBeNull();
    after.resolve(status("h2"));
    await flush();
    expect(strip()).toBeNull();
    expect(gitStatus).toHaveBeenCalledTimes(2);
  });

  it("a turn whose commit was refused raises the strip in place", async () => {
    const update = mountChanges(done());
    await flush();
    expect(strip()).toBeNull();
    update(
      done({ running: true, turns: [first, turnOf({ status: "running" })] }),
    );
    vi.mocked(gitStatus).mockResolvedValue(staged());
    update(
      done({ turns: [first, turnOf({ status: "error", error: "hook" })] }),
    );
    expect(await showThem()).toBeTruthy();
    expect(committedShown()).toBe(true);
  });

  it("a stopped turn whose late commit was refused raises it too", async () => {
    const update = mountChanges(done());
    await flush();
    expect(strip()).toBeNull();
    vi.mocked(gitStatus).mockResolvedValue(staged());
    // Same turn, same head: only the refusal's note arrived.
    update(done({ turns: [{ ...first }] }));
    expect(await showThem()).toBeTruthy();
  });

  it("edits that go take the choice with them, and focus lands in the view", async () => {
    vi.mocked(gitStatus).mockResolvedValue(staged());
    const qc = client();
    mountChanges(done(), qc);
    const show = await showThem();
    act(() => show.focus());
    fireEvent.click(show);
    await screen.findByText("· uncommitted");
    await flush();
    const answer = async (s: RepoStatus) => {
      act(() => void qc.setQueryData(KEY, s));
      await flush();
    };
    await answer(status("h1"));
    expect(strip()).toBeNull();
    expect(committedShown()).toBe(true);
    expect(document.activeElement).toBe(
      screen.getByRole("group", { name: "Changes" }),
    );
    await answer(staged());
    expect(strip()?.textContent).toBe("Show them");
    expect(committedShown()).toBe(true);
  });

  it("another session starts on its committed diff, and so does the way back", async () => {
    const other = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation((path) =>
      path === "C:/wt/b" ? other.promise : Promise.resolve(staged()),
    );
    const qc = client();
    qc.setQueryData(["session-worktree-status", "C:/wt/b"], staged());
    const update = mountChanges(done(), qc);
    fireEvent.click(await showThem());
    await screen.findByText("· uncommitted");
    update(done({ id: "b", worktreePath: "C:/wt/b" }));
    await flush();
    // Its cached status waits for its own read, not the first session's.
    expect(strip()).toBeNull();
    other.resolve(staged());
    expect(await showThem()).toBeTruthy();
    expect(committedShown()).toBe(true);
    update(done());
    expect(await showThem()).toBeTruthy();
    expect(committedShown()).toBe(true);
  });
});

describe("TurnStatus", () => {
  const EDITS = "· Its edits are in Changes";
  it.each<[string, Partial<SessionTurn>, boolean]>([
    [
      "failed with a commit",
      { status: "error", error: "boom", commitHash: "h" },
      true,
    ],
    [
      "stopped with a commit",
      { status: "error", error: "Cancelled.", commitHash: "h" },
      true,
    ],
    ["failed with none", { status: "error", error: "boom" }, false],
    ["done with a commit", { commitHash: "h" }, false],
  ])("a turn that %s", (_case, over, shown) => {
    mount(
      <SessionConversation
        session={session({ turns: [turnOf(over)] })}
        repoPath={REPO}
      />,
    );
    expect(screen.queryByText(EDITS) !== null).toBe(shown);
  });
});
