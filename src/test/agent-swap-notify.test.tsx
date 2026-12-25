// What the app tells about agent sessions nobody is looking at.
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LastTurn,
  Outcome,
  SessionSummary,
} from "@/features/agent/contract";
import {
  reopenAgentSessions,
  showSide,
  useAgentStore,
} from "@/features/agent/store";
import { useAgentWatch } from "@/features/agent/store/app-watch";
import type { AppSettings } from "@/lib/settings/api";
import { AI_NOTIFICATION_KINDS } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { emit, fake, settle } from "./fixtures/agent/store-harness";
import {
  asking,
  importedPlan,
  MINUTE,
  NO_WORKSPACE,
  NOW,
  OTHER_REPO,
  REPO,
  summary,
  working,
} from "./fixtures/agent/summaries";

const { told, settings } = vi.hoisted(() => ({
  told: vi.fn(),
  settings: { data: undefined as Partial<AppSettings> | undefined },
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: () => undefined }) },
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: told }));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSettings: () => settings,
}));

let hasFocus = true;
let app: { rerender: () => void; unmount: () => void } | undefined;

const all = (...summaries: SessionSummary[]) =>
  act(async () => {
    emit({ kind: "all", summaries });
    await settle();
  });
const now = (one: SessionSummary) =>
  act(async () => {
    emit({ kind: "upserted", summary: one });
    await settle();
  });
const ended = (
  id: string,
  outcome: Outcome = "done",
  change: Partial<SessionSummary> = {},
) =>
  summary(id, {
    last: { outcome, endedAt: NOW + MINUTE, access: "edit" },
    ...change,
  });
/** Kind and session of everything told, in order. */
const news = () =>
  told.mock.calls.map(([{ row }]) => [row.kind, row.target.sessionId]);

beforeEach(async () => {
  app?.unmount();
  told.mockClear();
  hasFocus = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "history",
    view: "repo",
  });
  fake.answers = { watch: undefined, reopenSessions: undefined };
  settings.data = { hideAi: false };
  app = renderHook(() => useAgentWatch());
  await act(settle);
  await all(working("a"), working("b", { repoPath: OTHER_REPO }));
  act(() => useAgentStore.getState().setActive("a"));
});

describe("a turn that ends", () => {
  it("is told once, with the way to its session", async () => {
    await now(ended("b", "done", { repoPath: OTHER_REPO, title: "Fix it" }));
    const told1 = {
      source: "agents",
      row: {
        kind: "agent-done",
        tone: "success",
        title: "Agent finished",
        subtitle: "Fix it",
        repoPath: OTHER_REPO,
        repoName: "docs",
        target: { type: "agent", sessionId: "b" },
        dedupeKey: `agent:b:${NOW + MINUTE}`,
      },
      os: { title: "Agent finished", body: "Fix it", focus: "always" },
    };
    expect(told.mock.calls).toEqual([[told1]]);
    // Later reports of the same turn: news, a new title.
    await now(ended("b", "done", { repoPath: OTHER_REPO, unread: true }));
    await now(ended("b", "done", { repoPath: OTHER_REPO, title: "Renamed" }));
    expect(told).toHaveBeenCalledTimes(1);
  });

  it.each<[Outcome, string | null, string]>([
    ["failed", "Agent failed", "danger"],
    ["declined", "Agent finished", "neutral"],
    ["unknown", "Agent finished", "neutral"],
    ["stopped", null, ""],
    ["interrupted", null, ""],
  ])("%s", async (outcome, title, tone) => {
    await now(ended("a", outcome));
    const rows = told.mock.calls.map(([{ row }]) => [row.title, row.tone]);
    expect(rows).toEqual(title === null ? [] : [[title, tone]]);
  });
});

describe("an agent that another one asked", () => {
  const child = (one: SessionSummary): SessionSummary => ({
    ...one,
    title: "Review the cart",
    workspace: NO_WORKSPACE,
    links: [{ type: "sideOf", sessionId: "a", byAgent: true }],
  });
  const rows = () =>
    told.mock.calls.map(([{ row }]) => [
      row.title,
      row.subtitle,
      row.target.sessionId,
    ]);

  it("tells once that it needs the user, and nothing at its end", async () => {
    await now(child(working("c")));
    await now(child(asking("c")));
    await now({ ...child(asking("c")), title: "Review the cart, again" });
    const asks = ["Another agent needs you", "Review the cart", "c"];
    expect(rows()).toEqual([asks]);
    await now(child(working("c")));
    await now(child(ended("c")));
    expect(rows()).toEqual([asks]);
  });

  it("tells of an answer to the user, once the session rests", async () => {
    await now(summary("a"));
    await now(child(working("c")));
    told.mockClear();
    await now(child(ended("c")));
    expect(rows()).toEqual([
      ["Another agent answered", "Review the cart", "c"],
    ]);
    await now(child(working("c")));
    told.mockClear();
    const later = child(ended("c", "failed"));
    await now({
      ...later,
      last: { ...later.last, endedAt: NOW + 9e5 } as LastTurn,
    });
    expect(rows()).toEqual([["Another agent failed", "Review the cart", "c"]]);
  });

  it("is as quiet as its session's snooze", async () => {
    await now(child(working("c")));
    await now(working("a", { snoozedUntil: Date.now() + 9e6 }));
    await now(child(asking("c")));
    expect(rows()).toEqual([]);
    await now(child(working("c")));
    await now(working("a", { snoozedUntil: 0 }));
    await now(child(asking("c")));
    expect(rows()).toHaveLength(1);
  });
});

