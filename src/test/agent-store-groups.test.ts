import { describe, expect, it } from "vitest";
import type {
  Outcome,
  Paused,
  Phase,
  SessionSummary,
  Snapshot,
  Turn,
} from "@/features/agent/contract";
import {
  canKeep,
  discardReason,
  endHold,
  endReason,
  type GroupKey,
  groupOf,
  groupsFor,
  heldFor,
  needsYouCount,
} from "@/features/agent/store/groups";
import {
  isSideChat,
  sideChatsByParent,
  sideChatsOf,
  sideNewsOf,
  sideParentOf,
} from "@/features/agent/store/side";
import { rowStatus } from "@/features/agent/words/status";
import { endHoldText } from "@/features/agent/words/timeline";
import { snapshot } from "./fixtures/agent/sessions";
import {
  asking,
  importedPlan,
  MINUTE,
  manySummaries,
  NO_WORKSPACE,
  NOW,
  OTHER_REPO,
  REPO,
  summary,
  working,
  worktree,
} from "./fixtures/agent/summaries";

const ended = (outcome: Outcome, endedAt = NOW - 5 * MINUTE) => ({
  last: { outcome, endedAt, access: "edit" as const },
});

describe("groupOf", () => {
  const cases: [string, SessionSummary, GroupKey][] = [
    ["kept", asking("s", { kept: true }), "earlier"],
    ["snoozed", asking("s", { snoozedUntil: NOW + 1 }), "snoozed"],
    ["a snooze that ends now", asking("s", { snoozedUntil: NOW }), "needsYou"],
    ["a snooze that is over", summary("s", { snoozedUntil: NOW - 1 }), "ready"],
    [
      "snoozed until asked, working",
      working("s", { snoozedUntil: 0 }),
      "snoozed",
    ],
    [
      "snoozed until asked, asking",
      asking("s", { snoozedUntil: 0 }),
      "needsYou",
    ],
    [
      "an answer wanted after the turn",
      summary("s", { questions: 1 }),
      "needsYou",
    ],
    ["working", working("s"), "working"],
    [
      "working, settled before",
      working("s", { settledAt: NOW - MINUTE }),
      "working",
    ],
    ["settled", summary("s", { settledAt: NOW - MINUTE }), "earlier"],
    [
      "settled as the turn ended",
      summary("s", { settledAt: NOW - 5 * MINUTE }),
      "earlier",
    ],
    [
      "a turn since it was settled",
      summary("s", { settledAt: NOW - 6 * MINUTE }),
      "ready",
    ],
    [
      "settled, no turn time",
      importedPlan("s", { settledAt: 5, unread: true }),
      "earlier",
    ],
    [
      "a queue paused by a stop",
      summary("s", { ...ended("stopped"), queued: 2, paused: "stopped" }),
      "ready",
    ],
    [
      "a queue paused by a stop, settled",
      summary("s", {
        ...ended("stopped"),
        queued: 2,
        paused: "stopped",
        settledAt: NOW,
      }),
      "earlier",
    ],
    ["nothing ran", summary("s", { last: undefined }), "earlier"],
    ["imported", importedPlan("s"), "earlier"],
    [
      "imported with work nobody kept",
      summary("s", {
        imported: true,
        last: { outcome: "stopped", access: "edit" },
      }),
      "ready",
    ],
    [
      "imported with nothing to keep",
      summary("s", { imported: true, changes: undefined }),
      "earlier",
    ],
    [
      "imported work the user put away",
      summary("s", { imported: true, settledAt: NOW }),
      "earlier",
    ],
    ["imported with news", importedPlan("s", { unread: true }), "ready"],
    ["stopped, with work nobody kept", summary("s", ended("stopped")), "ready"],
    [
      "stopped, with work nobody kept, unread",
      summary("s", { ...ended("stopped"), unread: true }),
      "ready",
    ],
    [
      "stopped, with nothing to keep",
      summary("s", { ...ended("stopped"), changes: undefined }),
      "earlier",
    ],
    [
      "stopped in the user's own checkout",
      summary("s", {
        ...ended("stopped"),
        workspace: { mode: "checkout", path: REPO, branch: "", base: "" },
      }),
      "earlier",
    ],
    ["done", summary("s"), "ready"],
    ["declined", summary("s", ended("declined")), "ready"],
    ["failed", summary("s", ended("failed")), "ready"],
    ["interrupted", summary("s", ended("interrupted")), "ready"],
    ["unknown", summary("s", ended("unknown")), "ready"],
  ];
  it.each(cases)("files a session: %s", (_, session, group) => {
    expect(groupOf(session, NOW)).toBe(group);
  });
});

