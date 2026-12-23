import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type GenerateArgs,
  type PlanRun,
  usePlanStore,
} from "@/features/plan/store";
import {
  type AgentSessionArgs,
  cancelAgentSession,
  type ReviewEvent,
  runAgentSession,
} from "@/lib/ai/agent";
import { validatePlanPaths } from "@/lib/ai/prompt";
import { cleanupHostAgentHome } from "@/lib/ai/sandbox";
import { gitListTracked, readRepoInstructions } from "@/lib/git/api";
import { repoIdentityStrict } from "@/lib/git/repo-identity";
import { useUiStore } from "@/lib/stores/ui";
import { holdHome, learnHome, settled } from "./learn-home";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentSession: vi.fn(),
  cancelAgentSession: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitListTracked: vi.fn(async () => []),
  readRepoInstructions: vi.fn(async () => null),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => ({ globalInstructions: "" })),
}));
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/sandbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox")>()),
  cleanupHostAgentHome: vi.fn(async () => undefined),
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/features/sessions/watching", () => ({
  isWatchingAgentSurface: () => true,
}));

/** The common git folder of each linked worktree the app knows. */
const gitFolders = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => gitFolders.get(path),
  repoIdentityStrict: vi.fn(async (path: string) => path),
}));

const RESET =
  "GitDesktop could not continue the earlier opencode conversation, so this turn started a new one. The agent does not remember the earlier turns.";

interface Run {
  args: AgentSessionArgs;
  emit: (ev: ReviewEvent) => void;
  settle: () => void;
}

let runs: Run[] = [];

function plan(id: string, nativeSessionId: string | null = null): PlanRun {
  return {
    id,
    repoPath: "C:/repo",
    agent: "opencode",
    model: "",
    effort: "",
    sessionId: `sid-${id}`,
    nativeSessionId,
    origin: { goal: "Goal", issueTitle: null },
    seed: null,
    generating: false,
    stopped: false,
    text: "",
    status: "",
    segments: [],
    draft: null,
    costUsd: null,
    implementedSessionId: null,
    error: null,
  };
}

const find = (id: string) =>
  usePlanStore.getState().runs.find((r) => r.id === id);
const stored = (id: string) => find(id)?.nativeSessionId;
const segmentsOf = (id: string) => find(id)?.segments ?? [];
const patchRun = (id: string, p: Partial<PlanRun>) =>
  usePlanStore.setState({
    runs: usePlanStore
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
  usePlanStore.getState().sendFollowUp(id, "Tighten step 2");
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
        runs.push({ args, emit: args.onEvent, settle: () => resolve(null) });
      }),
  );
  // Reset, so a held read a failed test queued never leaks into the next.
  vi.mocked(readRepoInstructions).mockReset();
  vi.mocked(readRepoInstructions).mockResolvedValue(null);
  vi.mocked(gitListTracked).mockReset();
  vi.mocked(gitListTracked).mockResolvedValue([]);
  usePlanStore.setState({ runs: [], hydrated: true, activePlanId: null });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const ARGS: GenerateArgs = {
  repoPath: "C:/repo",
  agent: "opencode",
  model: "",
  effort: "",
  goal: "Goal",
};

const notice = (code: string, text: string): ReviewEvent => ({
  kind: "notice",
  code,
  text,
});
const native = (id: string): ReviewEvent => ({ kind: "nativeSession", id });
const notes = (id: string) => segmentsOf(id).filter((s) => s.type === "note");
const BODY = "# Plan\n\nRead the config first.";

describe("plan store: a finished turn leaves no status line", () => {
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
    usePlanStore.setState({ runs: [plan("a")] });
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
    usePlanStore.setState({ runs: [plan("a")] });
    usePlanStore.getState().sendFollowUp("a", "More");
    await vi.waitFor(() => expect(find("a")?.status).toBe(RECONNECTING));
    reject(new Error("spawn died"));
    await vi.waitFor(() => expect(find("a")?.generating).toBe(false));
    expect(find("a")).toMatchObject({ status: "", error: "spawn died" });
  });
});