describe("a queue", () => {
  const endOf = (nth: number, outcome: Outcome = "done"): LastTurn => ({
    outcome,
    endedAt: NOW + nth * MINUTE,
    access: "edit",
  });
  /** The first message has ended, and the session is here since. */
  const next = (change: Partial<SessionSummary>) =>
    now(working("a", { last: endOf(1), ...change }));

  it("is told once, at its end", async () => {
    await now(working("a", { queued: 2 }));
    // The engine reports the end of one and the start of the next together.
    await next({ phase: "starting", queued: 1 });
    await next({ phase: "running", queued: 1 });
    await next({ phase: "waiting", queued: 0, last: endOf(2) });
    expect(news()).toEqual([]);
    await now(summary("a", { last: endOf(3) }));
    expect(news()).toEqual([["agent-done", "a"]]);
    expect(told.mock.calls[0][0].row.dedupeKey).toBe(
      `agent:a:${NOW + 3 * MINUTE}`,
    );
  });

  it("is told when it is paused, or emptied, after a turn that was held back", async () => {
    await next({ phase: "committing", queued: 1 });
    expect(news()).toEqual([]);
    const paused = {
      phase: "idle",
      queued: 1,
      paused: "notCommitted",
    } as const;
    await next(paused);
    await next({ ...paused, title: "Renamed" });
    expect(news()).toEqual([["agent-done", "a"]]);
    await next({ phase: "committing", queued: 1, last: endOf(2) });
    expect(news()).toHaveLength(1);
    await next({ phase: "idle", queued: 0, last: endOf(2) });
    expect(news()).toHaveLength(2);
  });

  it.each<[string, Partial<SessionSummary>]>([
    ["with no word of it", {}],
    [
      "as interrupted",
      { last: { outcome: "interrupted", access: "edit" }, paused: "restart" },
    ],
  ])("cut off in a later turn tells nothing, %s", async (_, change) => {
    // The first finish waits for its commit, then the next message works.
    await next({ phase: "committing", queued: 2 });
    await next({ phase: "running", queued: 1 });
    await next({ phase: "idle", queued: 1, paused: "restart", ...change });
    expect(news()).toEqual([]);
    await now(summary("a", { last: endOf(2) }));
    expect(news()).toEqual([["agent-done", "a"]]);
  });

  it("waits for the commit, after which a message the agent holds can start", async () => {
    await next({ phase: "committing" });
    expect(news()).toEqual([]);
    await next({ phase: "starting" });
    await next({ phase: "committing", last: endOf(2) });
    expect(news()).toEqual([]);
    await now(summary("a", { last: endOf(2) }));
    expect(news()).toEqual([["agent-done", "a"]]);
  });

  it("the user stops during the commit tells nothing, and a later message does", async () => {
    await next({ phase: "committing", queued: 1 });
    const stopped = { queued: 1, paused: "stopped" } as const;
    await next({ phase: "committing", ...stopped });
    await next({ phase: "idle", ...stopped });
    expect(news()).toEqual([]);
    // It goes ahead of the queue, which stays paused.
    await next({ phase: "running", ...stopped });
    await next({ phase: "idle", ...stopped, last: endOf(2) });
    expect(news()).toEqual([["agent-done", "a"]]);
  });

  it("hides no failed turn", async () => {
    await next({ queued: 1, last: endOf(1, "failed") });
    expect(told.mock.calls.map(([{ row }]) => row.title)).toEqual([
      "Agent failed",
    ]);
  });

  it("the user stopped tells nothing", async () => {
    await next({ phase: "starting", queued: 0 });
    await now(summary("a", { last: endOf(2, "stopped") }));
    expect(news()).toEqual([]);
  });

  it("another window took over tells nothing", async () => {
    await next({ phase: "committing", queued: 1 });
    await now(ended("a", "done", { heldElsewhere: true }));
    await now(ended("a"));
    await now(ended("a", "done", { title: "x" }));
    expect(news()).toEqual([]);
  });

  it("a new watch reports as over holds no news", async () => {
    await next({ phase: "committing", queued: 1 });
    void reopenAgentSessions();
    await act(settle);
    await all(ended("a"));
    await now(ended("a", "done", { title: "x" }));
    expect(news()).toEqual([]);
  });
});

describe("a session that asks", () => {
  it("is told when the first request opens, and again only after it had none", async () => {
    await now(asking("a", { since: 1 }));
    await now(asking("a", { since: 1, questions: 1 }));
    await now(asking("a", { since: 2, approvals: 0, questions: 1 }));
    expect(news()).toEqual([["agent-needs-you", "a"]]);
    expect(told.mock.calls[0][0]).toMatchObject({
      row: {
        title: "Agent needs you",
        tone: "warning",
        dedupeKey: "agent-needs:a:1",
      },
      os: { title: "Agent needs you", body: "Session a", focus: "always" },
    });
    await now(working("a"));
    await now(asking("a", { since: 3, approvals: 0, questions: 1 }));
    expect(news()).toHaveLength(2);
  });
});