describe("a stopped session with work", () => {
  const DAYS = 7;
  const old = ended("stopped", NOW - (DAYS + 1) * 24 * 60 * MINUTE);
  it("moves by its age once it was read, as any other", () => {
    expect(groupOf(summary("s", ended("stopped")), NOW, DAYS)).toBe("ready");
    expect(groupOf(summary("s", old), NOW, DAYS)).toBe("earlier");
    expect(groupOf(summary("s", { ...old, unread: true }), NOW, DAYS)).toBe(
      "ready",
    );
  });
});

describe("the whole grid", () => {
  const PHASES = Object.keys({
    idle: 1,
    starting: 1,
    running: 1,
    waiting: 1,
    stopping: 1,
    committing: 1,
  } satisfies Record<Phase, 1>) as Phase[];
  const PAUSES = Object.keys({
    stopped: 1,
    failed: 1,
    notCommitted: 1,
    rewound: 1,
    limit: 1,
    restart: 1,
    unknown: 1,
  } satisfies Record<Paused, 1>) as Paused[];
  const OUTCOMES = Object.keys({
    done: 1,
    declined: 1,
    failed: 1,
    stopped: 1,
    interrupted: 1,
    unknown: 1,
  } satisfies Record<Outcome, 1>) as Outcome[];
  const BOTH = [false, true];

  it("puts every session in one group and has words for it", () => {
    const all: SessionSummary[] = [];
    for (const phase of PHASES)
      for (const paused of [undefined, ...PAUSES])
        for (const outcome of [undefined, ...OUTCOMES])
          for (const kept of BOTH)
            for (const imported of BOTH)
              for (const unread of BOTH)
                all.push(
                  summary(`s${all.length}`, {
                    phase,
                    paused,
                    queued: paused ? 1 : 0,
                    last: outcome && { outcome, access: "edit" },
                    kept,
                    imported,
                    unread,
                  }),
                );
    expect(all).toHaveLength(6 * 8 * 7 * 8);
    const groups = groupsFor(
      Object.fromEntries(all.map((one) => [one.id, one])),
      REPO,
      NOW,
    );
    const filed = groups.flatMap(({ rows }) => rows.map(({ id }) => id));
    expect(filed).toHaveLength(all.length);
    expect(new Set(filed).size).toBe(all.length);
    for (const one of all) expect(rowStatus(one).note).not.toBe("");
  });
});

