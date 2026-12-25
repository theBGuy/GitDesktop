// The Agent tab's shortcuts: which there are, and that each is live exactly while its
// control is. The panel's and the timeline's stand with their own tests.
import "./fixtures/agent/composer-mocks";
import "./fixtures/agent/session-harness";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request } from "@/features/agent/contract";
import { AgentSidebar } from "@/features/agent/list/AgentSidebar";
import { useAgentStore } from "@/features/agent/store";
import {
  defaultBindingOf,
  effectiveBindings,
} from "@/lib/hotkeys/default-binding";
import { hasEligibleHandler } from "@/lib/hotkeys/handler-registry";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { ACTIONS, type ActionId } from "@/lib/hotkeys/registry";
import { composerClient } from "./fixtures/agent/composer-client";
import {
  drawComposer,
  flush,
  resetComposer,
  sent,
} from "./fixtures/agent/composer-harness";
import {
  approval,
  question,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { emit, fake } from "./fixtures/agent/store-harness";
import {
  asking,
  NO_WORKSPACE,
  NOW,
  REPO,
  summary,
  working,
} from "./fixtures/agent/summaries";

vi.mock("@/lib/pulls/audit", async (original) => ({
  ...(await original<object>()),
  usePrAuditByBranch: () => new Map(),
}));
vi.mock("@/features/pulls/useReconcileLocalPrs", () => ({
  useReconcileLocalPrs: () => undefined,
}));

/** What a user may have bound to a key of their own before the three modes became one. */
const KEPT_IDS = [
  "tab-agent",
  "agent-new-session",
  "agent-plan",
  "agent-research",
  "agent-keep-session",
  "agent-discard-session",
  "agent-resume-session",
  "agent-delete-session",
  "agent-create-pr",
  "agent-toggle-view",
  "agent-toggle-terminal",
  "agent-toggle-uncommitted",
  "agent-toggle-list-tab",
];
const NEW_IDS = [
  "agent-keep-one-commit",
  "agent-keep-all-commits",
  "agent-keep-discard-others",
  "agent-stop-session",
  "agent-continue-session",
  "agent-pin-session",
  "agent-snooze-session",
  "agent-settle-session",
  "agent-mark-unread",
  "agent-focus-composer",
  "agent-jump-latest",
  "agent-toggle-subagents",
  "agent-side-chat",
  "agent-set-goal",
  "agent-stop-goal",
  "agent-allow-once",
  "agent-allow-session",
  "agent-decline-request",
  "agent-comment-lines",
  "agent-scope-turn",
  "agent-scope-session",
  "agent-open-changed-file",
];

const isLive = (id: ActionId) =>
  hasEligibleHandler(id, ({ enabled }) => enabled);
const live = (...ids: ActionId[]) => ids.filter((id) => isLive(id));
const run = (id: ActionId) =>
  act(async () => {
    dispatchAction(id);
    await flush();
  });

beforeEach(resetComposer);

describe("the list of actions", () => {
  it("keeps every id a user may have bound", () => {
    const known = new Set<string>(ACTIONS.map(({ id }) => id));
    for (const id of KEPT_IDS) {
      expect(known, id).toContain(id);
      const bound = effectiveBindings({ [id]: "mod+shift+9" });
      expect(bound.get(id as ActionId), id).toBe("mod+shift+9");
    }
  });

  it("holds the new ones, with no key of their own", () => {
    for (const id of NEW_IDS) {
      const action = ACTIONS.find((one) => one.id === id);
      expect(action, id).toMatchObject({ category: "Agent" });
      expect(action && defaultBindingOf(action), id).toBeNull();
    }
  });
});

describe("the open session", () => {
  const busy = (id: string, phase: "running" | "stopping") =>
    session(id, { phase, turns: [running("t1")] });

  it("is stopped only while it works", async () => {
    await drawComposer([busy("s", "running")]);
    expect(live("agent-stop-session")).toHaveLength(1);
    await run("agent-stop-session");
    expect(sent("stopSession")).toEqual([["s"]]);
    cleanup();
    await drawComposer([busy("ending", "stopping")]);
    expect(live("agent-stop-session")).toEqual([]);
    cleanup();
    await drawComposer([session("resting")]);
    expect(live("agent-stop-session")).toEqual([]);
  });

  it("goes on only after it broke off, and only once", async () => {
    await drawComposer([
      session("s", { turns: [turn("t1", { outcome: "interrupted" })] }),
    ]);
    expect(live("agent-continue-session")).toHaveLength(1);
    await run("agent-continue-session");
    expect(sent("continueSession")).toEqual([["s"]]);
    // Its own press is on the way.
    expect(live("agent-continue-session")).toEqual([]);
    cleanup();
    await drawComposer([session("resting")]);
    expect(live("agent-continue-session")).toEqual([]);
  });
});

describe("an open request", () => {
  const ANSWERS: ActionId[] = [
    "agent-allow-once",
    "agent-allow-session",
    "agent-decline-request",
  ];
  const waits = (...requests: Request[]) =>
    drawComposer(
      [session("s", { phase: "waiting", turns: [running("t1")], requests })],
      { withCards: true },
    );

  it.each([
    ["agent-allow-once", { type: "approve", optionId: "once" }],
    ["agent-allow-session", { type: "approve", optionId: "session" }],
    ["agent-decline-request", { type: "decline" }],
  ] as const)("%s answers it", async (id, reply) => {
    await waits(approval({ id: "first" }));
    expect(live(...ANSWERS)).toEqual(ANSWERS);
    await run(id);
    expect(sent("replyToRequest").map((args) => args.slice(1))).toEqual([
      ["first", reply],
    ]);
    // Held like the buttons, until the answer arrived.
    expect(live(...ANSWERS)).toEqual([]);
  });

  it("isn't there for a question alone", async () => {
    await waits(question());
    expect(live(...ANSWERS)).toEqual([]);
  });

  it.each([
    ["another request", approval({ id: "first" })],
    ["a question", question()],
  ])("beside %s is answered only where the focus is", async (_, other) => {
    await waits(other, approval({ id: "second" }));
    const cards = document.querySelectorAll<HTMLElement>(
      "[data-agent-request-card]",
    );
    act(() => (document.activeElement as HTMLElement).blur());
    await run("agent-allow-once");
    expect(sent("replyToRequest")).toEqual([]);
    expect(vi.mocked(toast.info).mock.lastCall).toEqual([
      "Two requests are open. Use the buttons on the card you mean.",
    ]);
    act(() => cards[1].querySelector<HTMLElement>("button")?.focus());
    await run("agent-allow-once");
    expect(sent("replyToRequest").map((args) => args[1])).toEqual(["second"]);
  });

  it("has no shortcut for what it doesn't offer", async () => {
    await waits(
      approval({
        options: [
          { id: "once", effect: "allowOnce" },
          { id: "no", effect: "decline" },
        ],
      }),
    );
    expect(live(...ANSWERS)).toEqual([
      "agent-allow-once",
      "agent-decline-request",
    ]);
  });

  it("takes them along when it closes", async () => {
    await waits(approval());
    act(() =>
      useAgentStore.setState(({ open }) => ({
        open: { ...open, s: { ...open.s, requests: [] } },
      })),
    );
    expect(live(...ANSWERS)).toEqual([]);
  });
});

describe("the open session's row", () => {
  const ROW: ActionId[] = [
    "agent-pin-session",
    "agent-snooze-session",
    "agent-settle-session",
    "agent-mark-unread",
  ];
  const [PIN, SNOOZE, SETTLE, UNREAD] = ROW;

  // The fixtures' own day: at a later one their last turn is old enough for "Earlier".
  beforeEach(() => {
    vi.setSystemTime(NOW);
    return () => {
      vi.useRealTimers();
    };
  });

  async function open(
    one: ReturnType<typeof summary>,
    ...beside: ReturnType<typeof summary>[]
  ) {
    render(
      <QueryClientProvider client={composerClient()}>
        <AgentSidebar repoPath={REPO} />
      </QueryClientProvider>,
    );
    await act(async () => {
      emit({ kind: "all", summaries: [one, summary("other"), ...beside] });
      useAgentStore.getState().setActive(one.id);
      await flush();
    });
    fake.log = [];
  }

  it.each([
    [PIN, { pinned: true }],
    [SNOOZE, { snoozedUntil: 0 }],
    [SETTLE, { settledAt: expect.any(Number) }],
    [UNREAD, { seenSeq: 0 }],
  ])("%s does what the row's menu does", async (id, patch) => {
    await open(summary("s"));
    expect(live(...ROW)).toEqual(ROW);
    await run(id);
    expect(sent("configureSession")).toEqual([["s", patch]]);
  });

  it.each([
    ["one that works", working("s"), [PIN, SNOOZE, UNREAD]],
    ["one that asks", asking("s"), [PIN, UNREAD]],
    ["a snoozed one", summary("s", { snoozedUntil: 0 }), [PIN, UNREAD]],
    ["a kept one", summary("s", { kept: true }), [PIN]],
    ["one of another window", summary("s", { heldElsewhere: true }), []],
  ])("offers for %s what the menu offers", async (_, one, ids) => {
    await open(one);
    expect(live(...ROW)).toEqual(ids);
  });

  it("offers no way to put it aside while an agent it asked waits", async () => {
    const waits = asking("k", {
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "s", byAgent: true }],
    });
    await open(summary("s"), waits);
    expect(live(...ROW)).toEqual([PIN, UNREAD]);
  });

  it("offers nothing for the new-session box", async () => {
    await open(summary("s"));
    act(() => useAgentStore.getState().setActive(null));
    expect(live(...ROW)).toEqual([]);
  });
});
