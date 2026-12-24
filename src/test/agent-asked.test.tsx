import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Link, SessionSummary } from "@/features/agent/contract";
import { rewindHold } from "@/features/agent/conversation/rewind";
import { Timeline } from "@/features/agent/conversation/Timeline";
import {
  canSettle,
  discardReason,
  endHold,
  endReason,
  groupOf,
  groupsFor,
  isSnoozed,
  needsYouCount,
} from "@/features/agent/store";
import {
  askedBy,
  askedOf,
  isSideChat,
  sideChatsOf,
  sideNewsOf,
} from "@/features/agent/store/side";
import { rowStatus } from "@/features/agent/words/status";
import { endHoldText } from "@/features/agent/words/timeline";
import type { AppSettings } from "@/lib/settings/api";
import { healLoadedSettings } from "@/lib/settings/heal";
import { drawPart, put, resetScreen } from "./fixtures/agent/session-harness";
import { prompt, turn } from "./fixtures/agent/session-turns";
import {
  asking,
  HOUR,
  NO_WORKSPACE,
  NOW,
  REPO,
  summary,
  working,
  worktree,
} from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({}));

beforeEach(resetScreen);

describe("what another agent asked", () => {
  it("is shown whole, and not as the user's words", () => {
    put("s", {
      turns: [
        turn("t1", [], {
          trigger: "asked",
          prompt: prompt("Review the cart"),
        }),
        turn("t2", [], { prompt: prompt("And the tests?") }),
      ],
    });
    drawPart(
      <Timeline
        sessionId="s"
        onViewDiff={() => undefined}
        onOpenSubagents={() => undefined}
      />,
    );
    const asked = screen.getByRole("group", { name: "Review the cart" });
    within(asked).getByText("Another agent");
    within(asked).getByText("Review the cart");
    expect(within(asked).queryByText("You")).toBeNull();
    const typed = screen.getByRole("group", { name: "And the tests?" });
    within(typed).getByText("You");
  });
});

describe("a session that another agent started", () => {
  const link = (byAgent?: boolean): Link => ({
    type: "sideOf",
    sessionId: "p",
    byAgent,
  });

  it.each<[string, Link[], string | null, boolean]>([
    ["by an agent", [link(true)], "p", true],
    ["by the user", [link(false)], null, true],
    ["before agents could", [link()], null, true],
    ["not from another", [], null, false],
  ])("is known as one: %s", (_, links, parent, isSide) => {
    const one = summary("s", { links, workspace: NO_WORKSPACE });
    expect(askedBy(one)).toBe(parent);
    expect(isSideChat(one)).toBe(isSide);
  });

  it("is a session like any other in a worktree of its own", () => {
    const one = summary("s", { links: [link(true)], workspace: worktree("s") });
    expect(askedBy(one)).toBeNull();
  });
});

describe("a session whose agent asked another one", () => {
  const child = (
    make: typeof summary,
    change: Partial<SessionSummary> = {},
    id = "c",
  ) =>
    make(id, {
      agent: "codex",
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "s", byAgent: true }],
      ...change,
    });
  const index = (...all: SessionSummary[]) =>
    Object.fromEntries(all.map((one) => [one.id, one]));
  const placeOf = (...all: SessionSummary[]) =>
    groupsFor(index(...all), REPO, NOW).map(
      ({ key, rows }) => `${key} ${rows.map(({ id }) => id)}`,
    );

  it.each<[string, SessionSummary]>([
    ["works", working("s")],
    ["rests", summary("s")],
    ["was moved to Earlier", summary("s", { settledAt: NOW })],
    ["is snoozed until it needs the user", summary("s", { snoozedUntil: 0 })],
  ])("needs the user with it, once, while it %s", (_, s) => {
    expect(placeOf(s, child(asking))).toEqual(["needsYou s"]);
    expect(needsYouCount(index(s, child(asking)), REPO, NOW)).toBe(1);
    expect(placeOf(s, child(working))).not.toEqual(["needsYou s"]);
    expect(needsYouCount(index(s, child(working)), REPO, NOW)).toBe(0);
  });

  it("keeps a snooze that has a time, and can't be moved away", () => {
    const later = summary("s", { snoozedUntil: NOW + HOUR });
    expect(placeOf(later, child(asking))).toEqual(["snoozed s"]);
    expect(isSnoozed(summary("s", { snoozedUntil: 0 }), NOW, true)).toBe(false);
    expect(groupOf(summary("s"), NOW, 0, true)).toBe("needsYou");
    expect(canSettle(summary("s"), "needsYou", true)).toBe(false);
    expect(canSettle(summary("s"), "needsYou")).toBe(true);
  });

  it("isn't marked by an answer the user hasn't read", () => {
    const answered = child(summary, { unread: true });
    expect(sideNewsOf([answered])).toBeNull();
    expect(placeOf(summary("s"), answered)).toEqual(["ready s"]);
    expect(sideNewsOf([child(asking)])).toBeNull();
  });

  it("names who waits, after its own request", () => {
    const asked = "Codex";
    expect(rowStatus(working("s"), { asked }).note).toBe("Codex needs you");
    expect(rowStatus(asking("s"), { asked }).note).toBe(
      "Wants to run a command",
    );
  });

  it("lists them apart from its side chats", () => {
    const chat = summary("chat", {
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "s" }],
    });
    const all = index(summary("s"), chat, child(summary));
    expect(sideChatsOf(all, "s").map(({ id }) => id)).toEqual(["chat"]);
    expect(askedOf(all, "s").map(({ id }) => id)).toEqual(["c"]);
  });

  it("goes back in the conversation while one still works", () => {
    const state = {
      summaries: index(summary("s"), child(working)),
      open: {},
      busy: {},
    };
    expect(endHold(state, "s")).toBe("askedAgent");
    expect(rewindHold(state, "s")).toBeNull();
  });

  it("can't be ended while one still works, and takes a resting one along", () => {
    const state = (...all: SessionSummary[]) => ({
      summaries: index(summary("s"), ...all),
      open: {},
    });
    const works = state(child(working));
    expect(endHold(works, "s")).toBe("askedAgent");
    expect([endReason(works, "s"), discardReason(works, "s")]).toEqual([
      "askedAgent",
      "askedAgent",
    ]);
    expect(endHoldText("askedAgent", null)).toEqual({
      short: "an agent it asked is still working",
      long: "An agent this session asked is still working. Stop it first.",
    });
    const away = state(child(working, { heldElsewhere: true }));
    expect(endReason(away, "s")).toBe("askedAgentElsewhere");
    const rests = state(child(summary));
    expect([endHold(rests, "s"), discardReason(rests, "s")]).toEqual([
      null,
      null,
    ]);
    const chat = child(working, {
      id: "x",
      links: [{ type: "sideOf", sessionId: "s" }],
    });
    expect(endReason(state(child(working), { ...chat, id: "x" }), "s")).toBe(
      "sideChat",
    );
  });
});

describe("Let agents ask other agents", () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ["no key", {}, true],
    ["null", { letAgentsAskAgents: null }, true],
    ["true", { letAgentsAskAgents: true }, true],
    ["false", { letAgentsAskAgents: false }, false],
    ["a string", { letAgentsAskAgents: "yes" }, false],
    ["a number", { letAgentsAskAgents: 1 }, false],
  ])("reads %s as the backend does", (_, file, on) => {
    const healed = healLoadedSettings(file as Partial<AppSettings>);
    expect(healed.letAgentsAskAgents).toBe(on);
  });
});