describe("groupsFor", () => {
  const index = (...all: SessionSummary[]) =>
    Object.fromEntries(all.map((one) => [one.id, one]));

  it("shows the groups in their order and leaves empty ones out", () => {
    const groups = groupsFor(
      index(
        summary("e", { kept: true }),
        summary("z", { snoozedUntil: 0 }),
        summary("r"),
        asking("n"),
      ),
      REPO,
      NOW,
    );
    expect(groups.map(({ label }) => label)).toEqual([
      "Needs you",
      "Ready for you",
      "Snoozed",
      "Earlier",
    ]);
  });

  it("puts pinned rows first, then the newest time, then the id", () => {
    const at = (id: string, endedAt: number | undefined, pinned = false) =>
      summary(id, {
        pinned,
        last: { outcome: "done", endedAt, access: "edit" },
      });
    const [{ rows }] = groupsFor(
      index(
        at("b", NOW - MINUTE),
        at("a", NOW - MINUTE),
        at("old-pin", NOW - 99 * MINUTE, true),
        at("newest", NOW),
        // No time of its own, so it sorts by its creation, an hour ago.
        at("no-time", undefined),
        at("two-hours", NOW - 120 * MINUTE),
      ),
      REPO,
      NOW,
    );
    expect(rows.map(({ id }) => id)).toEqual([
      "old-pin",
      "newest",
      "a",
      "b",
      "no-time",
      "two-hours",
    ]);
  });

  it("lists one repository, by its exact path", () => {
    const all = index(...manySummaries());
    const count = (repo: string) =>
      groupsFor(all, repo, NOW).reduce((sum, { rows }) => sum + rows.length, 0);
    expect(count(REPO.toUpperCase())).toBe(1);
    // The one in other letters is above, and the side chat has no row.
    expect(count(REPO) + count(OTHER_REPO) + count("D:/work/api")).toBe(198);
    expect(groupsFor({}, REPO, NOW)).toEqual([]);
  });

  it("counts what needs you, a snoozed one left out", () => {
    const all = index(
      asking("a"),
      asking("b", { snoozedUntil: NOW + MINUTE }),
      summary("c", { questions: 1 }),
      asking("d", { repoPath: OTHER_REPO }),
    );
    expect(needsYouCount(all, REPO, NOW)).toBe(2);
    expect(needsYouCount(all, OTHER_REPO, NOW)).toBe(1);
  });
});

describe("side chats", () => {
  const sideOf = (sessionId: string, change: Partial<SessionSummary> = {}) => ({
    access: "plan" as const,
    workspace: NO_WORKSPACE,
    links: [{ type: "sideOf" as const, sessionId }],
    ...change,
  });
  const index = (...all: SessionSummary[]) =>
    Object.fromEntries(all.map((one) => [one.id, one]));
  const idsIn = (all: Record<string, SessionSummary>) =>
    groupsFor(all, REPO, NOW).flatMap(({ key, rows }) =>
      rows.map(({ id }) => `${key} ${id}`),
    );

  it("have no row and count for nothing while their session is listed", () => {
    const all = index(summary("s"), asking("chat", sideOf("s")));
    expect(idsIn(all)).toEqual(["ready s"]);
    expect(needsYouCount(all, REPO, NOW)).toBe(0);
    expect(sideParentOf(all.chat, all)).toBe("s");
    // The session goes, the chat stays.
    const { s: _, ...left } = all;
    expect(idsIn(left)).toEqual(["needsYou chat"]);
    expect(needsYouCount(left, REPO, NOW)).toBe(1);
    expect(sideParentOf(left.chat, left)).toBeNull();
    expect(isSideChat(left.chat)).toBe(true);
  });

  it("have one with a folder of their own", () => {
    const own = asking("chat", {
      ...sideOf("s"),
      workspace: worktree("chat"),
    });
    const all = index(summary("s"), own);
    expect(idsIn(all)).toEqual(["needsYou chat", "ready s"]);
    expect(needsYouCount(all, REPO, NOW)).toBe(1);
    expect(sideChatsOf(all, "s")).toEqual([]);
  });

  it("have one when what they lead back to has none", () => {
    const all = index(
      summary("s"),
      summary("chat", sideOf("s")),
      summary("nested", sideOf("chat")),
      summary("itself", sideOf("itself")),
    );
    expect(idsIn(all).sort()).toEqual([
      "ready itself",
      "ready nested",
      "ready s",
    ]);
  });

  it("are listed newest first, and by the session that leads to them", () => {
    const all = index(
      summary("s"),
      summary("old", sideOf("s", { createdAt: 1 })),
      summary("new", sideOf("s", { createdAt: 3 })),
      summary("mid", sideOf("s", { createdAt: 2 })),
      summary("orphan", sideOf("gone")),
    );
    expect(sideChatsOf(all, "s").map(({ id }) => id)).toEqual([
      "new",
      "mid",
      "old",
    ]);
    expect([...sideChatsByParent(all).keys()]).toEqual(["s"]);
  });

  it("tell of a request before an answer", () => {
    const chat = (change: Partial<SessionSummary>) =>
      summary("chat", sideOf("s", change));
    expect(sideNewsOf()).toBeNull();
    expect(sideNewsOf([chat({})])).toBeNull();
    expect(sideNewsOf([chat({}), chat({ unread: true })])).toBe("answered");
    expect(sideNewsOf([chat({ unread: true }), chat({ questions: 1 })])).toBe(
      "needsYou",
    );
  });
});

