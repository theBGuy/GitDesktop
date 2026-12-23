import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  assembleSessionReport,
  distillPhase,
  type ResearchGenerateArgs,
  type ResearchRun,
  researchCost,
  useResearchStore,
} from "@/features/research/store";
import {
  type AgentSessionArgs,
  cancelAgentSession,
  type ReviewEvent,
  runAgentSession,
} from "@/lib/ai/agent";
import { cleanupHostAgentHome } from "@/lib/ai/sandbox";
import { readRepoInstructions } from "@/lib/git/api";
import { repoIdentityStrict } from "@/lib/git/repo-identity";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { holdHome, learnHome, settled } from "./learn-home";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentSession: vi.fn(),
  cancelAgentSession: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  readRepoInstructions: vi.fn(async () => null),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: vi.fn(async (path: string) => path),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => ({ globalInstructions: "" })),
}));
vi.mock("@/features/research/persistence", () => ({
  loadPersistedResearch: vi.fn(async () => []),
  savePersistedResearch: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/sandbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox")>()),
  cleanupHostAgentHome: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/features/sessions/watching", () => ({
  isWatchingAgentSurface: () => true,
}));

const RESET =
  "GitDesktop could not continue the earlier opencode conversation, so this turn started a new one. The agent does not remember the earlier turns.";

interface Run {
  args: AgentSessionArgs;
  emit: (ev: ReviewEvent) => void;
  settle: (v?: ReviewEvent | null) => void;
}

let runs: Run[] = [];

function research(
  id: string,
  nativeSessionId: string | null = null,
): ResearchRun {
  return {
    id,
    repoPath: "C:/repo",
    agent: "opencode",
    model: "",
    effort: "",
    depth: "deep",
    sessionId: `sid-${id}`,
    nativeSessionId,
    origin: { topic: "Topic", depth: "deep" },
    seed: null,
    generating: false,
    stopped: false,
    text: "",
    status: "",
    segments: [],
    report: null,
    costUsd: null,
    reportPath: null,
    error: null,
  };
}

const find = (id: string) =>
  useResearchStore.getState().runs.find((r) => r.id === id);
const stored = (id: string) => find(id)?.nativeSessionId;
const segmentsOf = (id: string) => find(id)?.segments ?? [];
const patchRun = (id: string, p: Partial<ResearchRun>) =>
  useResearchStore.setState({
    runs: useResearchStore
      .getState()
      .runs.map((r) => (r.id === id ? { ...r, ...p } : r)),
  });

interface Turn {
  args: AgentSessionArgs;
  emit: (ev: ReviewEvent) => void;
  finish: () => Promise<void>;
  fail: (message: string) => Promise<void>;
  /** Settles a superseded turn, which never clears `generating` itself. */
  settleStale: () => Promise<void>;
}