describe("a side chat", () => {
  const SIDE: Partial<SessionSummary> = {
    title: "Why two loops?",
    access: "plan",
    workspace: NO_WORKSPACE,
    links: [{ type: "sideOf", sessionId: "a" }],
  };
  const titles = () =>
    told.mock.calls.map(([{ row, os }]) => [row.title, row.subtitle, os.title]);

  it("is told in its own words, with its question", async () => {
    await now(working("chat", SIDE));
    await now(asking("chat", SIDE));
    await now(ended("chat", "failed", SIDE));
    await now(
      summary("chat", {
        ...SIDE,
        last: { outcome: "done", endedAt: NOW + 2 * MINUTE, access: "plan" },
      }),
    );
    const line = (title: string) => [title, "Why two loops?", title];
    expect(titles()).toEqual([
      line("Side chat needs you"),
      line("Side chat failed"),
      line("Side chat answered"),
    ]);
    expect(news().at(-1)).toEqual(["agent-done", "chat"]);
  });

  it("tells nothing while its pane shows, and does beside another tab", async () => {
    useUiStore.setState({ repoTab: "agent" });
    await now(working("chat", SIDE));
    let hide: (() => void) | undefined;
    act(() => {
      hide = showSide("chat");
    });
    await now(ended("chat", "done", SIDE));
    expect(news()).toEqual([]);
    await now(working("chat", SIDE));
    act(() => hide?.());
    await now(
      summary("chat", {
        ...SIDE,
        last: { outcome: "done", endedAt: NOW + 2 * MINUTE, access: "plan" },
      }),
    );
    expect(news()).toEqual([["agent-done", "chat"]]);
  });
});

describe("nothing is told of", () => {
  const both = async (id: string, change: Partial<SessionSummary> = {}) => {
    await now(asking(id, change));
    await now(ended(id, "done", change));
  };

  it("the session on screen", async () => {
    useUiStore.setState({ repoTab: "agent" });
    await both("a");
    expect(news()).toEqual([]);
    await now(asking("b", { repoPath: OTHER_REPO }));
    expect(news()).toEqual([["agent-needs-you", "b"]]);
  });

  it.each<[string, () => void]>([
    [
      "another window has the focus",
      () => {
        hasFocus = false;
      },
    ],
    ["Settings covers it", () => useUiStore.setState({ view: "settings" })],
    ["another tab shows", () => useUiStore.setState({ repoTab: "issues" })],
    [
      "another session is selected",
      () => useAgentStore.getState().setActive(null),
    ],
  ])("but it is when %s", async (_, away) => {
    useUiStore.setState({ repoTab: "agent" });
    act(away);
    await both("a");
    expect(news()).toEqual([
      ["agent-needs-you", "a"],
      ["agent-done", "a"],
    ]);
  });

  it("a session another window drives, also once that window lets go", async () => {
    await both("a", { heldElsewhere: true });
    // The page can miss the report that came before the release.
    await now(
      asking("a", {
        last: { outcome: "done", endedAt: NOW + 2 * MINUTE, access: "edit" },
      }),
    );
    expect(news()).toEqual([]);
    // From here on it is this window's.
    await now(
      summary("a", {
        last: { outcome: "done", endedAt: NOW + 9 * MINUTE, access: "edit" },
      }),
    );
    expect(news()).toEqual([["agent-done", "a"]]);
  });

  it("what the import brings in, or a copy that starts with old turns", async () => {
    await now(ended("old", "done", { imported: true }));
    await now(ended("old", "done", { imported: true, changes: undefined }));
    await now(importedPlan("plan"));
    await now(ended("copy"));
    expect(news()).toEqual([]);
  });

  it("a whole list, such as that of a new watch", async () => {
    // A watch starts again after an update that wasn't installed.
    void reopenAgentSessions();
    await act(settle);
    await all(ended("a"), asking("b", { repoPath: OTHER_REPO }));
    expect(news()).toEqual([]);
  });

  it("a snoozed session, unless its snooze ends when it needs the user", async () => {
    await both("a", { snoozedUntil: 0 });
    expect(news()).toEqual([["agent-needs-you", "a"]]);
    told.mockClear();
    const snoozedUntil = Date.now() + MINUTE;
    await both("b", { snoozedUntil, repoPath: OTHER_REPO });
    expect(news()).toEqual([]);
  });

  it("anything while AI is hidden", async () => {
    // The rows from before are hidden by their kind.
    expect(AI_NOTIFICATION_KINDS).toContain("agent-needs-you");
    settings.data = { hideAi: true };
    app?.rerender();
    await both("a");
    settings.data = { hideAi: false };
    app?.rerender();
    await act(settle);
    expect(news()).toEqual([]);
    await now(asking("a"));
    expect(news()).toEqual([["agent-needs-you", "a"]]);
  });
});
