import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionChanges } from "@/features/sessions/SessionView";
import {
  type AgentSession,
  type SessionTurn,
  transcriptWritesSettled,
  useSessionsStore,
} from "@/features/sessions/store";
import { runAgentSession } from "@/lib/ai/agent";
import {
  gitBranchDiffFiles,
  gitBranchFileDiff,
  gitMergeBase,
  gitStatus,
} from "@/lib/git/api";
import type { DiffStatEntry, FileDiff, RepoStatus } from "@/lib/git/types";
import { commitWorktreeAll } from "@/lib/git/worktree";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentSession: vi.fn(),
  cancelAgentSession: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchDiffFiles: vi.fn(),
  gitBranchFileDiff: vi.fn(),
  gitMergeBase: vi.fn(),
  gitStatus: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  commitWorktreeAll: vi.fn(),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
  appendTurn: vi.fn(async () => undefined),
  appendResult: vi.fn(async () => undefined),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/features/sessions/watching", () => ({
  isWatchingAgentSurface: () => true,
}));
// A wide row, so the rail is expanded.
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 900],
}));
// Draws what a pane is handed: its file, its diff text and its new side's rev.
vi.mock("@/features/diff/DiffSurfaceLazy", async () => {
  const { useReportPaneSettled } = await import(
    "@/features/diff/diff-pane-hold"
  );
  function DiffSurface({
    filePath,
    diff,
    contentRevs,
  }: {
    filePath: string;
    diff: { data?: FileDiff };
    contentRevs?: { newRev: string };
  }) {
    useReportPaneSettled(true);
    return (
      <div data-open-file={filePath} data-new-rev={contentRevs?.newRev}>
        {diff.data?.text}
      </div>
    );
  }
  return { DiffSurface, DiffContent: DiffSurface };
});

Element.prototype.scrollIntoView = vi.fn();

const done: SessionTurn = {
  prompt: "earlier",
  narration: "ok",
  status: "done",
  statusText: "",
  commitHash: "tip1",
  costUsd: null,
  error: null,
};
const session = (id: string): AgentSession => ({
  id,
  repoPath: "C:/repo",
  worktreePath: `C:/wt/${id}`,
  branch: `gd/session/${id}`,
  base: "base",
  headHash: "tip1",
  claudeSessionId: `cs-${id}`,
  model: "",
  effort: "",
  isolation: "worktree",
  agent: "claude",
  running: false,
  kept: false,
  turns: [done],
});

/** The branch tip every committed read answers from. */
let tip = "tip1";
const FILES: Record<string, string[]> = {
  base: [],
  tip1: ["a.ts", "b.ts"],
  tip2: ["a.ts", "b.ts", "late.ts"],
};
const list = (at: string) =>
  FILES[at].map(
    (path): DiffStatEntry => ({
      path,
      added: 1,
      deleted: 0,
      isBinary: false,
      binaryKind: null,
    }),
  );
/** Holds the next file-list read, which then answers from the old tip. */
function holdListRead() {
  let answer!: (v: DiffStatEntry[]) => void;
  const held = new Promise<DiffStatEntry[]>((res) => {
    answer = res;
  });
  vi.mocked(gitBranchDiffFiles).mockImplementationOnce(() => held);
  return () => answer(list("tip1"));
}

const store = () => useSessionsStore.getState();
const current = () => store().sessions[0];
/** Changes as the app shows it: the store's active session. */
function Active() {
  const shown = useSessionsStore((s) =>
    s.sessions.find((x) => x.id === s.activeId),
  );
  return shown ? <SessionChanges session={shown} /> : null;
}
const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });
const mount = (qc = client()) =>
  render(
    <QueryClientProvider client={qc}>
      <Active />
    </QueryClientProvider>,
  );
const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const row = (path: string) =>
  document.querySelector<HTMLElement>(`[data-path="${path}"]`);
const open = () => document.querySelector<HTMLElement>("[data-open-file]");
const listReads = () =>
  vi.mocked(gitBranchDiffFiles).mock.calls.map(([folder]) => folder);

let settleRun: () => void = () => undefined;
let sent: Promise<void> = Promise.resolve();
/** Sends a turn and stops it: its commit is still to land. */
async function sendAndStop() {
  await act(async () => {
    sent = store().send("a", "two");
    await vi.waitFor(() => expect(runAgentSession).toHaveBeenCalled());
    await store().cancel("a");
  });
  expect(current()).toMatchObject({ running: false, headHash: "tip1" });
}
/** The stopped run returns and its checkpoint lands. */
async function land() {
  await act(async () => {
    settleRun();
    await sent;
  });
  expect(current().headHash).toBe("tip2");
}