describe("plan store: notices and the stored conversation id", () => {
  it("(1) a re-key replaces the stored id once and adds no note", async () => {
    usePlanStore.setState({ runs: [plan("a", "ses_abc")] });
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
    usePlanStore.setState({ runs: [plan("a", "oc2:p:ses_abc")] });
    const run = await startTurn("a");
    expect(run.args.nativeSessionId).toBe("oc2:p:ses_abc");
    run.emit(native("oc2:p:ses_abc"));
    await run.finish();
    expect(stored("a")).toBe("oc2:p:ses_abc");
  });

  it("(3) a reset shows its note and the first new id replaces the stored one", async () => {
    usePlanStore.setState({ runs: [plan("a", "oc2:w:ses_old")] });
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
    usePlanStore.setState({ runs: [plan("a", "oc2:w:ses_old")] });
    const run = await startTurn("a");
    run.emit(notice("nativeSessionReset", RESET));
    await run.fail("bad model");
    expect(stored("a")).toBe("oc2:w:ses_old");
    expect(notes("a")).toEqual([{ type: "note", text: RESET }]);
  });

  it("(4a) the next turn sends the same id, resets again and is replaced", async () => {
    usePlanStore.setState({ runs: [plan("a", "oc2:w:ses_old")] });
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
    usePlanStore.setState({ runs: [plan("a", "oc2:w:ses_old")] });
    const first = await startTurn("a");
    first.emit(notice("nativeSessionReset", RESET));
    await first.fail("bad model");

    const second = await startTurn("a");
    second.emit(native("ses_x"));
    await second.finish();
    expect(stored("a")).toBe("oc2:w:ses_old");
  });

  it("(4c) one plan's notice never arms another plan's run", async () => {
    usePlanStore.setState({ runs: [plan("a"), plan("b", "ses_b")] });
    const runA = await startTurn("a");
    const runB = await startTurn("b");
    runA.emit(notice("nativeSessionRekey", ""));
    runB.emit(native("ses_y"));
    await runA.finish();
    await runB.finish();
    expect(stored("b")).toBe("ses_b");
  });

  it("(5) with none stored the first id is kept and later ones ignored", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    const run = await startTurn("a");
    run.emit(native("ses_first"));
    run.emit(native("ses_second"));
    await run.finish();
    expect(stored("a")).toBe("ses_first");
  });

  it("(6) sign-in notes: copied is silent, the others show, none touches the id", async () => {
    usePlanStore.setState({ runs: [plan("a", "ses_abc")] });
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
    usePlanStore.setState({ runs: [plan("a", "ses_abc")] });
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
      usePlanStore.setState({ runs: [plan("a", "ses_abc")] });
      const run = await startTurn("a");
      patchRun("a", { sessionId: "sid-restarted", nativeSessionId: live });
      run.emit(notice("nativeSessionReset", RESET));
      run.emit(native("x"));
      await run.settleStale();
      expect(notes("a")).toEqual([]);
      expect(stored("a")).toBe(live);
    });
  }

  it("(8) a plan removed mid-run takes no notice or id", async () => {
    usePlanStore.setState({ runs: [plan("a", "ses_abc")] });
    const run = await startTurn("a");
    usePlanStore.getState().remove("a");
    expect(() => {
      run.emit(notice("nativeSessionReset", RESET));
      run.emit(native("ses_new"));
    }).not.toThrow();
    await run.finish();
    expect(usePlanStore.getState().runs).toEqual([]);
  });
  it("(9) a cancelled armed turn's late id never replaces the next turn's", async () => {
    usePlanStore.setState({ runs: [plan("a", "oc2:w:ses_old")] });
    const a = await startTurn("a");
    a.emit(notice("nativeSessionReset", RESET));
    usePlanStore.getState().cancel("a");
    const b = await startTurn("a");
    b.emit(notice("nativeSessionReset", RESET));
    b.emit(native("ses_B"));
    a.emit(native("ses_A"));
    await b.finish();
    await a.settleStale();
    expect(stored("a")).toBe("ses_B");
  });

  it("(10) a cancelled turn's late output never reaches the next turn", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    const a = await startTurn("a");
    a.emit({ kind: "delta", text: "A1" });
    usePlanStore.getState().cancel("a");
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
    usePlanStore.setState({ runs: [plan("a")] });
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
    expect(find("a")?.draft).not.toBeNull();
  });

  it("(11a) each turn's own cost adds to the conversation's; a restart starts over", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    const turn = async (costUsd: number | null) => {
      const t = await startTurn("a");
      t.emit({ kind: "done", text: BODY, costUsd, isError: false });
      await t.finish();
      return find("a")?.costUsd;
    };
    expect(await turn(null)).toBeNull();
    expect(await turn(0.8)).toBe(0.8);
    expect(await turn(null)).toBe(0.8);
    expect(await turn(0.1)).toBeCloseTo(0.9, 10);
    usePlanStore.getState().refine("a", [{ question: "Q", answer: "A" }]);
    await vi.waitFor(() => expect(runs).toHaveLength(5));
    // The spend so far stays shown while the next turn runs.
    expect(find("a")?.costUsd).toBeCloseTo(0.9, 10);
    runs[4].emit({ kind: "done", text: BODY, costUsd: 0.05, isError: false });
    runs[4].settle();
    await vi.waitFor(() => expect(find("a")?.generating).toBe(false));
    expect(find("a")?.costUsd).toBeCloseTo(0.95, 10);
    usePlanStore.getState().restart("a");
    await vi.waitFor(() => expect(runs).toHaveLength(6));
    expect(find("a")?.costUsd).toBeNull();
    runs[5].emit({ kind: "done", text: BODY, costUsd: 0.2, isError: false });
    runs[5].settle();
    await vi.waitFor(() => expect(find("a")?.generating).toBe(false));
    expect(find("a")?.costUsd).toBe(0.2);
  });

  it("(12) a run removed and re-added under its id refuses the old turn", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    const a = await startTurn("a");
    usePlanStore.getState().remove("a");
    usePlanStore.setState({ runs: [plan("a")] });
    a.emit({ kind: "delta", text: "A-late" });
    a.emit(notice("nativeSessionReset", RESET));
    a.emit(native("ses_A"));
    await a.settleStale();
    expect(find("a")?.text).toBe("");
    expect(find("a")?.draft).toBeNull();
    expect(stored("a")).toBeNull();
  });
  it("(13) a stopped turn still records its late id when no newer turn exists", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    const a = await startTurn("a");
    usePlanStore.getState().cancel("a");
    a.emit(native("ses_late"));
    a.emit({ kind: "delta", text: "late" });
    await a.settleStale();
    expect(stored("a")).toBe("ses_late");
    expect(find("a")?.text).toBe("");
    expect(find("a")?.generating).toBe(false);
  });

  it("(14) a stopped turn's reset still replaces the stored id, without its note", async () => {
    usePlanStore.setState({ runs: [plan("a", "oc2:w:ses_old")] });
    const a = await startTurn("a");
    usePlanStore.getState().cancel("a");
    a.emit(notice("nativeSessionReset", RESET));
    a.emit(native("ses_new"));
    await a.settleStale();
    expect(stored("a")).toBe("ses_new");
    expect(notes("a")).toEqual([]);
  });
  it("(15) a turn a later cancelled turn replaced never overwrites its id", async () => {
    usePlanStore.setState({ runs: [plan("a", "oc2:w:ses_old")] });
    const a = await startTurn("a");
    a.emit(notice("nativeSessionReset", RESET));
    usePlanStore.getState().cancel("a");
    const b = await startTurn("a");
    b.emit(notice("nativeSessionReset", RESET));
    b.emit(native("ses_B"));
    usePlanStore.getState().cancel("a");
    a.emit(native("ses_A"));
    await b.settleStale();
    await a.settleStale();
    expect(stored("a")).toBe("ses_B");
  });

  it("(16) of two cancelled turns only the last records its late id", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    const a = await startTurn("a");
    usePlanStore.getState().cancel("a");
    const b = await startTurn("a");
    usePlanStore.getState().cancel("a");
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
      const id = usePlanStore.getState().start(ARGS);
      const s1 = find(id)?.sessionId;
      usePlanStore.getState().cancel(id);
      usePlanStore.getState().restart(id);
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
      expect(find(id)?.draft).not.toBeNull();
    },
  );

  const PARTIAL = {
    text: "Partial.",
    segments: [{ type: "text", text: "Partial." }],
    costUsd: 0.2,
  } satisfies Partial<PlanRun>;
  it.each([
    {
      route: "start",
      begin: () => usePlanStore.getState().start(ARGS),
      kept: { text: "" },
    },
    {
      route: "restart",
      begin: () => {
        usePlanStore.setState({
          runs: [{ ...plan("a"), stopped: true, ...PARTIAL }],
        });
        usePlanStore.getState().restart("a");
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
      usePlanStore.getState().cancel(id);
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
    const id = usePlanStore.getState().start(ARGS);
    usePlanStore.getState().cancel(id);
    usePlanStore.getState().sendFollowUp(id, "Tighten step 2");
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
    const id = usePlanStore.getState().start(ARGS);
    usePlanStore.getState().remove(id);
    usePlanStore.setState({ runs: [plan(id)] });
    held.resolve(null);
    await flush();
    expect(runs).toEqual([]);
    expect(find(id)?.generating).toBe(false);
  });

  it.each([
    {
      how: "Stop",
      leave: (id: string): string[] => {
        usePlanStore.getState().cancel(id);
        return [];
      },
      row: expect.objectContaining({
        stopped: true,
        generating: false,
        error: null,
      }),
    },
    {
      how: "Dismiss",
      leave: (id: string): string[] => {
        usePlanStore.getState().remove(id);
        return [];
      },
      row: undefined,
    },
    {
      how: "Stop then Restart",
      leave: (id: string): string[] => {
        usePlanStore.getState().cancel(id);
        usePlanStore.getState().restart(id);
        return [find(id)?.sessionId ?? ""];
      },
      row: expect.objectContaining({ generating: true, stopped: false }),
    },
    {
      how: "Stop then follow-up",
      leave: (id: string): string[] => {
        usePlanStore.getState().cancel(id);
        usePlanStore.getState().sendFollowUp(id, "Tighten step 3");
        return [`sid-${id}`];
      },
      row: expect.objectContaining({ generating: true, stopped: false }),
    },
  ])(
    "(21) a turn stopped during its tracked-files read starts nothing ($how)",
    async ({ leave, row }) => {
      usePlanStore.setState({ runs: [plan("a")] });
      const held = deferred<Awaited<ReturnType<typeof gitListTracked>>>();
      vi.mocked(gitListTracked).mockImplementationOnce(() => held.promise);
      usePlanStore.getState().sendFollowUp("a", "Tighten step 2");
      expect(find("a")?.generating).toBe(true);
      // The session ids of the turns that may start: only a newer turn's.
      const spawned = leave("a");
      held.resolve([]);
      await flush();
      expect(runs.map((r) => r.args.sessionId)).toEqual(spawned);
      expect(find("a")).toEqual(row);
    },
  );
});