/** Starts one follow-up through the public `sendFollowUp` and returns its run. */
async function startTurn(id: string): Promise<Turn> {
  const before = runs.length;
  useResearchStore.getState().sendFollowUp(id, "Go deeper", "deep", "");
  await vi.waitFor(() => expect(runs.length).toBe(before + 1));
  const run = runs[before];
  const settled = async () =>
    vi.waitFor(() => expect(find(id)?.generating ?? false).toBe(false));
  return {
    args: run.args,
    emit: run.emit,
    finish: async () => {
      run.settle();
      await settled();
    },
    fail: async (message) => {
      run.emit({ kind: "error", message, partialText: null, timedOut: false });
      run.settle();
      await settled();
    },
    settleStale: async () => {
      run.settle();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

beforeEach(() => {
  runs = [];
  vi.mocked(cancelAgentSession).mockClear();
  vi.mocked(runAgentSession).mockImplementation(
    (args) =>
      new Promise<ReviewEvent | null>((resolve) => {
        runs.push({
          args,
          emit: args.onEvent,
          settle: (v: ReviewEvent | null = null) => resolve(v),
        });
      }),
  );
  // Reset, so a held read a failed test queued never leaks into the next.
  vi.mocked(readRepoInstructions).mockReset();
  vi.mocked(readRepoInstructions).mockResolvedValue(null);
  useResearchStore.setState({
    runs: [],
    hydrated: true,
    activeResearchId: null,
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

/** Waits until `count` processes were started. */
const spawned = (count: number) =>
  vi.waitFor(() => expect(runs).toHaveLength(count));

const ARGS: ResearchGenerateArgs = {
  repoPath: "C:/repo",
  agent: "opencode",
  model: "",
  effort: "",
  topic: "Topic",
  depth: "deep",
};

const notice = (code: string, text: string): ReviewEvent => ({
  kind: "notice",
  code,
  text,
});
const native = (id: string): ReviewEvent => ({ kind: "nativeSession", id });
const notes = (id: string) => segmentsOf(id).filter((s) => s.type === "note");
const BODY = "# Findings\n\nThe cache is per repository.";

describe("research store: a finished turn leaves no status line", () => {
  const RECONNECTING = "Reconnecting... 1/2";
  const done = (text: string, isError = false): ReviewEvent => ({
    kind: "done",
    text,
    isError,
    costUsd: null,
  });
  it.each<[string, ReviewEvent | null]>([
    [
      "an error event",
      { kind: "error", message: "gone", partialText: null, timedOut: false },
    ],
    ["an errored done", done("boom", true)],
    ["an empty answer", null],
    ["a finished answer", done(BODY)],
  ])("%s", async (_case, end) => {
    useResearchStore.setState({ runs: [research("a")] });
    const run = await startTurn("a");
    run.emit({ kind: "status", text: RECONNECTING });
    expect(find("a")?.status).toBe(RECONNECTING);
    if (end) run.emit(end);
    await run.finish();
    expect(find("a")).toMatchObject({ generating: false, status: "" });
  });

  it("a rejected run", async () => {
    let reject!: (e: unknown) => void;
    vi.mocked(runAgentSession).mockImplementationOnce((args) => {
      args.onEvent({ kind: "status", text: RECONNECTING });
      return new Promise((_, rej) => {
        reject = rej;
      });
    });
    useResearchStore.setState({ runs: [research("a")] });
    useResearchStore.getState().sendFollowUp("a", "More", "deep", "");
    await vi.waitFor(() => expect(find("a")?.status).toBe(RECONNECTING));
    reject(new Error("spawn died"));
    await vi.waitFor(() => expect(find("a")?.generating).toBe(false));
    expect(find("a")).toMatchObject({ status: "", error: "spawn died" });
  });
});

describe("research store: notices and the stored conversation id", () => {
  it("(1) a re-key replaces the stored id once and adds no note", async () => {
    useResearchStore.setState({ runs: [research("a", "ses_abc")] });
    const run = await startTurn("a");
    run.emit(notice("nativeSessionRekey", ""));
    run.emit(native("oc2:w:ses_abc"));
    run.emit({ kind: "delta", text: "Working." });
    run.emit(native("oc2:w:ses_other"));
    await run.finish();
    expect(stored("a")).toBe("oc2:w:ses_abc");
    expect(notes("a")).toEqual([]);
  });

  it("(2) a token already stored is left untouched", async () => {
    useResearchStore.setState({ runs: [research("a", "oc2:p:ses_abc")] });
    const run = await startTurn("a");
    expect(run.args.nativeSessionId).toBe("oc2:p:ses_abc");
    run.emit(native("oc2:p:ses_abc"));
    await run.finish();
    expect(stored("a")).toBe("oc2:p:ses_abc");
  });

  it("(3) a reset shows its note and the first new id replaces the stored one", async () => {
    useResearchStore.setState({ runs: [research("a", "oc2:w:ses_old")] });
    const run = await startTurn("a");
    run.emit(notice("nativeSessionReset", RESET));
    run.emit(native("ses_new"));
    run.emit({ kind: "delta", text: "Working." });
    run.emit(native("ses_other"));
    expect(segmentsOf("a")[0]).toEqual({ type: "note", text: RESET });
    expect(find("a")?.text).toBe("Working.");
    expect(find("a")?.status).not.toContain(RESET);
    await run.finish();
    expect(stored("a")).toBe("ses_new");
  });

  it("(4) a reset turn that fails before any id keeps the stored id", async () => {
    useResearchStore.setState({ runs: [research("a", "oc2:w:ses_old")] });
    const run = await startTurn("a");
    run.emit(notice("nativeSessionReset", RESET));
    await run.fail("bad model");
    expect(stored("a")).toBe("oc2:w:ses_old");
    expect(notes("a")).toEqual([{ type: "note", text: RESET }]);
  });

  it("(4a) the next turn sends the same id, resets again and is replaced", async () => {
    useResearchStore.setState({ runs: [research("a", "oc2:w:ses_old")] });
    const first = await startTurn("a");
    first.emit(notice("nativeSessionReset", RESET));
    await first.fail("bad model");

    const second = await startTurn("a");
    expect(second.args.nativeSessionId).toBe("oc2:w:ses_old");
    second.emit(notice("nativeSessionReset", RESET));
    second.emit(native("ses_new"));
    expect(notes("a")).toEqual([{ type: "note", text: RESET }]);
    await second.finish();
    expect(stored("a")).toBe("ses_new");
  });

  it("(4b) the armed flag dies with its run", async () => {
    useResearchStore.setState({ runs: [research("a", "oc2:w:ses_old")] });
    const first = await startTurn("a");
    first.emit(notice("nativeSessionReset", RESET));
    await first.fail("bad model");

    const second = await startTurn("a");
    second.emit(native("ses_x"));
    await second.finish();
    expect(stored("a")).toBe("oc2:w:ses_old");
  });

  it("(4c) one research run's notice never arms another's", async () => {
    useResearchStore.setState({
      runs: [research("a"), research("b", "ses_b")],
    });
    const runA = await startTurn("a");
    const runB = await startTurn("b");
    runA.emit(notice("nativeSessionRekey", ""));
    runB.emit(native("ses_y"));
    await runA.finish();
    await runB.finish();
    expect(stored("b")).toBe("ses_b");
  });

  it("(5) with none stored the first id is kept and later ones ignored", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const run = await startTurn("a");
    run.emit(native("ses_first"));
    run.emit(native("ses_second"));
    await run.finish();
    expect(stored("a")).toBe("ses_first");
  });

  it("(6) sign-in notes: copied is silent, the others show, none touches the id", async () => {
    useResearchStore.setState({ runs: [research("a", "ses_abc")] });
    const run = await startTurn("a");
    run.emit(notice("signInsCopied", "Copied this computer's sign-ins."));
    expect(segmentsOf("a")).toEqual([]);
    run.emit(notice("signInsNotCopied", "Could not copy the sign-ins."));
    run.emit(notice("noSignIns", "There were no sign-ins to copy."));
    run.emit(notice("futureCode", "Something new."));
    run.emit(notice("futureCode", ""));
    expect(segmentsOf("a")).toEqual([
      { type: "note", text: "Could not copy the sign-ins." },
      { type: "note", text: "There were no sign-ins to copy." },
      { type: "note", text: "Something new." },
    ]);
    await run.finish();
    expect(stored("a")).toBe("ses_abc");
  });

  it("(6) a sign-in or unknown notice never arms the replacement", async () => {
    useResearchStore.setState({ runs: [research("a", "ses_abc")] });
    const first = await startTurn("a");
    first.emit(notice("signInsNotCopied", "Could not copy the sign-ins."));
    first.emit(native("ses_x"));
    await first.finish();
    expect(stored("a")).toBe("ses_abc");

    const second = await startTurn("a");
    second.emit(notice("futureCode", "Something new."));
    second.emit(native("ses_x"));
    await second.finish();
    expect(stored("a")).toBe("ses_abc");
  });

  for (const live of [null, "ses_live"]) {
    it(`(7) a turn a Restart replaced adds no note and stores no id (live id ${live})`, async () => {
      useResearchStore.setState({ runs: [research("a", "ses_abc")] });
      const run = await startTurn("a");
      patchRun("a", { sessionId: "sid-restarted", nativeSessionId: live });
      run.emit(notice("nativeSessionReset", RESET));
      run.emit(native("x"));
      await run.settleStale();
      expect(notes("a")).toEqual([]);
      expect(stored("a")).toBe(live);
    });
  }

  it("(8) a research run removed mid-run takes no notice or id", async () => {
    useResearchStore.setState({ runs: [research("a", "ses_abc")] });
    const run = await startTurn("a");
    useResearchStore.getState().remove("a");
    expect(() => {
      run.emit(notice("nativeSessionReset", RESET));
      run.emit(native("ses_new"));
    }).not.toThrow();
    await run.finish();
    expect(useResearchStore.getState().runs).toEqual([]);
  });
  it("(9) a cancelled armed turn's late id never replaces the next turn's", async () => {
    useResearchStore.setState({ runs: [research("a", "oc2:w:ses_old")] });
    const a = await startTurn("a");
    a.emit(notice("nativeSessionReset", RESET));
    useResearchStore.getState().cancel("a");
    const b = await startTurn("a");
    b.emit(notice("nativeSessionReset", RESET));
    b.emit(native("ses_B"));
    a.emit(native("ses_A"));
    await b.finish();
    await a.settleStale();
    expect(stored("a")).toBe("ses_B");
  });

  it("(10) a cancelled turn's late output never reaches the next turn", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const a = await startTurn("a");
    a.emit({ kind: "delta", text: "A1" });
    useResearchStore.getState().cancel("a");
    const b = await startTurn("a");
    b.emit({ kind: "delta", text: "B1" });
    a.emit({ kind: "delta", text: "A-late" });
    a.emit({ kind: "tool", tool: "read", target: "a.ts" });
    a.emit({ kind: "done", text: "A-late", costUsd: 9, isError: false });
    expect(find("a")?.text).toBe("B1");
    expect(segmentsOf("a")).toEqual([{ type: "text", text: "B1" }]);
    expect(find("a")?.costUsd).toBeNull();
    await a.settleStale();
    expect(find("a")?.generating).toBe(true);
    expect(find("a")?.error).toBeNull();
    await b.finish();
    expect(find("a")?.generating).toBe(false);
  });

  it("(11) a single turn is unaffected", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const a = await startTurn("a");
    a.emit({ kind: "delta", text: BODY });
    a.emit({ kind: "tool", tool: "read", target: "a.ts" });
    a.emit({ kind: "done", text: BODY, costUsd: 0.5, isError: false });
    await a.finish();
    expect(find("a")?.text).toBe(BODY);
    expect(segmentsOf("a")).toEqual([
      { type: "text", text: BODY },
      { type: "tool", tool: "read", target: "a.ts" },
    ]);
    expect(find("a")?.costUsd).toBe(0.5);
    expect(find("a")?.generating).toBe(false);
    expect(find("a")?.report).not.toBeNull();
  });

  it("(12) a run removed and re-added under its id refuses the old turn", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const a = await startTurn("a");
    useResearchStore.getState().remove("a");
    useResearchStore.setState({ runs: [research("a")] });
    a.emit({ kind: "delta", text: "A-late" });
    a.emit(notice("nativeSessionReset", RESET));
    a.emit(native("ses_A"));
    await a.settleStale();
    expect(find("a")?.text).toBe("");
    expect(find("a")?.report).toBeNull();
    expect(stored("a")).toBeNull();
  });
  it("(13) a stopped turn still records its late id when no newer turn exists", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const a = await startTurn("a");
    useResearchStore.getState().cancel("a");
    a.emit(native("ses_late"));
    a.emit({ kind: "delta", text: "late" });
    await a.settleStale();
    expect(stored("a")).toBe("ses_late");
    expect(find("a")?.text).toBe("");
    expect(find("a")?.generating).toBe(false);
  });

  it("(14) a stopped turn's reset still replaces the stored id, without its note", async () => {
    useResearchStore.setState({ runs: [research("a", "oc2:w:ses_old")] });
    const a = await startTurn("a");
    useResearchStore.getState().cancel("a");
    a.emit(notice("nativeSessionReset", RESET));
    a.emit(native("ses_new"));
    await a.settleStale();
    expect(stored("a")).toBe("ses_new");
    expect(notes("a")).toEqual([]);
  });
  it("(15) a turn a later cancelled turn replaced never overwrites its id", async () => {
    useResearchStore.setState({ runs: [research("a", "oc2:w:ses_old")] });
    const a = await startTurn("a");
    a.emit(notice("nativeSessionReset", RESET));
    useResearchStore.getState().cancel("a");
    const b = await startTurn("a");
    b.emit(notice("nativeSessionReset", RESET));
    b.emit(native("ses_B"));
    useResearchStore.getState().cancel("a");
    a.emit(native("ses_A"));
    await b.settleStale();
    await a.settleStale();
    expect(stored("a")).toBe("ses_B");
  });

  it("(16) of two cancelled turns only the last records its late id", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const a = await startTurn("a");
    useResearchStore.getState().cancel("a");
    const b = await startTurn("a");
    useResearchStore.getState().cancel("a");
    a.emit(native("ses_A"));
    b.emit(native("ses_B"));
    await b.settleStale();
    await a.settleStale();
    expect(stored("a")).toBe("ses_B");
  });

  it.each(["old", "new"] as const)(
    "(17) Stop then Restart during turn-1 setup starts one turn, on the restart's session id (%s setup settles first)",
    async (first) => {
      const one = deferred<string | null>();
      const two = deferred<string | null>();
      vi.mocked(readRepoInstructions)
        .mockImplementationOnce(() => one.promise)
        .mockImplementationOnce(() => two.promise);
      const id = useResearchStore.getState().start(ARGS);
      const s1 = find(id)?.sessionId;
      useResearchStore.getState().cancel(id);
      useResearchStore.getState().restart(id);
      const s2 = find(id)?.sessionId;
      expect(s2).not.toBe(s1);
      for (const held of first === "old" ? [one, two] : [two, one]) {
        held.resolve(null);
        await flush();
      }
      expect(runs).toHaveLength(1);
      expect(runs[0].args.sessionId).toBe(s2);
      expect(runs[0].args.resume).toBe(false);
      runs[0].emit({ kind: "delta", text: BODY });
      expect(find(id)?.text).toBe(BODY);
      expect(find(id)?.generating).toBe(true);
      expect(find(id)?.stopped).toBe(false);
      runs[0].emit({ kind: "done", text: BODY, costUsd: 0.1, isError: false });
      runs[0].settle();
      await vi.waitFor(() => expect(find(id)?.generating).toBe(false));
      expect(find(id)?.report).not.toBeNull();
    },
  );

  const PARTIAL = {
    text: "Partial.",
    segments: [{ type: "text", text: "Partial." }],
    costUsd: 0.2,
  } satisfies Partial<ResearchRun>;
  it.each([
    {
      route: "start",
      begin: () => useResearchStore.getState().start(ARGS),
      kept: { text: "" },
    },
    {
      route: "restart",
      begin: () => {
        useResearchStore.setState({
          runs: [{ ...research("a"), stopped: true, ...PARTIAL }],
        });
        useResearchStore.getState().restart("a");
        return "a";
      },
      // The old turn's text stays up; its cost belongs to the ended conversation.
      kept: { ...PARTIAL, costUsd: null },
    },
  ])(
    "(18) a Stop during a turn's setup starts nothing and stays stopped ($route route)",
    async ({ begin, kept }) => {
      const held = deferred<string | null>();
      vi.mocked(readRepoInstructions).mockImplementationOnce(
        () => held.promise,
      );
      const id = begin();
      expect(find(id)?.generating).toBe(true);
      useResearchStore.getState().cancel(id);
      held.resolve(null);
      await flush();
      expect(runs).toEqual([]);
      expect(find(id)).toMatchObject({
        stopped: true,
        generating: false,
        error: null,
        ...kept,
      });
    },
  );

  it("(19) a follow-up sent after a Stop during setup keeps its turn", async () => {
    const held = deferred<string | null>();
    vi.mocked(readRepoInstructions).mockImplementationOnce(() => held.promise);
    const id = useResearchStore.getState().start(ARGS);
    useResearchStore.getState().cancel(id);
    useResearchStore.getState().sendFollowUp(id, "Go deeper", "deep", "");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0].args.resume).toBe(true);
    held.resolve(null);
    await flush();
    expect(runs).toHaveLength(1);
    runs[0].emit({ kind: "delta", text: "B1" });
    expect(find(id)?.text).toBe("B1");
    expect(find(id)?.generating).toBe(true);
  });

  it("(20) a run dismissed during setup and re-added under its id starts nothing", async () => {
    const held = deferred<string | null>();
    vi.mocked(readRepoInstructions).mockImplementationOnce(() => held.promise);
    const id = useResearchStore.getState().start(ARGS);
    useResearchStore.getState().remove(id);
    useResearchStore.setState({ runs: [research(id)] });
    held.resolve(null);
    await flush();
    expect(runs).toEqual([]);
    expect(find(id)?.generating).toBe(false);
  });
});