describe("endHold", () => {
  const step = (type: "tool" | "subagent", status: string) =>
    snapshot("s", {
      turns: [
        { id: "t1", items: [{ type, id: "t1/c1", status }] },
        { id: "t2", items: [{ type: "text", id: "t2/m1" }] },
      ] as unknown as Turn[],
    });
  const chat = (change: Partial<SessionSummary> = {}) =>
    summary("chat", {
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "s" }],
      ...change,
    });
  const hold = (one: SessionSummary, other?: SessionSummary, open?: Snapshot) =>
    endHold(
      {
        summaries: { s: one, ...(other && { chat: other }) },
        open: open ? { s: open } : {},
      },
      "s",
    );

  it("names what is in the way, the first that applies", () => {
    const s = summary("s");
    expect(hold(s)).toBeNull();
    expect(hold(working("s", { heldElsewhere: true }))).toBe("elsewhere");
    expect(hold(working("s", { background: true }))).toBe("working");
    expect(hold(summary("s", { background: true }), chat())).toBe("background");
    expect(hold(s, undefined, step("tool", "running"))).toBe("background");
    expect(hold(s, undefined, step("subagent", "running"))).toBe("background");
    expect(hold(s, undefined, step("tool", "done"))).toBeNull();
    expect(hold(s, chat({ phase: "running" }))).toBe("sideChat");
    expect(endHold({ summaries: {}, open: {} }, "s")).toBeNull();
  });

  it("waits for a side chat that isn't at rest, whatever the session is", () => {
    for (const s of [
      summary("s"),
      summary("s", { workspace: NO_WORKSPACE }),
      summary("s", { kept: true }),
    ]) {
      expect(hold(s, chat())).toBeNull();
      expect(hold(s, chat({ phase: "running" }))).toBe("sideChat");
      expect(hold(s, chat({ background: true }))).toBe("sideChat");
      expect(hold(s, chat({ heldElsewhere: true }))).toBe("sideChat");
    }
  });

  it("tells a side chat of another window from one to stop here first", () => {
    const why = (...chats: Partial<SessionSummary>[]) => {
      const all = chats.map((change, at) => [`c${at}`, chat(change)]);
      const summaries = { s: summary("s"), ...Object.fromEntries(all) };
      return endReason({ summaries, open: {} }, "s");
    };
    const there = { heldElsewhere: true, phase: "running" as const };
    expect(why({})).toBeNull();
    expect(why({}, there)).toBe("sideChatElsewhere");
    expect(why({ heldElsewhere: true })).toBe("sideChatElsewhere");
    expect(why(there, { phase: "running" })).toBe("sideChat");
    const summaries = { s: working("s"), chat: chat(there) };
    expect(endReason({ summaries, open: {} }, "s")).toBe("working");
  });

  it("sees every other session that needs this one", () => {
    const why = (
      change: Partial<SessionSummary>,
      s = summary("s"),
      ...more: SessionSummary[]
    ) => {
      const summaries = Object.fromEntries(
        [s, chat(change), ...more].map((one) => [one.id, one]),
      );
      const state = { summaries, open: {} };
      return [endReason(state, "s"), discardReason(state, "s")];
    };
    const copyOf = (sessionId: string) => ({
      links: [{ type: "forkOf" as const, sessionId }],
    });
    const running = { phase: "running" as const };
    const none = [null, null];
    // One that rests only stands in the way of deleting its folder for good.
    expect(why(copyOf("s"))).toEqual([null, "needed"]);
    expect(why({ ...copyOf("s"), ...running })).toEqual(["reader", "needed"]);
    // A copy of a copy finds the folder through both.
    const between = summary("m", { workspace: NO_WORKSPACE, ...copyOf("s") });
    expect(why(copyOf("m"), summary("s"), between)).toEqual([null, "needed"]);
    const summaries = { s: summary("s"), m: between, chat: chat(copyOf("m")) };
    expect(discardReason({ summaries, open: {} }, "m")).toBe("needed");
    expect(discardReason({ summaries, open: {} }, "chat")).toBeNull();
    expect(why({ workspace: worktree("chat") })).toEqual([null, "needed"]);
    const there = { ...worktree("s"), mode: "checkout" as const };
    expect(why({ workspace: there, links: [] })).toEqual([null, "needed"]);
    // Not one with a folder of its own, one of another session, or a kept one's.
    expect(why({ ...copyOf("s"), workspace: worktree("chat") })).toEqual(none);
    expect(why({ links: [{ type: "sideOf", sessionId: "z" }] })).toEqual(none);
    expect(why(copyOf("s"), summary("s", { kept: true }))).toEqual(none);
  });
});