describe("plan store: links to local files", () => {
  const LINK = "[`src/a.ts`](file:///C:/Users/me/repo/src/a.ts#L5)";
  const MD = `Title: Fix ${LINK}\n\n## Goal\n\nChange ${LINK}.`;

  it.each([
    ["plain", MD],
    ["wrapped in a fence", `\`\`\`markdown\n${MD}\n\`\`\``],
  ])("never reach the draft (%s answer)", async (_how, text) => {
    usePlanStore.setState({ runs: [plan("a")] });
    const run = await startTurn("a");
    run.emit({ kind: "done", text, costUsd: null, isError: false });
    await run.finish();
    expect(find("a")?.draft).toMatchObject({
      title: "Fix `.../src/a.ts`:5",
      body: "## Goal\n\nChange `.../src/a.ts`:5.",
    });
  });

  it("never reach the stored text, streamed or left by a killed run", async () => {
    usePlanStore.setState({ runs: [plan("a"), plan("b")] });
    const a = await startTurn("a");
    a.emit({ kind: "delta", text: `Change ${LINK}.` });
    expect(find("a")?.text).toBe("Change `.../src/a.ts`:5.");
    await a.finish();
    const b = await startTurn("b");
    b.emit({
      kind: "error",
      message: "timed out",
      partialText: `Change ${LINK}.`,
      timedOut: true,
    });
    await b.finish();
    expect(find("b")?.text).toBe("Change `.../src/a.ts`:5.");
  });
});