beforeEach(async () => {
  await transcriptWritesSettled();
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  tip = "tip1";
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitStatus).mockImplementation(
    async (path) =>
      ({
        branch: { oid: tip, name: `gd/session/${path.split("/").pop()}` },
        entries: [],
      }) as unknown as RepoStatus,
  );
  vi.mocked(gitBranchDiffFiles).mockReset();
  vi.mocked(gitBranchDiffFiles).mockImplementation(async () => list(tip));
  vi.mocked(gitBranchFileDiff).mockImplementation(
    async (_r, _b, _c, path) =>
      ({
        filePath: path,
        isBinary: false,
        isTruncated: false,
        text: `${path} at ${tip}`,
      }) as FileDiff,
  );
  vi.mocked(gitMergeBase).mockImplementation(async () => ({
    mergeBase: "base",
    compareRev: tip,
  }));
  vi.mocked(commitWorktreeAll).mockImplementation(async () => {
    tip = "tip2";
    return tip;
  });
  vi.mocked(runAgentSession).mockImplementation(
    () =>
      new Promise((resolve) => {
        settleRun = () => resolve(null);
      }),
  );
  useSessionsStore.setState({
    ...useSessionsStore.getInitialState(),
    hydrated: true,
    sessions: [session("a"), session("b")],
    activeId: "a",
  });
});

afterEach(async () => {
  settleRun();
  await flush();
  expect(unmockedCommands).toEqual([]);
});

describe("the committed diff follows a checkpoint that lands late", () => {
  it("after a Stop, the turn's file appears and the picked file stays open, re-read", async () => {
    mount();
    await sendAndStop();
    await waitFor(() => expect(row("b.ts")).not.toBeNull());
    fireEvent.click(row("b.ts") as HTMLElement);
    await waitFor(() => expect(open()?.textContent).toBe("b.ts at tip1"));
    expect(row("late.ts")).toBeNull();

    await land();
    await waitFor(() => expect(row("late.ts")).not.toBeNull());
    await waitFor(() => expect(open()?.textContent).toBe("b.ts at tip2"));
    await waitFor(() => expect(open()?.dataset.newRev).toBe("tip2"));
    expect(open()?.dataset.openFile).toBe("b.ts");
  });

  it("a first read still in flight at the checkpoint is replaced, not joined", async () => {
    await sendAndStop();
    const answerOld = holdListRead();
    mount();
    await flush();
    expect(listReads()).toHaveLength(1);
    await land();
    answerOld();
    await waitFor(() => expect(row("late.ts")).not.toBeNull());
  });

  it("one that lands while Changes is closed shows on opening it", async () => {
    await sendAndStop();
    const qc = client();
    // Closed over a read still in flight, which the next mount would join.
    const answerOld = holdListRead();
    const first = mount(qc);
    await flush();
    first.unmount();
    await land();
    mount(qc);
    await flush();
    answerOld();
    await waitFor(() => expect(row("late.ts")).not.toBeNull());
  });

  it("a commit made in the terminal shows with the next poll, read once", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mount();
      await waitFor(() => expect(open()?.textContent).toBe("a.ts at tip1"));
      tip = "tip2";
      await act(() => vi.advanceTimersByTimeAsync(1600));
      await waitFor(() => expect(open()?.textContent).toBe("a.ts at tip2"));
      expect(row("late.ts")).not.toBeNull();
      expect(current().headHash).toBe("tip1");
      await act(() => vi.advanceTimersByTimeAsync(3200));
      expect(listReads()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a commit dropped in the terminal leaves the committed diff", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mount();
      await waitFor(() => expect(row("b.ts")).not.toBeNull());
      tip = "base";
      await act(() => vi.advanceTimersByTimeAsync(1600));
      await waitFor(() => expect(row("b.ts")).toBeNull());
      expect(current().headHash).toBe("tip1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a mount and a session switch each read once", async () => {
    mount();
    await waitFor(() => expect(open()?.textContent).toBe("a.ts at tip1"));
    await flush();
    expect(listReads()).toEqual(["C:/wt/a"]);
    expect(gitMergeBase).toHaveBeenCalledTimes(1);
    expect(gitBranchFileDiff).toHaveBeenCalledTimes(1);
    const show = async (id: string) => {
      act(() => useSessionsStore.setState({ activeId: id }));
      await flush();
      await flush();
    };
    await show("b");
    expect(listReads()).toEqual(["C:/wt/a", "C:/wt/b"]);
    expect(gitMergeBase).toHaveBeenCalledTimes(2);
    // Cached and stale at once, so the way back reads it again by itself.
    await show("a");
    expect(listReads()).toEqual(["C:/wt/a", "C:/wt/b", "C:/wt/a"]);
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });
});
