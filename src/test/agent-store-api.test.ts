import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/features/agent/api";
import type {
  NewSchedule,
  NewSession,
  PageMessage,
  SummaryEvent,
} from "@/features/agent/contract";
import { installTransport } from "@/lib/transport";
import { snapshot, titled } from "./fixtures/agent/sessions";
import { manySummaries, summary } from "./fixtures/agent/summaries";

const { FakeChannel } = vi.hoisted(() => ({
  FakeChannel: class {
    onmessage: (message: unknown) => void = () => undefined;
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ Channel: FakeChannel }));

interface Call {
  cmd: string;
  args: Record<string, unknown>;
  settle: (value?: unknown) => void;
  fail: (error: unknown) => void;
}
const calls: Call[] = [];

beforeEach(() => {
  calls.length = 0;
  installTransport({
    invoke: <T>(cmd: string, args: Record<string, unknown> = {}) =>
      new Promise<T>((resolve, reject) => {
        calls.push({
          cmd,
          args,
          settle: (value) => resolve(value as T),
          fail: reject,
        });
      }),
  });
});

const deliver = (call: Call, message: PageMessage | SummaryEvent) =>
  (call.args.channel as InstanceType<typeof FakeChannel>).onmessage(message);

const PROMPT = { text: "Do it", attachments: [], comments: [], context: [] };
const NEW_SESSION: NewSession = {
  repoPath: "C:/repos/shop",
  prompt: PROMPT,
  access: "edit",
  permission: "editFreely",
  agent: "claude",
  model: "",
  effort: "",
  isolation: "host",
  workspace: { mode: "worktree", from: "main" },
  mcpServers: null,
  links: [],
};

const NEW_SCHEDULE: NewSchedule = {
  input: NEW_SESSION,
  when: { type: "weekly", days: [1, 5], minute: 540 },
};

/** Every command with the arguments the backend takes, called once each. */
const COMMANDS: [string, Record<string, unknown>, () => unknown][] = [
  [
    "agent_sessions_watch",
    { channel: expect.any(FakeChannel) },
    () => api.watchSessions(() => undefined),
  ],
  ["agent_sessions_search", { text: "cart" }, () => api.searchSessions("cart")],
  ["agent_session_recount", { id: "s1" }, () => api.recountSession("s1")],
  [
    "agent_session_create",
    { input: NEW_SESSION },
    () => api.createSession(NEW_SESSION),
  ],
  [
    "agent_session_send",
    { id: "s1", prompt: PROMPT, delivery: "steer", draftId: "d1" },
    () => api.sendToSession("s1", PROMPT, "steer", "d1"),
  ],
  [
    "agent_session_queue",
    { id: "s1", op: { op: "edit", id: "q1", prompt: PROMPT, draftId: "d1" } },
    () =>
      api.changeQueue("s1", {
        op: "edit",
        id: "q1",
        prompt: PROMPT,
        draftId: "d1",
      }),
  ],
  ["agent_session_stop", { id: "s1" }, () => api.stopSession("s1")],
  [
    "agent_session_stop_item",
    { id: "s1", itemId: "t1/c1" },
    () => api.stopSessionItem("s1", "t1/c1"),
  ],
  ["agent_session_continue", { id: "s1" }, () => api.continueSession("s1")],
  [
    "agent_session_reply",
    { id: "s1", requestId: "r1", reply: { type: "skip" } },
    () => api.replyToRequest("s1", "r1", { type: "skip" }),
  ],
  [
    "agent_session_configure",
    { id: "s1", patch: { pinned: true, settledAt: null } },
    () => api.configureSession("s1", { pinned: true, settledAt: null }),
  ],
  [
    "agent_session_configure",
    { id: "s1", patch: { savedReport: "a/b.md" } },
    () => api.configureSession("s1", { savedReport: "a/b.md" }),
  ],
  [
    "research_save_report",
    { repoPath: "C:/r", dir: "a", slug: "b", content: "# B" },
    () => api.saveReport("C:/r", "a", "b", "# B"),
  ],
  [
    "agent_session_start_editing",
    { id: "s1", workspace: { mode: "checkout" }, agent: "codex" },
    () => api.startEditingSession("s1", { mode: "checkout" }, "codex"),
  ],
  [
    "agent_session_rewind",
    { id: "s1", turnId: null, restoreFiles: true },
    () => api.rewindSession("s1", null, true),
  ],
  [
    "agent_session_fork",
    { input: { id: "s1", as: "side", workspace: { mode: "share" } } },
    () =>
      api.forkSession({ id: "s1", as: "side", workspace: { mode: "share" } }),
  ],
  [
    "agent_session_keep",
    {
      id: "s1",
      how: {
        branch: "fix/upload",
        join: {
          title: "T",
          description: "D",
          of: { tip: "t", from: "f", staged: null },
        },
      },
      told: { names: ["draft.local"], key: "k" },
    },
    () =>
      api.keepSessionAs(
        "s1",
        {
          branch: "fix/upload",
          join: {
            title: "T",
            description: "D",
            of: { tip: "t", from: "f", staged: null },
          },
        },
        { names: ["draft.local"], key: "k" },
      ),
  ],
  [
    "agent_session_branch",
    { id: "s1", how: { branch: "fix/upload" } },
    () => api.setSessionBranch("s1", { branch: "fix/upload" }),
  ],
  ["agent_session_commits", { id: "s1" }, () => api.sessionCommits("s1")],
  [
    "agent_session_find_branch",
    { id: "s1" },
    () => api.findSessionBranch("s1"),
  ],
  [
    "agent_session_discard",
    {
      id: "s1",
      seen: { turns: 1, lastTurnId: "t1" },
      told: { nothing: true, ignored: { names: ["draft.local"], key: "k" } },
    },
    () =>
      api.discardSession(
        "s1",
        { turns: 1, lastTurnId: "t1" },
        { nothing: true, ignored: { names: ["draft.local"], key: "k" } },
      ),
  ],
  ["agent_session_resume", { id: "s1" }, () => api.resumeSession("s1")],
  ["agent_session_remove", { id: "s1" }, () => api.removeSession("s1")],
  ["agent_session_has_work", { id: "s1" }, () => api.sessionHasWork("s1")],
  ["agent_session_set_aside", { id: "s1" }, () => api.sessionSetAside("s1")],
  ["agent_session_ignored", { id: "s1" }, () => api.sessionIgnored("s1")],
  [
    "agent_session_nested_refusal",
    { id: "s1" },
    () => api.sessionNestedRefusal("s1"),
  ],
  [
    "agent_sessions_relocate",
    { from: "C:/a", to: "C:/b" },
    () => api.relocateSessions("C:/a", "C:/b"),
  ],
  [
    "agent_schedule_create",
    { input: NEW_SCHEDULE },
    () => api.createSchedule(NEW_SCHEDULE),
  ],
  [
    "agent_schedule_change",
    { id: "c1", op: { op: "runNow" } },
    () => api.changeSchedule("c1", { op: "runNow" }),
  ],
  ["agent_sessions_shutdown", {}, () => api.shutdownSessions()],
  ["agent_sessions_reopen", {}, () => api.reopenSessions()],
  [
    "agent_attachment_add",
    { draftId: "d1", name: "a.png", path: "C:/a.png" },
    () => api.addAttachment("d1", "a.png", { path: "C:/a.png" }),
  ],
  [
    "agent_sessions_capabilities",
    { agent: "codex", isolation: "host", access: "plan" },
    () => api.agentCapabilities("codex", "host", "plan"),
  ],
];

describe("the command set", () => {
  it("is exactly the live-session commands, each with the arguments Rust takes", async () => {
    for (const [cmd, args, call] of COMMANDS) {
      void call();
      const sent = calls.at(-1);
      expect(sent?.cmd).toBe(cmd);
      expect(sent?.args).toEqual(args);
    }
    const channel = api.openSessionChannel("s1", () => undefined);
    calls.at(-1)?.settle(snapshot("s1"));
    void channel.close();
    await vi.waitFor(() =>
      expect(calls.at(-1)?.cmd).toBe("agent_session_close"),
    );
    expect(calls.map(({ cmd }) => cmd)).toEqual([
      ...COMMANDS.map(([cmd]) => cmd),
      "agent_session_open",
      "agent_session_close",
    ]);
    // One export per command, open and close sharing theirs; configure is called twice.
    const functions = Object.values(api).filter(
      (one) => typeof one === "function",
    );
    expect(functions).toHaveLength(COMMANDS.length);
    expect(new Set(calls.map(({ cmd }) => cmd)).size).toBe(35);
  });

  it("sends pasted bytes as numbers", () => {
    void api.addAttachment("d1", "paste.png", {
      bytes: new Uint8Array([137, 80]),
    });
    expect(calls[0].args).toEqual({
      draftId: "d1",
      name: "paste.png",
      bytes: [137, 80],
    });
  });
});

describe("openSessionChannel", () => {
  it("closes with the channel it opened, only once the open has settled", async () => {
    const channel = api.openSessionChannel("s1", () => undefined);
    const closed = channel.close();
    void channel.close();
    await Promise.resolve();
    expect(calls.map(({ cmd }) => cmd)).toEqual(["agent_session_open"]);
    calls[0].settle(snapshot("s1"));
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].cmd).toBe("agent_session_close");
    expect(calls[1].args).toEqual({
      id: "s1",
      channel: calls[0].args.channel,
    });
    expect(calls[1].args.channel).toBe(calls[0].args.channel);
    calls[1].settle();
    await closed;
    expect(calls).toHaveLength(2);
  });

  it("has nothing to close after a failed open, and never rejects", async () => {
    const channel = api.openSessionChannel("s1", () => undefined);
    const closed = channel.close();
    calls[0].fail({ kind: "agentSession", message: "gone", code: "kept" });
    await expect(channel.opened).rejects.toMatchObject({ message: "gone" });
    await closed;
    expect(calls).toHaveLength(1);
  });

  it("logs a close that fails", async () => {
    const log = vi.spyOn(console, "error").mockReturnValue(undefined);
    const channel = api.openSessionChannel("s1", () => undefined);
    calls[0].settle(snapshot("s1"));
    const closed = channel.close();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1].fail(new Error("no"));
    await closed;
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("holds what arrives before start, and drops what the snapshot has", async () => {
    const events: unknown[] = [];
    const channel = api.openSessionChannel("s1", (event) => events.push(event));
    deliver(calls[0], titled("old", 9));
    deliver(calls[0], titled("new", 11));
    const opened = snapshot("s1", { seq: 10 });
    calls[0].settle(opened);
    await channel.opened;
    expect(events).toEqual([]);
    channel.start(opened);
    expect(events).toEqual([titled("new", 11)]);
  });
});

describe("watchSessions", () => {
  it("delivers a list too large for one message whole", () => {
    const events: SummaryEvent[] = [];
    void api.watchSessions((event) => events.push(event));
    const all: SummaryEvent = { kind: "all", summaries: manySummaries() };
    const json = JSON.stringify(all);
    const size = 8000;
    expect(json.length).toBeGreaterThan(8192);
    const count = Math.ceil(json.length / size);
    for (let index = 0; index < count; index++) {
      expect(events).toEqual([]);
      deliver(calls[0], {
        kind: "part",
        id: "p1",
        index,
        count,
        json: json.slice(index * size, (index + 1) * size),
      });
    }
    // Through JSON, where an absent field and an undefined one are the same.
    expect(events).toEqual([JSON.parse(json)]);
    const next: SummaryEvent = { kind: "upserted", summary: summary("s1") };
    deliver(calls[0], next);
    expect(events[1]).toBe(next);
  });
});