describe("plan store: every Stop and Dismiss cancels its own turn's run id", () => {
  const cancelCalls = () => vi.mocked(cancelAgentSession).mock.calls;

  it("(22) [T4] a follow-up after a Stop during setup runs under a new run id", async () => {
    const held = deferred<string | null>();
    vi.mocked(readRepoInstructions).mockImplementationOnce(() => held.promise);
    const id = usePlanStore.getState().start(ARGS);
    usePlanStore.getState().cancel(id);
    expect(cancelCalls()).toHaveLength(1);
    const stoppedId = cancelCalls()[0][0];
    expect(stoppedId).not.toBe(find(id)?.sessionId);
    usePlanStore.getState().sendFollowUp(id, "Tighten step 2");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(runs[0].args.runId).not.toBe(stoppedId);
    held.resolve(null);
    await flush();
    runs[0].settle();
  });

  it("(23) [T5] Dismiss cancels the generating turn by its run id", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    const turn = await startTurn("a");
    usePlanStore.getState().remove("a");
    expect(cancelCalls()).toEqual([[runs[0].args.runId]]);
    expect(runs[0].args.runId).not.toBe("sid-a");
    await turn.settleStale();
  });

  it("(24) [T7] Restart then Stop targets the new run", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    const first = await startTurn("a");
    usePlanStore.getState().cancel("a");
    await first.settleStale();
    usePlanStore.getState().restart("a");
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    usePlanStore.getState().cancel("a");
    expect(cancelCalls()).toEqual([[runs[0].args.runId], [runs[1].args.runId]]);
    expect(runs[1].args.runId).not.toBe(runs[0].args.runId);
    expect(runs[1].args.sessionId).not.toBe("sid-a");
    expect(runs[1].args.sessionId).toBe(find("a")?.sessionId);
    runs[1].settle();
    await flush();
  });
});