it("names the session that a hold is about", () => {
  const copy = (id: string, title: string, change = {}) =>
    summary(id, {
      title,
      workspace: NO_WORKSPACE,
      links: [{ type: "forkOf", sessionId: "s" }],
      ...change,
    });
  const summaries = {
    s: summary("s"),
    rests: copy("rests", "Look at the totals"),
    works: copy("works", "Sort the rows", { phase: "running" }),
  };
  const words = (all: Record<string, SessionSummary>) => {
    const state = { summaries: all, open: {} };
    return [endReason(state, "s"), discardReason(state, "s")].map(
      (why) => why && endHoldText(why, heldFor(state, "s", why)),
    );
  };
  const [keeps, discards] = words(summaries);
  expect(keeps?.long).toBe(
    "“Sort the rows” needs this session and still works. Stop that one first, or close it in the other window.",
  );
  expect(keeps?.short).toBe("“Sort the rows” needs it and still works");
  expect(discards?.long).toBe(
    "“Look at the totals” still needs this session. Discard that one first.",
  );
  const { s } = summaries;
  const [, long] = words({ s, long: copy("long", "x".repeat(60)) });
  expect(long?.short).toBe(`“${"x".repeat(40)}…” still needs it`);
  expect(long?.long).toContain("x".repeat(60));
  expect(heldFor({ summaries, open: {} }, "s", "working")).toBeNull();
});

it("keeps only a resting worktree session with changes", () => {
  expect(canKeep(summary("s"))).toBe(true);
  for (const change of [
    { kept: true },
    { heldElsewhere: true },
    { phase: "committing" as const },
    { background: true },
    { changes: undefined },
    { changes: { files: 0, additions: 0, deletions: 0 } },
    { workspace: NO_WORKSPACE },
    { workspace: { ...NO_WORKSPACE, mode: "checkout" as const } },
  ])
    expect(canKeep(summary("s", change))).toBe(false);
  // The press says what has to be finished first.
  const notCommitted = "This turn left conflicts in 1 file.";
  expect(canKeep(summary("s", { changes: undefined, notCommitted }))).toBe(
    true,
  );
  expect(canKeep(summary("s", { changes: undefined }), 2)).toBe(true);
  expect(canKeep(summary("s", { kept: true }), 2)).toBe(false);
});