describe("research store: every Stop and Dismiss cancels its own run id", () => {
  const cancelCalls = () => vi.mocked(cancelAgentSession).mock.calls;

  it("(21) [T4] a follow-up after a Stop during setup runs under a new run id", async () => {
    const held = deferred<string | null>();
    vi.mocked(readRepoInstructions).mockImplementationOnce(() => held.promise);
    const id = useResearchStore.getState().start(ARGS);
    useResearchStore.getState().cancel(id);
    expect(cancelCalls()).toHaveLength(1);
    const stoppedId = cancelCalls()[0][0];
    expect(stoppedId).not.toBe(find(id)?.sessionId);
    useResearchStore.getState().sendFollowUp(id, "Go deeper", "deep", "");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0].args.runId).not.toBe(stoppedId);
    held.resolve(null);
    await flush();
    runs[0].settle();
  });

  it("(22) [T5] Dismiss cancels the generating turn by its run id", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const turn = await startTurn("a");
    useResearchStore.getState().remove("a");
    expect(cancelCalls()).toEqual([[runs[0].args.runId]]);
    expect(runs[0].args.runId).not.toBe("sid-a");
    await turn.settleStale();
  });

  it("(23) [T7] Restart then Stop targets the new run", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const first = await startTurn("a");
    useResearchStore.getState().cancel("a");
    await first.settleStale();
    useResearchStore.getState().restart("a");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    useResearchStore.getState().cancel("a");
    expect(cancelCalls()).toEqual([[runs[0].args.runId], [runs[1].args.runId]]);
    expect(runs[1].args.runId).not.toBe(runs[0].args.runId);
    expect(runs[1].args.sessionId).not.toBe("sid-a");
    expect(runs[1].args.sessionId).toBe(find("a")?.sessionId);
    runs[1].settle();
    await flush();
  });

  it("(24) [T6] a distill cancels by its own run id, and the next turn gets another", async () => {
    useResearchStore.setState({
      runs: [
        {
          ...research("a"),
          agent: "claude",
          report: { title: "T", report: BODY },
        },
      ],
    });
    const p = useResearchStore.getState().distillPlanBrief("a");
    await spawned(1);
    useResearchStore.getState().cancel("a");
    expect(cancelCalls()).toEqual([[runs[0].args.runId]]);
    expect(runs[0].args.runId).not.toBe("sid-a");
    runs[0].settle();
    await p;
    await startTurn("a");
    expect(runs[1].args.runId).not.toBe(runs[0].args.runId);
    useResearchStore.getState().cancel("a");
    expect(cancelAgentSession).toHaveBeenLastCalledWith(runs[1].args.runId);
    runs[1].settle();
    await flush();
  });
});