describe("plan store: Antigravity's session folder", () => {
  const cleanups = () => vi.mocked(cleanupHostAgentHome).mock.calls;
  const agy = (id: string): PlanRun => ({ ...plan(id), agent: "antigravity" });

  beforeEach(() => vi.mocked(cleanupHostAgentHome).mockClear());

  it("remove cleans the run's folder under its session id", () => {
    usePlanStore.setState({ runs: [agy("a")] });
    usePlanStore.getState().remove("a");
    expect(cleanups()).toEqual([["sid-a"]]);
  });

  it("restart cleans under the id the run had before", async () => {
    usePlanStore.setState({ runs: [agy("a")] });
    usePlanStore.getState().restart("a");
    expect(cleanups()).toEqual([["sid-a"]]);
    expect(find("a")?.sessionId).not.toBe("sid-a");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    runs[0].settle();
    await flush();
  });

  it("a removal mid-turn sends the cleanup once, after the cancel, while the turn still runs", async () => {
    usePlanStore.setState({ runs: [agy("a")] });
    const turn = await startTurn("a");
    usePlanStore.getState().remove("a");
    expect(cleanups()).toEqual([["sid-a"]]);
    const [cancelled] = vi.mocked(cancelAgentSession).mock.invocationCallOrder;
    const [cleaned] = vi.mocked(cleanupHostAgentHome).mock.invocationCallOrder;
    expect(cancelled).toBeLessThan(cleaned);
    await turn.settleStale();
    expect(cleanups()).toEqual([["sid-a"]]);
    expect(find("a")).toBeUndefined();
  });

  it("a Claude run calls nothing", async () => {
    usePlanStore.setState({
      runs: [
        { ...plan("a"), agent: "claude" },
        { ...plan("b"), agent: "claude" },
      ],
    });
    usePlanStore.getState().restart("a");
    usePlanStore.getState().remove("b");
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    runs[0].settle();
    await flush();
    expect(cleanups()).toEqual([]);
  });
});

describe("plan store: the run's own folders", () => {
  it("are shortened after another repository was opened", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
    useUiStore.setState({ repoPath: "C:/repo" });
    const turn = await startTurn("a");
    useUiStore.setState({ repoPath: "C:/other" });
    turn.emit({ kind: "delta", text: "# T C:/repo/t\n\nSee C:/repo/src/a.ts" });
    expect(find("a")?.text).toBe("# T t\n\nSee src/a.ts");
    turn.emit({ kind: "delta", text: " in `C:/repo`, not C:/other/b.ts." });
    await turn.finish();
    expect(find("a")?.draft?.body).toContain(
      "See src/a.ts in `repo`, not C:/other/b.ts.",
    );
    expect(JSON.stringify(find("a")?.draft)).not.toContain("C:/repo");
  });

  it("are shortened when the home folder becomes known mid-run", async () => {
    usePlanStore.setState({ runs: [plan("a")] });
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
    expect(find("a")?.draft?.body).toContain("~/a.ts in repo.");
    expect(JSON.stringify(find("a")?.draft)).not.toContain("late");
  });

  const READ = "I read C:/Users/jo/.config/a.json and C:/repo/src/a.ts.";
  const HEAD = "Title: Fix it\n\n## Goal";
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
  ])("are shortened in the draft of %s", async (_how, text) => {
    await learnHome("C:/Users/jo");
    usePlanStore.setState({ runs: [plan("a")] });
    const turn = await startTurn("a");
    turn.emit({ kind: "done", text, costUsd: null, isError: false });
    await turn.finish();
    const draft = find("a")?.draft;
    expect(draft?.title).toBe("Fix it");
    expect(draft?.body).toContain("I read ~/.config/a.json and src/a.ts.");
    expect(JSON.stringify(draft)).not.toContain("C:/");
  });

  it("are known before the turn starts, so no text ever holds one", async () => {
    const home = await holdHome();
    usePlanStore.setState({ runs: [plan("a")] });
    const texts: string[] = [];
    onTestFinished(
      usePlanStore.subscribe(() => texts.push(find("a")?.text ?? "")),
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
    expect(find("a")?.draft?.body).toContain(
      "I read ~/.config/a.json and src/a.ts.",
    );
  });

  it("hold no turn back when neither lookup answers", async () => {
    const home = await holdHome();
    vi.mocked(repoIdentityStrict).mockRejectedValueOnce(new Error("no git"));
    usePlanStore.setState({ runs: [plan("a")] });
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
      usePlanStore.setState({ runs: [plan("a")] });
      usePlanStore.getState().sendFollowUp("a", "More");
      await settled();
      usePlanStore.getState()[act]("a");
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

  it("are named by a label that is only the end of a path in one", async () => {
    gitFolders.set("D:/wt/feat", "C:/Work/main/.git");
    onTestFinished(() => gitFolders.clear());
    await learnHome("C:/Users/jo");
    usePlanStore.setState({
      runs: [{ ...plan("a"), repoPath: "D:/wt/feat" }],
    });
    const turn = await startTurn("a");
    const cited = [
      "[`main/src/a.ts`](C:/Work/main/src/a.ts#L5)",
      "[`src/b.ts`](C:/Work/main/src/b.ts)",
      "[`docs/notes.md`](C:/Users/jo/docs/notes.md)",
      "[`src/c.ts`](D:/wt/feat/src/c.ts)",
      "[`src/a.ts`](D:/wt/other/src/a.ts)",
      "[`d.ts`](D:/wt/feat/src/d.ts)",
    ];
    turn.emit({
      kind: "done",
      text: `Title: T\n\nSee ${cited.join(", ")}.`,
      costUsd: null,
      isError: false,
    });
    await turn.finish();
    expect(find("a")?.draft?.body).toContain(
      "See `.../main/src/a.ts`:5, `.../main/src/b.ts`, `~/docs/notes.md`, `src/c.ts`, `.../src/a.ts`, `src/d.ts`.",
    );
    expect(find("a")?.draft?.unverified).toEqual(["src/c.ts", "src/d.ts"]);
  });

  it("are no unmatched path when they are another checkout's", async () => {
    vi.mocked(gitListTracked).mockResolvedValue([
      { path: "src/app.ts", undecodable: false },
    ]);
    usePlanStore.setState({
      runs: [{ ...plan("a"), repoPath: "D:/wt/feat" }],
    });
    const turn = await startTurn("a");
    // Known only once the turn is under way.
    gitFolders.set("D:/wt/feat", "C:/Work/Next.js/.git");
    onTestFinished(() => gitFolders.clear());
    const cited = [
      "C:/Work/Next.js/src/app.ts",
      "c:/work/next.js/src/old.ts:3",
      "C:/Work/Next.js",
      "D:/wt/feat/src/app.ts",
      "D:/wt/feat/src/gone.ts",
      "D:/wt/feat/Next.js/gone.ts",
      "next.json",
    ];
    turn.emit({
      kind: "done",
      text: `Title: T\n\nSee ${cited.map((p) => `\`${p}\``).join(", ")}.`,
      costUsd: null,
      isError: false,
    });
    await turn.finish();
    expect(find("a")?.draft?.body).toContain("See `.../Next.js/src/app.ts`, ");
    expect(find("a")?.draft?.unverified).toEqual([
      "src/gone.ts",
      "Next.js/gone.ts",
      "next.json",
    ]);
  });
});

describe("validatePlanPaths", () => {
  it("checks a folder of the repository, and no path outside it", () => {
    const tracked = new Set(["docs/guide.ts", "src/a.ts"]);
    const body =
      "`docs/guide.ts` `docs/missing.ts` `.../src/a.ts` `.../docs/missing.ts` `.../docs` `~/missing.ts:3` `~`";
    expect(validatePlanPaths(body, tracked)).toEqual(["docs/missing.ts"]);
  });
});