describe("distill", () => {
  const claudeRun: ResearchRun = {
    ...research("a"),
    agent: "claude",
    report: { title: "T", report: BODY },
  };
  const store = () => useResearchStore.getState();
  const cancelCalls = () => vi.mocked(cancelAgentSession).mock.calls;
  const flags = () => ({
    distilling: find("a")?.distilling,
    distillStopping: find("a")?.distillStopping,
  });
  const IDLE = { distilling: false, distillStopping: false };
  const done = (text: string, costUsd: number | null): ReviewEvent => ({
    kind: "done",
    text,
    costUsd,
    isError: false,
  });

  beforeEach(() => {
    vi.mocked(cancelAgentSession).mockClear();
    vi.mocked(toastError).mockClear();
    useResearchStore.setState({ runs: [claudeRun] });
  });

  it("D1 a Stop holds the run until the stopped distill settles; a re-click starts nothing", async () => {
    const p1 = store().distillPlanBrief("a");
    await spawned(1);
    runs[0].emit({ kind: "delta", text: "narr" });
    store().cancel("a");
    expect(flags()).toEqual({ distilling: true, distillStopping: true });
    expect(cancelCalls()).toEqual([[runs[0].args.runId]]);
    const p2 = store().distillPlanBrief("a");
    expect(await p2).toBeNull();
    expect(runs).toHaveLength(1);
    runs[0].settle();
    expect(await p1).toBeNull();
    expect(flags()).toEqual(IDLE);
  });

  it("D2a a stopped distill that still returns a terminal event hands off raw", async () => {
    const p = store().distillPlanBrief("a");
    await spawned(1);
    store().cancel("a");
    const ev = done("BRIEF", 0.3);
    runs[0].emit(ev);
    runs[0].settle(ev);
    expect(await p).toBeNull();
    expect(find("a")?.costUsd).toBeNull();
    expect(flags()).toEqual(IDLE);
  });

  it("D2b a distill whose command returns null with no Stop hands off raw", async () => {
    const p = store().distillPlanBrief("a");
    await spawned(1);
    runs[0].emit({ kind: "delta", text: "narr" });
    runs[0].settle(null);
    expect(await p).toBeNull();
    expect(flags()).toEqual(IDLE);
  });

  it("D3 a finished distill returns its brief", async () => {
    const p = store().distillPlanBrief("a");
    await spawned(1);
    runs[0].emit({ kind: "delta", text: "narr" });
    const ev = done("## Brief\n\nDo X.", 0.2);
    runs[0].emit(ev);
    runs[0].settle(ev);
    expect(await p).toBe("## Brief\n\nDo X.");
    expect(flags()).toEqual(IDLE);
    expect(find("a")?.costUsd).toBe(0.2);
  });

  it("D3a a distill adds its cost to the turn it distills, within the run's total", async () => {
    const history = [
      { prompt: "", text: BODY, report: null, costUsd: 0.5 },
      { prompt: "more", text: BODY, report: null, costUsd: null },
    ];
    useResearchStore.setState({
      runs: [{ ...claudeRun, costUsd: 0.3, history }],
    });
    const p = store().distillPlanBrief("a");
    await spawned(1);
    const ev = done("## Brief\n\nDo X.", 0.2);
    runs[0].emit(ev);
    runs[0].settle(ev);
    await p;
    expect(find("a")?.costUsd).toBeCloseTo(0.5, 10);
    expect(researchCost(find("a") as ResearchRun)).toBeCloseTo(1, 10);
  });

  it("D3a2 a brief leaves out the run's own folders and links into them", async () => {
    useUiStore.setState({ repoPath: "C:/other" });
    const p = store().distillPlanBrief("a");
    await spawned(1);
    const ev = done(
      "narr C:/repo/n.ts\n\n## Brief\n\nEdit [a](C:/repo/a.ts#L5) and `C:/repo/b.ts`.",
      null,
    );
    runs[0].emit(ev);
    runs[0].settle(ev);
    expect(await p).toBe("## Brief\n\nEdit a:5 and `b.ts`.");
  });

  it("D3b an error event or a rejected invoke returns null without throwing", async () => {
    const p1 = store().distillPlanBrief("a");
    await spawned(1);
    // Text already streamed, so only the error event itself makes this null.
    runs[0].emit({ kind: "delta", text: "## Brief\n\nPartial." });
    const failure: ReviewEvent = {
      kind: "error",
      message: "boom",
      partialText: null,
      timedOut: false,
    };
    runs[0].emit(failure);
    runs[0].settle(failure);
    expect(await p1).toBeNull();
    expect(flags()).toEqual(IDLE);

    vi.mocked(runAgentSession).mockImplementationOnce(() =>
      Promise.reject(new Error("x")),
    );
    const p2 = store().distillPlanBrief("a");
    expect(await p2).toBeNull();
    expect(flags()).toEqual(IDLE);
  });

  it("D4 a follow-up during stopping starts nothing, and nothing is queued", async () => {
    const p = store().distillPlanBrief("a");
    await spawned(1);
    store().cancel("a");
    store().sendFollowUp("a", "more", "deep", "");
    await flush();
    expect(runs).toHaveLength(1);
    runs[0].settle();
    await p;
    await flush();
    expect(runs).toHaveLength(1);
    store().sendFollowUp("a", "more", "brainstorm", "sonnet");
    // The run carries this turn's picks onward.
    expect(find("a")).toMatchObject({ depth: "brainstorm", model: "sonnet" });
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    await flush();
    expect(runs).toHaveLength(2);
    runs[1].settle();
    await flush();
  });

  it("D5a Dismiss stops a running distill", async () => {
    const p = store().distillPlanBrief("a");
    await spawned(1);
    store().remove("a");
    expect(cancelCalls()).toEqual([[runs[0].args.runId]]);
    runs[0].settle();
    expect(await p).toBeNull();
    expect(find("a")).toBeUndefined();
  });

  it("D5b Dismiss after a Stop re-sends the cancel and the late settle writes nothing", async () => {
    const p = store().distillPlanBrief("a");
    await spawned(1);
    store().cancel("a");
    store().remove("a");
    expect(cancelCalls()).toEqual([[runs[0].args.runId], [runs[0].args.runId]]);
    runs[0].settle();
    expect(await p).toBeNull();
    expect(find("a")).toBeUndefined();
  });

  it("D6 a new distill after a stopped one settled works", async () => {
    const p1 = store().distillPlanBrief("a");
    await spawned(1);
    store().cancel("a");
    runs[0].settle();
    await p1;
    const p2 = store().distillPlanBrief("a");
    await spawned(2);
    expect(runs[1].args.runId).not.toBe(runs[0].args.runId);
    expect(flags()).toEqual({ distilling: true, distillStopping: false });
    const ev = done("BRIEF", null);
    runs[1].emit(ev);
    runs[1].settle(ev);
    expect(await p2).toBe("BRIEF");
    expect(flags()).toEqual(IDLE);
  });

  it("D8 a distill starts once the user's folders are known", async () => {
    const home = await holdHome();
    const p = store().distillPlanBrief("a");
    await settled();
    expect(runs).toEqual([]);
    expect(flags()).toEqual({ distilling: true, distillStopping: false });
    await home.known("C:/Users/jo");
    await spawned(1);
    const ev = done("Read C:/Users/jo/a.ts.", null);
    runs[0].emit(ev);
    runs[0].settle(ev);
    expect(await p).toBe("Read ~/a.ts.");
  });

  it("D8a a distill runs as before when neither lookup answers", async () => {
    const home = await holdHome();
    vi.mocked(repoIdentityStrict).mockRejectedValueOnce(new Error("no git"));
    const p = store().distillPlanBrief("a");
    await home.fail();
    await spawned(1);
    const ev = done("BRIEF", null);
    runs[0].emit(ev);
    runs[0].settle(ev);
    expect(await p).toBe("BRIEF");
  });

  it.each(["cancel", "remove"] as const)(
    "D8b a %s before that starts nothing and hands off raw",
    async (act) => {
      const home = await holdHome();
      const p = store().distillPlanBrief("a");
      await settled();
      store()[act]("a");
      await home.known("C:/Users/jo");
      expect(await p).toBeNull();
      expect(runs).toEqual([]);
      if (act === "cancel") {
        expect(flags()).toEqual(IDLE);
        expect(find("a")?.report).toEqual(claudeRun.report);
      }
    },
  );

  it("D9 a stuck distill flag with no owner clears on Stop", () => {
    useResearchStore.setState({ runs: [{ ...claudeRun, distilling: true }] });
    store().cancel("a");
    expect(flags()).toEqual(IDLE);
    expect(cancelCalls()).toEqual([]);
  });

  it("D10a a Stop whose cancel fails gives the Stop back", async () => {
    const err = new Error("ipc down");
    vi.mocked(cancelAgentSession).mockRejectedValueOnce(err);
    const p = store().distillPlanBrief("a");
    await spawned(1);
    store().cancel("a");
    expect(find("a")?.distillStopping).toBe(true);
    await flush();
    expect(flags()).toEqual({ distilling: true, distillStopping: false });
    expect(distillPhase(find("a") ?? {})).toBe("distilling");
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(err);
    store().cancel("a");
    expect(cancelCalls()).toEqual([[runs[0].args.runId], [runs[0].args.runId]]);
    expect(find("a")?.distillStopping).toBe(true);
    await flush();
    const ev = done("BRIEF", null);
    runs[0].emit(ev);
    runs[0].settle(ev);
    expect(await p).toBeNull();
    expect(flags()).toEqual(IDLE);
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it("D10b a reverted Stop lets the distill return its brief", async () => {
    vi.mocked(cancelAgentSession).mockRejectedValueOnce(new Error("ipc down"));
    const p = store().distillPlanBrief("a");
    await spawned(1);
    store().cancel("a");
    await flush();
    const ev = done("BRIEF", null);
    runs[0].emit(ev);
    runs[0].settle(ev);
    expect(await p).toBe("BRIEF");
    expect(flags()).toEqual(IDLE);
  });

  it("D10c a cancel that fails after the distill settled changes nothing", async () => {
    let reject!: (e: Error) => void;
    const held = new Promise<void>((_, rej) => {
      reject = rej;
    });
    vi.mocked(cancelAgentSession).mockImplementationOnce(() => held);
    const p = store().distillPlanBrief("a");
    await spawned(1);
    store().cancel("a");
    runs[0].settle();
    expect(await p).toBeNull();
    expect(flags()).toEqual(IDLE);
    reject(new Error("late"));
    await flush();
    expect(flags()).toEqual(IDLE);
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("research store: the prompts follow the run's own agent", () => {
  /** The first turn's system and user prompt, then a switched follow-up's prompt. */
  async function promptsOf(agent: ResearchGenerateArgs["agent"]) {
    const id = useResearchStore.getState().start({ ...ARGS, agent });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const first = `${runs[0].args.systemPrompt}\n${runs[0].args.userPrompt}`;
    runs[0].settle();
    await vi.waitFor(() => expect(find(id)?.generating).toBe(false));
    useResearchStore.getState().sendFollowUp(id, "m", "brainstorm", "");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    const followUp = runs[1].args.userPrompt;
    runs[1].settle();
    await flush();
    return { first, followUp };
  }
  const BY_PATH =
    'names in its "Repository:" line, reading files there by absolute path';

  it("an Antigravity run is told it searches only and reads the repository by path", async () => {
    const { first, followUp } = await promptsOf("antigravity");
    for (const text of [first, followUp]) {
      expect(text).toContain(BY_PATH);
      expect(text).toContain("web search");
      expect(text).not.toContain("fetch");
      expect(text).not.toContain("you actually read");
    }
    expect(first).toContain("This run cannot open pages");
  });

  it("a Claude run keeps the page-reading wording and no by-path rule", async () => {
    const { first, followUp } = await promptsOf("claude");
    for (const text of [first, followUp]) {
      expect(text).toContain("web search/fetch");
      expect(text).not.toContain(BY_PATH);
    }
    expect(first).not.toContain("This run cannot open pages");
  });
});

describe("research store: links to local files", () => {
  const LINK = "[`src/a.ts`](file:///C:/Users/me/repo/src/a.ts#L5)";
  const MD = `# About ${LINK}\n\nRead ${LINK}.`;
  const CLEAN = "# About `.../src/a.ts`:5\n\nRead `.../src/a.ts`:5.";

  it.each([
    ["plain", MD],
    ["wrapped in a fence", `\`\`\`markdown\n${MD}\n\`\`\``],
  ])("never reach the report (%s answer)", async (_how, text) => {
    useResearchStore.setState({ runs: [research("a")] });
    const run = await startTurn("a");
    run.emit({ kind: "done", text, costUsd: null, isError: false });
    await run.finish();
    expect(find("a")?.report).toEqual({
      title: "About `.../src/a.ts`:5",
      report: CLEAN,
    });
  });

  it("never reach the stored text, streamed or left by a killed run", async () => {
    useResearchStore.setState({ runs: [research("a"), research("b")] });
    const a = await startTurn("a");
    a.emit({ kind: "delta", text: MD });
    expect(find("a")?.text).toBe(CLEAN);
    await a.finish();
    const b = await startTurn("b");
    b.emit({
      kind: "error",
      message: "timed out",
      partialText: MD,
      timedOut: true,
    });
    await b.finish();
    expect(find("b")?.text).toBe(CLEAN);
  });

  it("never reach a distilled brief", async () => {
    useResearchStore.setState({
      runs: [{ ...research("a"), agent: "claude", text: CLEAN }],
    });
    const brief = useResearchStore.getState().distillPlanBrief("a");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const terminal: ReviewEvent = {
      kind: "done",
      text: MD,
      costUsd: null,
      isError: false,
    };
    runs[0].emit(terminal);
    runs[0].settle(terminal);
    expect(await brief).toBe(CLEAN);
  });
});

describe("research store: Antigravity's session folder", () => {
  const cleanups = () => vi.mocked(cleanupHostAgentHome).mock.calls;
  const agy = (id: string): ResearchRun => ({
    ...research(id),
    agent: "antigravity",
  });

  beforeEach(() => vi.mocked(cleanupHostAgentHome).mockClear());

  it("remove cleans the run's folder under its session id", () => {
    useResearchStore.setState({ runs: [agy("a")] });
    useResearchStore.getState().remove("a");
    expect(cleanups()).toEqual([["sid-a"]]);
  });

  it("restart cleans under the id the run had before", async () => {
    useResearchStore.setState({ runs: [agy("a")] });
    useResearchStore.getState().restart("a");
    expect(cleanups()).toEqual([["sid-a"]]);
    expect(find("a")?.sessionId).not.toBe("sid-a");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    runs[0].settle();
    await flush();
  });

  it("a removal mid-turn sends the cleanup once, after the cancel, while the turn still runs", async () => {
    useResearchStore.setState({ runs: [agy("a")] });
    const turn = await startTurn("a");
    useResearchStore.getState().remove("a");
    expect(cleanups()).toEqual([["sid-a"]]);
    const [cancelled] = vi.mocked(cancelAgentSession).mock.invocationCallOrder;
    const [cleaned] = vi.mocked(cleanupHostAgentHome).mock.invocationCallOrder;
    expect(cancelled).toBeLessThan(cleaned);
    await turn.settleStale();
    expect(cleanups()).toEqual([["sid-a"]]);
    expect(find("a")).toBeUndefined();
  });

  it("a Claude run calls nothing", async () => {
    useResearchStore.setState({
      runs: [
        { ...research("a"), agent: "claude" },
        { ...research("b"), agent: "claude" },
      ],
    });
    useResearchStore.getState().restart("a");
    useResearchStore.getState().remove("b");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    runs[0].settle();
    await flush();
    expect(cleanups()).toEqual([]);
  });
});

describe("research store: the run's own folders", () => {
  it("are shortened in the session report of turns with no parsed report", () => {
    const text = "narr\n\n# T\n\nSee `C:/repo/src/a.ts` and C:/repo.";
    const report = assembleSessionReport({
      ...research("a"),
      text,
      history: [
        {
          prompt: "Q",
          text: text.replace("a.ts", "b.ts"),
          report: null,
          costUsd: null,
        },
      ],
    });
    expect(report).toContain("See `src/a.ts` and repo.");
    expect(report).toContain("See `src/b.ts` and repo.");
    expect(report).not.toContain("C:/repo");
  });

  it("are shortened after another repository was opened", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    useUiStore.setState({ repoPath: "C:/repo" });
    const turn = await startTurn("a");
    useUiStore.setState({ repoPath: "C:/other" });
    turn.emit({ kind: "delta", text: "# T C:/repo/t\n\nSee C:/repo/src/a.ts" });
    expect(find("a")?.text).toBe("# T t\n\nSee src/a.ts");
    turn.emit({ kind: "delta", text: " in `C:/repo`, not C:/other/b.ts." });
    await turn.finish();
    expect(find("a")?.report?.report).toContain(
      "See src/a.ts in `repo`, not C:/other/b.ts.",
    );
    expect(JSON.stringify(find("a")?.report)).not.toContain("C:/repo");
  });

  it("are shortened when the home folder becomes known mid-run", async () => {
    useResearchStore.setState({ runs: [research("a")] });
    const turn = await startTurn("a");
    turn.emit({
      kind: "delta",
      text: "# T C:/Users/late\n\nC:/Users/late/a.ts",
    });
    expect(find("a")?.text).toContain("C:/Users/late");
    await learnHome("C:/Users/late");
    turn.emit({ kind: "delta", text: " in C:/repo." });
    await turn.finish();
    expect(find("a")?.text).toBe("# T ~\n\n~/a.ts in repo.");
    expect(find("a")?.report?.report).toContain("~/a.ts in repo.");
    expect(JSON.stringify(find("a")?.report)).not.toContain("late");
  });

  const READ = "I read C:/Users/jo/.config/a.json and C:/repo/src/a.ts.";
  const HEAD = "# Findings";

  it("are known before the turn starts, so no text ever holds one", async () => {
    const home = await holdHome();
    useResearchStore.setState({ runs: [research("a")] });
    const texts: string[] = [];
    onTestFinished(
      useResearchStore.subscribe(() => texts.push(find("a")?.text ?? "")),
    );
    const starting = startTurn("a");
    await settled();
    expect(runs).toEqual([]);
    await home.known("C:/Users/jo");
    const turn = await starting;
    const text = `\`\`\`git\n${HEAD}\n\n${READ}\n\`\`\``;
    turn.emit({ kind: "delta", text: READ });
    expect(find("a")?.text).toBe("I read ~/.config/a.json and src/a.ts.");
    turn.emit({ kind: "done", text, costUsd: null, isError: false });
    await turn.finish();
    expect(texts.join()).not.toContain("C:/");
    expect(find("a")?.report?.report).toContain(
      "I read ~/.config/a.json and src/a.ts.",
    );
  });

  it("hold no turn back when neither lookup answers", async () => {
    const home = await holdHome();
    vi.mocked(repoIdentityStrict).mockRejectedValueOnce(new Error("no git"));
    useResearchStore.setState({ runs: [research("a")] });
    const starting = startTurn("a");
    await home.fail();
    const turn = await starting;
    turn.emit({ kind: "delta", text: "C:/repo/a.ts C:/Users/jo/b.ts" });
    expect(find("a")?.text).toBe("a.ts C:/Users/jo/b.ts");
    await turn.finish();
  });

  it.each(["cancel", "remove"] as const)(
    "start nothing after a %s while they are looked up",
    async (act) => {
      const home = await holdHome();
      useResearchStore.setState({ runs: [research("a")] });
      useResearchStore.getState().sendFollowUp("a", "More", "deep", "");
      await settled();
      useResearchStore.getState()[act]("a");
      await home.known("C:/Users/jo");
      await settled();
      expect(runs).toEqual([]);
      if (act === "cancel")
        expect(find("a")).toMatchObject({
          generating: false,
          stopped: true,
          status: "",
          error: null,
        });
    },
  );

  it("start one turn after a Stop and a newer turn meanwhile", async () => {
    const home = await holdHome();
    useResearchStore.setState({ runs: [research("a")] });
    const store = useResearchStore.getState();
    store.sendFollowUp("a", "First", "deep", "");
    store.cancel("a");
    store.sendFollowUp("a", "Second", "deep", "");
    await home.known("C:/Users/jo");
    await settled();
    expect(runs).toHaveLength(1);
    expect(runs[0].args.userPrompt).toContain("Second");
    expect(find("a")).toMatchObject({ generating: true, stopped: false });
  });

  it.each([
    [
      "a fence, then a remark",
      `\`\`\`markdown\n${HEAD}\n\nUse it.\n\`\`\`\n\n${READ}`,
    ],
    [
      "narration, a fence, then a remark",
      `Here it is.\n\n\`\`\`markdown\n${HEAD}\n\nUse it.\n\`\`\`\n\n${READ}`,
    ],
    ["a fence labelled as code", `\`\`\`git\n${HEAD}\n\n${READ}\n\`\`\``],
  ])("are shortened in the report and the brief of %s", async (_how, text) => {
    await learnHome("C:/Users/jo");
    const clean = "I read ~/.config/a.json and src/a.ts.";
    const done: ReviewEvent = {
      kind: "done",
      text,
      costUsd: null,
      isError: false,
    };
    useResearchStore.setState({
      runs: [{ ...research("a"), agent: "claude" }],
    });
    const turn = await startTurn("a");
    turn.emit(done);
    await turn.finish();
    const report = find("a")?.report;
    expect(report?.title).toBe("Findings");
    expect(report?.report).toContain(clean);
    expect(JSON.stringify(report)).not.toContain("C:/");

    const pending = useResearchStore.getState().distillPlanBrief("a");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    runs[1].emit(done);
    runs[1].settle(done);
    const brief = await pending;
    expect(brief).toContain(clean);
    expect(brief).not.toContain("C:/");

    // A turn with no parsed report goes through the same unwrap.
    const session = assembleSessionReport({ ...research("b"), text });
    expect(session).toContain(clean);
    expect(session).not.toContain("C:/");
  });
});
