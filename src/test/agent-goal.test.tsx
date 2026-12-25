// A session's goal on the page: setting one, the strip that says how it goes, and who is
// told of its end.
import "./fixtures/agent/composer-mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { boxAt } from "@/features/agent/composer/pending";
import type {
  Goal,
  GoalSummary,
  GoalWhy,
  SessionSummary,
} from "@/features/agent/contract";
import { Announcer } from "@/features/agent/conversation/Announcer";
import { Bubble } from "@/features/agent/conversation/items/Bubble";
import { SessionRow } from "@/features/agent/list/SessionRow";
import {
  canSettle,
  canStop,
  groupOf,
  isSnoozed,
  needsYouCount,
  newDraftKey,
  useAgentStore,
} from "@/features/agent/store";
import { goOnWithGoal } from "@/features/agent/store/actions";
import { startNotifying } from "@/features/agent/store/news";
import { goalNote, goalWords } from "@/features/agent/words/goal";
import {
  dispatchAction,
  hasEligibleHandler,
} from "@/lib/hotkeys/handler-registry";
import type { ActionId } from "@/lib/hotkeys/registry";
import {
  answer,
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  happens,
  noButton,
  notice,
  pickIn,
  press,
  refuse,
  resetComposer,
  sent,
  setDraft,
  show,
  unsent,
  writes,
} from "./fixtures/agent/composer-harness";
import {
  able,
  approval,
  COMMENTS,
  ISSUE,
  planSession,
  queued,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { emit, fake } from "./fixtures/agent/store-harness";
import {
  MINUTE,
  NO_WORKSPACE,
  NOW,
  REPO,
  summary,
  working,
} from "./fixtures/agent/summaries";

const { told } = vi.hoisted(() => ({ told: vi.fn() }));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: told }));

const GOES_ON =
  "The agent goes on by itself until this is met. No new turn starts after 10 turns, 2 hours or $10.";
const ONLY_WORDS =
  "A goal takes only words. What you attached stays here for your next message.";
const NEW = newDraftKey(REPO);
const isLive = (id: ActionId) =>
  hasEligibleHandler(id, ({ enabled }) => enabled);

const goal = (change: Partial<Goal> = {}): Goal => ({
  text: "All tests pass",
  state: "active",
  since: 1,
  from: 0,
  maxTurns: 10,
  ...change,
});
const stopped = (why: GoalWhy, change: Partial<Goal> = {}) =>
  goal({ state: "stopped", why, turns: 1, ...change });

const row = (change: Partial<GoalSummary> = {}): GoalSummary => ({
  state: "active",
  turn: 3,
  maxTurns: 10,
  ...change,
});
/** What the session's row says. */
const rowSays = (id: string, change: Partial<SessionSummary>) =>
  act(async () => {
    emit({ kind: "upserted", summary: summary(id, change) });
    await flush();
  });
const becomes = (id: string, next: Goal | null) =>
  happens(id, { kind: "sessionPatched", patch: { goal: next } } as never);

const strip = () =>
  screen
    .queryAllByRole("button", { name: /^(Stop goal|Close)$/ })
    .map((one) => {
      const id = one.getAttribute("aria-describedby")?.split(" ")[0] ?? "";
      return document.getElementById(id)?.textContent?.replace(/\s+/g, " ");
    })
    .join("|")
    .trim();
const goalsSent = () => sent("configureSession").map(([, patch]) => patch);

beforeEach(async () => {
  told.mockClear();
  await resetComposer();
});

describe("/goal in a session's box", () => {
  it("is one change of the session, and its words leave once it is set", async () => {
    const { user } = await drawComposer([session("a")]);
    await user.type(box(), "/goal  all tests pass ");
    await press(user, "Set goal");
    expect(writes()).toEqual(["configureSession"]);
    expect(sent("configureSession")).toEqual([
      ["a", { goal: { text: "all tests pass", state: "active" } }],
    ]);
    // Until the answer they stay, and a second press sets nothing.
    expect(box()).toHaveValue("/goal  all tests pass ");
    await user.keyboard("{Enter}");
    expect(writes()).toHaveLength(1);
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    expect(box()).toHaveValue("");
    expect(notice()).toContain(GOES_ON);
    // The line stays while the goal is worked on, and goes with it.
    await becomes("a", goal());
    expect(notice()).toContain(GOES_ON);
    await becomes("a", goal({ state: "met", turns: 1 }));
    expect(notice()).not.toContain(GOES_ON);
  });

  it("names no dollars where the agent reports none", async () => {
    const { user } = await drawComposer([
      session("a", { record: { agent: "codex" } }),
    ]);
    await user.type(box(), "/goal all tests pass{Enter}");
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    expect(notice()).toContain("No new turn starts after 10 turns or 2 hours.");
    await becomes("a", goal());
    await becomes("a", goal({ state: "met", turns: 1 }));
    expect(notice()).not.toContain("No new turn starts");
  });

  it("waits for the running turn where Edit is only picked", async () => {
    const { user } = await drawComposer([
      planSession("a", {
        phase: "running",
        turns: [running("t1")],
      }),
    ]);
    // Picked before the turn began.
    await setDraft("a", { start: { access: "edit" } });
    await user.type(box(), "/goal all tests pass{Enter}");
    expect(notice()).toContain(
      "Edit can only start when the agent has finished.",
    );
    expect(writes()).toEqual([]);
    expect(box()).toHaveValue("/goal all tests pass");
  });

  it("leaves nothing for a session that is gone by its answer", async () => {
    const { user } = await drawComposer([session("a")]);
    await user.type(box(), "/goal all tests pass{Enter}");
    await act(async () => {
      emit({ kind: "removed", id: "a" });
      await flush();
    });
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    expect(useAgentStore.getState().drafts).not.toHaveProperty("a");
    expect(boxAt("a").notice).toBeNull();
  });

  it("keeps the words when it is refused", async () => {
    const { user } = await drawComposer([session("a")]);
    await user.type(box(), "/goal all tests pass{Enter}");
    await refuse("configureSession");
    expect(box()).toHaveValue("/goal all tests pass");
    expect(unsent()).toEqual([]);
    expect(notice()).not.toContain(GOES_ON);
    await user.keyboard("{Enter}");
    expect(writes()).toHaveLength(2);
  });

  it("takes only the words along, and says so", async () => {
    const { user } = await drawComposer([session("a")]);
    await setDraft("a", { comments: COMMENTS, context: [ISSUE] });
    await user.type(box(), "/goal all tests pass{Enter}");
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    expect(draftOf("a")).toMatchObject({
      text: "",
      comments: COMMENTS,
      context: [ISSUE],
    });
    expect(notice()).toContain(`${ONLY_WORDS} ${GOES_ON}`);
  });

  it.each([
    ["", "Say what has to be true, for example /goal all tests pass."],
    [" ", "Say what has to be true, for example /goal all tests pass."],
    [` ${"x".repeat(4001)}`, "A goal can have at most 4,000 characters."],
    [` ${"x".repeat(4000)}`, null],
  ])("says why it starts nothing (%#)", async (words, why) => {
    const { user } = await drawComposer([session("a")]);
    await setDraft("a", { text: `/goal${words}` });
    box().focus();
    await user.keyboard("{Enter}");
    if (why) expect(notice()).toContain(why);
    expect(writes()).toHaveLength(why ? 0 : 1);
  });

  it("needs Edit, and gives a session without a folder one first", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await user.type(box(), "/goal all tests pass{Enter}");
    expect(notice()).toContain(
      "A goal needs Edit. Switch the session to Edit first.",
    );
    expect(writes()).toEqual([]);
    await pickIn(user, /^What the agent may do/, /^Edit/);
    box().focus();
    await user.keyboard("{Enter}");
    await act(flush);
    expect(writes()).toEqual(["startEditingSession"]);
    await answer("startEditingSession");
    expect(writes()).toEqual(["startEditingSession", "configureSession"]);
    expect(goalsSent()).toEqual([
      { goal: { text: "all tests pass", state: "active" } },
    ]);
  });

  it("is no answer to an open approval", async () => {
    const { user } = await drawComposer([
      session("a", { phase: "waiting", requests: [approval()] }),
    ]);
    await user.type(box(), "/goal all tests pass");
    expect(button("Set goal")).toBeVisible();
    await user.keyboard("{Enter}");
    expect(writes()).toEqual(["configureSession"]);
  });

  it("is set while a turn runs", async () => {
    const { user } = await drawComposer([
      session("a", { phase: "running", turns: [running("t1")] }),
    ]);
    await user.type(box(), "/goal all tests pass{Enter}");
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    await becomes("a", goal({ from: 1 }));
    expect(strip()).toBe("The goal starts after what is running now.");
  });

  it("isn't set in a side chat, nor in a message that waits", async () => {
    const { user } = await drawComposer([
      session("a", {
        phase: "running",
        turns: [running("t1")],
        queue: [queued("q1")],
      }),
    ]);
    await user.click(button(/^Edit: /));
    await user.clear(box());
    await user.type(box(), "/goal all tests pass{Enter}");
    expect(notice()).toContain("A goal can't be set here.");
    const chat = session("c", {
      record: {
        access: "plan",
        workspace: NO_WORKSPACE,
        links: [{ type: "sideOf", sessionId: "gone" }],
      },
    });
    await act(async () => {
      emit({
        kind: "upserted",
        summary: summary("c", {
          access: "plan",
          workspace: NO_WORKSPACE,
          links: chat.record.links,
        }),
      });
      await flush();
    });
    await show(chat);
    await user.type(box(), "/goal all tests pass{Enter}");
    expect(notice()).toContain(
      "A goal can't be set here. Set it in the session's own box.",
    );
    expect(writes()).toEqual([]);
  });

  it("comes from the palette into an empty box", async () => {
    await drawComposer([session("a")]);
    await setDraft("a", { text: "Something" });
    expect(isLive("agent-set-goal")).toBe(false);
    await setDraft("a", { text: "" });
    act(() => void dispatchAction("agent-set-goal"));
    expect(box()).toHaveValue("/goal ");
    expect(box()).toHaveFocus();
    expect(writes()).toEqual([]);
  });
});

describe("/goal in the box for a new session", () => {
  const begin = async (text: string) => {
    const drawn = await drawComposer();
    await drawn.user.type(box(), text);
    return drawn;
  };

  it("starts the session with it", async () => {
    const { user } = await begin("/goal all tests pass");
    await press(user, "Start");
    const [[input]] = sent("createSession") as [[Record<string, unknown>]];
    expect(input).toMatchObject({
      goal: true,
      prompt: { text: "all tests pass" },
    });
    await answer("createSession", "n");
    await act(async () => {
      emit({ kind: "upserted", summary: summary("n") });
      await flush();
    });
    await show(session("n", { turns: [], record: { goal: goal() } }));
    expect(notice()).toContain(GOES_ON);
  });

  it("is sent again as a goal after a failure", async () => {
    const { user } = await begin("/goal all tests pass");
    await press(user, "Start");
    await refuse("createSession");
    expect(unsent()).toEqual(["/goal all tests pass"]);
    await press(user, /^Send again/);
    expect(sent("createSession")).toHaveLength(2);
    expect(sent("createSession")[1][0]).toMatchObject({
      goal: true,
      prompt: { text: "all tests pass" },
    });
    // The next plain one isn't one.
    await answer("createSession", "n");
    await setDraft(NEW, { text: "Hello" });
    await act(async () => {
      const { useAgentStore } = await import("@/features/agent/store");
      useAgentStore.getState().setActive(null);
      await flush();
    });
    await press(user, "Start");
    expect(sent("createSession")[2][0]).not.toHaveProperty("goal", true);
  });

  it.each([
    ["words", { text: "/goal " }, "Say what has to be true"],
    [
      "Edit",
      { text: "/goal x", start: { access: "plan" } },
      "A goal needs Edit.",
    ],
    ["files", { text: "/goal x", comments: COMMENTS }, ONLY_WORDS],
    [
      "one agent",
      {
        text: "/goal x",
        start: { compareWith: [{ agent: "codex", model: "", effort: "" }] },
      },
      "A goal works with one agent.",
    ],
  ])("starts nothing without %s", async (_, patch, why) => {
    fake.answers.agentCapabilities = able();
    const { user } = await begin("/goal");
    await setDraft(NEW, patch as never);
    await act(flush);
    box().focus();
    await user.keyboard("{Enter}");
    expect(notice()).toContain(why);
    expect(writes()).toEqual([]);
  });
});

describe("the strip", () => {
  const ROWS: [GoalWhy, string, string][] = [
    ["user", "Goal stopped.", "Go on, Close"],
    [
      "blocked",
      "The agent needs you for this goal: “Which key?”",
      "Go on, Close",
    ],
    [
      "turns",
      "The goal stopped after 10 turns. It isn't met yet.",
      "Go on, Close",
    ],
    [
      "time",
      "The goal stopped after 2 hours. It isn't met yet.",
      "Go on, Close",
    ],
    [
      "cost",
      "The goal stopped because its turns cost $10 or more, as the agent counts it.",
      "Go on, Close",
    ],
    [
      "noProgress",
      "The goal stopped because two turns in a row changed no file.",
      "Go on, Close",
    ],
    [
      "unclear",
      "The goal stopped because the agent didn't say whether it is met.",
      "Go on, Close",
    ],
    ["failed", "The goal stopped because a turn failed.", "Go on, Close"],
    [
      "limit",
      "The goal stopped because the agent hit a usage limit.",
      "Go on, Close",
    ],
    ["restart", "The goal stopped because GitDesktop closed.", "Go on, Close"],
    ["declined", "The goal stopped after you said no.", "Go on, Close"],
    [
      "notCommitted",
      "The goal stopped because its changes couldn't be committed.",
      "Go on, Close",
    ],
    ["hidden", "The goal stopped because AI features were hidden.", "Close"],
    [
      "folder",
      "The goal stopped because this session's folder is gone.",
      "Close",
    ],
    ["unknown", "Goal stopped.", "Go on, Close"],
  ];
  const buttons = () =>
    screen
      .queryAllByRole("button", { name: /^(Stop goal|Go on|Close)$/ })
      .map((one) => one.textContent)
      .join(", ");

  it.each(ROWS)("stopped by %s", async (why, words, offers) => {
    await drawComposer([
      session("a", { record: { goal: stopped(why, { said: "Which key?" }) } }),
    ]);
    expect(strip()).toBe(words);
    expect(buttons()).toBe(offers);
  });

  it("counts the turns of the row while it works, and at the end", async () => {
    await drawComposer([
      session("a", {
        phase: "running",
        turns: [running("t1")],
        record: { goal: goal() },
      }),
    ]);
    // Its first turn runs before the row has counted it.
    expect(strip()).toBe("Goal, turn 1 of 10: All tests pass");
    await rowSays("a", { phase: "running", goal: row() });
    expect(strip()).toBe("Goal, turn 3 of 10: All tests pass");
    expect(buttons()).toBe("Stop goal");
    await becomes("a", goal({ state: "met", turns: 4 }));
    expect(strip()).toBe("Goal met after 4 turns.");
    expect(buttons()).toBe("Close");
    await becomes("a", goal({ state: "met", turns: 1 }));
    expect(strip()).toBe("Goal met after 1 turn.");
    await becomes("a", null);
    expect(buttons()).toBe("");
  });

  it("says that a paused queue waits, not one that goes first", async () => {
    await drawComposer([
      session("a", {
        phase: "committing",
        queue: [queued("q1")],
        paused: "stopped",
        turns: [turn("t1")],
        record: { goal: goal() },
      }),
    ]);
    await rowSays("a", { phase: "committing", goal: row() });
    expect(strip()).toBe(
      "Goal, turn 3 of 10: All tests pass Your queued messages wait. The goal goes on without them.",
    );
    await happens("a", { kind: "queueChanged", queue: [queued("q1")] });
    expect(strip()).toBe("Goal, turn 3 of 10: All tests pass");
  });

  it("shows nothing for a state this build doesn't know", async () => {
    await drawComposer([
      session("a", { record: { goal: goal({ state: "unknown" }) } }),
    ]);
    expect(buttons()).toBe("");
  });

  it("asks only while the user's next message is the answer", () => {
    const blocked = stopped("blocked", { said: "Which key?", turns: 1 });
    const t1 = turn("t1", { index: 0 });
    const says = (record: object, ...turns: (typeof t1)[]) =>
      goalWords(blocked, session("a", { turns, record }), undefined);
    const STILL = {
      text: "Goal stopped with a question: “Which key?”",
      canGoOn: true,
    };
    expect(says({}, t1)?.text).toMatch(/^The agent needs you/);
    // The one that waited in the queue, while it runs too.
    expect(says({}, t1, turn("t2", { index: 1 }))).toEqual(STILL);
    expect(says({}, t1, turn("t2", { index: 1, outcome: undefined }))).toEqual(
      STILL,
    );
    expect(says({}, t1, turn("t2", { index: 1, hidden: true }))?.text).toMatch(
      /^The agent needs you/,
    );
    // Nobody works on it there, and a message ends it.
    expect(says({ access: "plan" }, t1)).toEqual(STILL);
    expect(
      goalWords(
        stopped("blocked", { turns: 1 }),
        session("a", { turns: [t1, turn("t2", { index: 1 })] }),
        undefined,
      )?.text,
    ).toBe("Goal stopped with a question.");
  });

  it("isn't met any more once the user went back past that", () => {
    const met = goal({ state: "met", turns: 2 });
    const at = (hidden: boolean, more: object[] = []) =>
      goalWords(
        met,
        session("a", {
          turns: [
            turn("t1", { index: 0 }),
            turn("t2", { index: 1, hidden }),
            ...(more as never[]),
          ],
        }),
        undefined,
      );
    const MET = { text: "Goal met after 2 turns.", canGoOn: false };
    expect(at(false)).toEqual(MET);
    expect(at(false, [turn("t3", { index: 2, hidden: true })])).toEqual(MET);
    expect(at(true)).toEqual({ text: "Goal stopped.", canGoOn: true });
  });

  it("isn't there for a kept session, nor over half a folder", async () => {
    const at = (id: string, record: object) =>
      session(id, { record: { goal: stopped("turns"), ...record } });
    await drawComposer([
      at("a", { kept: true }),
      at("b", { removingSince: 1, removingBy: "discard" }),
      at("c", {}),
    ]);
    expect(buttons()).toBe("");
    await show(at("b", { removingSince: 1, removingBy: "discard" }));
    expect(buttons()).toBe("");
    await show(at("c", {}));
    expect(buttons()).toBe("Go on, Close");
  });

  it("asks for no answer once the user went back past the question", () => {
    const blocked = stopped("blocked", { said: "Which key?", turns: 2 });
    const turns = [
      turn("t1", { index: 0 }),
      // It never reached its agent, so it doesn't count.
      turn("t2", {
        index: 1,
        hidden: true,
        checkpoint: {
          type: "none",
          reason: "noChanges",
          detail: "neverAsked",
        },
      }),
      turn("t3", { index: 2 }),
    ];
    const at = (all: typeof turns) =>
      goalWords(blocked, session("a", { turns: all }), undefined);
    expect(at(turns)?.text).toContain("Which key?");
    const back = [...turns.slice(0, 2), { ...turns[2], hidden: true }];
    expect(at(back)).toEqual({ text: "Goal stopped.", canGoOn: true });
  });

  it("shows the agent's reason as plain words, whole", () => {
    const said = (text: string) =>
      goalWords(stopped("blocked", { said: text }), session("a"), undefined)
        ?.text;
    expect(said("Set `API_KEY` in **.env**, see [the docs](https://x.y)")).toBe(
      "The agent needs you for this goal: “Set API_KEY in .env, see the docs”",
    );
    expect(said("word ".repeat(80).trim())).toContain("word word”");
    expect(said("word ".repeat(80).trim())).toHaveLength(399 + 37);
    expect(said("2. or 3., in <TOKEN>?")).toContain("“2. or 3., in <TOKEN>?”");
    expect(said("")).toBe("The agent needs you for this goal.");
  });

  it("stops the goal, takes it up once, closes it, and gives the box the focus", async () => {
    const { user } = await drawComposer([
      session("a", {
        phase: "running",
        turns: [running("t1")],
        record: { goal: goal() },
      }),
    ]);
    await press(user, "Stop goal");
    expect(goalsSent()).toEqual([
      { goal: { text: "All tests pass", state: "stopped" } },
    ]);
    expect(button("Stop goal")).toHaveAttribute("aria-disabled", "true");
    expect(button("Stop goal")).toHaveFocus();
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    await becomes("a", stopped("user"));
    expect(box()).toHaveFocus();

    await user.click(button("Go on"));
    await user.click(button("Go on"));
    expect(goalsSent()).toHaveLength(2);
    expect(goalsSent()[1]).toEqual({
      goal: { text: "All tests pass", state: "active" },
    });
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    await becomes("a", stopped("turns"));
    await press(user, "Close");
    expect(goalsSent()[2]).toEqual({ goal: null });
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    await becomes("a", null);
    expect(box()).toHaveFocus();
  });

  it("doesn't start again on the second click of a double one", async () => {
    const { user } = await drawComposer([
      session("a", { record: { goal: goal() } }),
    ]);
    await press(user, "Stop goal");
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    await becomes("a", stopped("user"));
    fireEvent.click(button("Go on"), { detail: 2 });
    expect(goalsSent()).toHaveLength(1);
  });

  it("sends one of two presses that come before the page is drawn again", async () => {
    await drawComposer([session("a", { record: { goal: stopped("turns") } })]);
    act(() => {
      const goOn = button("Go on");
      fireEvent.click(goOn);
      void goOnWithGoal("a", "All tests pass");
    });
    await act(flush);
    expect(goalsSent()).toHaveLength(1);
  });

  it("takes an answer that comes after the user left", async () => {
    const { user } = await drawComposer([
      session("a", { record: { goal: stopped("turns") } }),
      session("b"),
    ]);
    await press(user, "Go on");
    await show(session("b"));
    box().focus();
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    await becomes("a", goal());
    expect(box()).toHaveFocus();
    expect(buttons()).toBe("");
    expect(notice()).not.toContain(GOES_ON);
  });

  it("holds its buttons with their reason", async () => {
    await drawComposer([
      session("a", {
        heldElsewhere: true,
        record: { goal: stopped("turns") },
      }),
    ]);
    for (const name of ["Go on", "Close"])
      expect(button(name)).toHaveAccessibleDescription(
        /This session is open in another window\.$/,
      );
    await show(
      session("p", {
        record: { access: "plan", goal: stopped("user") },
      }),
    );
    expect(button("Go on")).toHaveAccessibleDescription(
      /A goal needs Edit\. Switch the session to Edit first\.$/,
    );
    expect(button("Close")).not.toHaveAttribute("aria-disabled");
  });
});

describe("Stop", () => {
  it("is offered while a goal's turn is saved, and Escape stops nothing", async () => {
    const saving = (change: Partial<Goal> | null) =>
      session("a", {
        phase: "committing",
        turns: [turn("t1")],
        record: change ? { goal: goal(change) } : {},
      });
    const { user } = await drawComposer([saving({})]);
    box().focus();
    await user.keyboard("{Escape}");
    expect(writes()).toEqual([]);
    await press(user, "Stop");
    expect(writes()).toEqual(["stopSession"]);
    await becomes("a", stopped("user"));
    expect(noButton("Stop")).toBe(true);
  });

  it("stands in the row's menu then too", () => {
    const at = (change: Partial<SessionSummary>) =>
      canStop(summary("a", change));
    expect(at({ phase: "committing", goal: row() })).toBe(true);
    expect(at({ phase: "committing", goal: row({ state: "met" }) })).toBe(
      false,
    );
    expect(at({ phase: "committing" })).toBe(false);
    expect(at({ phase: "idle", goal: row() })).toBe(false);
  });

  it("of the goal has a palette entry while one is worked on", async () => {
    await drawComposer([session("a", { record: { goal: goal() } })]);
    act(() => void dispatchAction("agent-stop-goal"));
    expect(goalsSent()).toEqual([
      { goal: { text: "All tests pass", state: "stopped" } },
    ]);
    await answer("configureSession", { now: ["goal"], nextTurn: [] });
    await becomes("a", stopped("user"));
    expect(isLive("agent-stop-goal")).toBe(false);
  });
});

describe("the row", () => {
  const drawRow = (change: Partial<SessionSummary>) =>
    render(
      <SessionRow
        summary={summary("a", change)}
        clock=""
        audit={undefined}
        side={null}
        asked={null}
        active={false}
        tabStop
      />,
    ).container;

  it("counts the goal's turns between the agent and what it does", () => {
    const { textContent } = drawRow({
      phase: "running",
      activity: "Running tests",
      goal: row(),
    });
    expect(textContent).toContain("Claude · Goal 3 of 10 · Running tests");
    expect(drawRow({ goal: row({ state: "met" }) }).textContent).not.toContain(
      "Goal",
    );
  });

  it("is unread for what the goal asks and for its end, not for its turns", () => {
    const isUnread = (change: Partial<SessionSummary>) =>
      within(drawRow({ unread: true, ...change })).queryByText("Unread") !==
      null;
    expect(isUnread({ phase: "committing", goal: row() })).toBe(false);
    expect(isUnread({ phase: "waiting", approvals: 1, goal: row() })).toBe(
      true,
    );
    expect(isUnread({ goal: row({ state: "met" }) })).toBe(true);
  });

  it("works on while the goal waits for something in the background", () => {
    const at = (state: "active" | "met") =>
      groupOf(summary("a", { background: true, goal: row({ state }) }), NOW);
    expect(at("active")).toBe("working");
    expect(at("met")).toBe("ready");
  });
});

describe("a blocked goal in the list", () => {
  const blocked = (change: Partial<SessionSummary> = {}) =>
    summary("a", {
      goal: row({ state: "stopped", why: "blocked", asks: true, said: "Key?" }),
      ...change,
    });
  const groupAt = (one: SessionSummary, days = 0) => groupOf(one, NOW, days);

  it("reads the row as the engine sends it", () => {
    const wire = JSON.stringify({
      ...summary("a"),
      goal: {
        state: "stopped",
        why: "blocked",
        turn: 2,
        maxTurns: 10,
        asks: true,
        said: "a key",
      },
    });
    expect(groupAt(JSON.parse(wire))).toBe("needsYou");
  });

  it("needs you, also in the badge, until it is seen to", () => {
    const count = (one: SessionSummary) => needsYouCount({ a: one }, REPO, NOW);
    expect(groupAt(blocked())).toBe("needsYou");
    expect(count(blocked())).toBe(1);
    // A later turn, or going back: the engine takes the flag away.
    const over = blocked({ goal: row({ state: "stopped", why: "blocked" }) });
    expect(groupAt(over)).toBe("ready");
    expect(count(over)).toBe(0);
    // Its age moves it nowhere, and a queue that waits doesn't hide it.
    const old = { last: { ...blocked().last!, endedAt: 1 } };
    expect(groupAt(blocked(old), 1)).toBe("needsYou");
    expect(groupAt(blocked({ queued: 1, paused: "stopped" }))).toBe("needsYou");
    expect(groupAt(blocked({ phase: "running" }))).toBe("working");
    expect(groupAt(blocked({ kept: true }))).toBe("earlier");
    const half = blocked({ removingSince: 1, removingBy: "discard" });
    expect(groupAt(half)).toBe("ready");
  });

  it("goes to Earlier by hand, and comes back", () => {
    expect(canSettle(blocked(), "needsYou")).toBe(true);
    expect(canSettle(blocked({ approvals: 1 }), "needsYou")).toBe(false);
    const put = blocked({ settledAt: NOW });
    expect(groupAt(put)).toBe("earlier");
    expect(rowNote(put)).not.toContain("Needs you");
    expect(groupAt(blocked({ settledAt: 0 }))).toBe("needsYou");
  });

  it("ends a snooze that lasts until it needs you, and no other", () => {
    expect(isSnoozed(blocked({ snoozedUntil: 0 }), NOW)).toBe(false);
    expect(groupAt(blocked({ snoozedUntil: NOW + 1 }))).toBe("snoozed");
  });

  const rowNote = (one: SessionSummary) =>
    render(
      <SessionRow
        summary={one}
        clock=""
        audit={undefined}
        side={null}
        asked={null}
        active={false}
        tabStop
      />,
    ).container.textContent;

  it("says so in its row, before what it changed or left running", () => {
    expect(rowNote(blocked())).toContain("Claude · Needs you for its goal");
    expect(rowNote(blocked({ background: true }))).toContain("Needs you for");
    expect(rowNote(blocked({ questions: 1 }))).toContain("Has a question");
  });

  it("has no turn to count before the first one began", () => {
    expect(goalNote({ goal: row({ turn: 0 }) })).toBe("");
    expect(goalNote({ goal: row({ turn: 1 }) })).toBe("Goal 1 of 10");
  });
});

describe("a goal's first message, back in the box", () => {
  const prompt = (text: string) => ({
    text,
    attachments: [],
    comments: [],
    context: [{ type: "goal" as const, title: "Goal", body: "All tests pass" }],
  });

  it("has its command again, unlike another message under the goal", async () => {
    const { user } = await drawComposer([
      session("a", {
        turns: [
          turn("t1", { prompt: prompt("All tests pass"), trigger: "user" }),
          turn("t2", { prompt: prompt("Use pnpm"), trigger: "queue" }),
        ],
      }),
    ]);
    box().focus();
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("Use pnpm");
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("/goal All tests pass");
    await user.keyboard("{Enter}");
    await act(flush);
    expect(goalsSent()).toEqual([
      { goal: { text: "All tests pass", state: "active" } },
    ]);
  });
});

describe("the conversation", () => {
  it("shows no chip for the goal", () => {
    const prompt = {
      text: "All tests pass",
      attachments: [],
      comments: [],
      context: [{ type: "goal" as const, title: "Goal", body: "x" }],
    };
    const { container } = render(<Bubble label="You" prompt={prompt} />);
    expect(container.querySelector("ul")).toBeNull();
  });
});

describe("the end of a goal", () => {
  const last = (nth: number, outcome: "done" | "failed" = "done") => ({
    outcome,
    endedAt: NOW + nth * MINUTE,
    access: "edit" as const,
  });
  const titles = () =>
    told.mock.calls.map(([{ row }]) => [row.title, row.tone]);
  let end: () => void;
  const now = (change: Partial<SessionSummary>) => rowSays("b", change);

  beforeEach(async () => {
    await act(async () => {
      emit({
        kind: "all",
        summaries: [working("b", { goal: row({ turn: 1 }) })],
      });
      await flush();
    });
    end = startNotifying();
    return () => end();
  });
  /** Three turns, each with the save behind it. */
  const works = async () => {
    for (const nth of [1, 2]) {
      const goalNow = row({ turn: nth });
      await now({ phase: "committing", last: last(nth), goal: goalNow });
      await now({ phase: "running", last: last(nth), goal: goalNow });
    }
    expect(told).not.toHaveBeenCalled();
  };

  it("is told once, and none of its turns", async () => {
    await works();
    await now({ phase: "committing", last: last(3), goal: row() });
    await now({
      phase: "committing",
      last: last(3),
      goal: row({ state: "met" }),
    });
    await now({ last: last(3), goal: row({ state: "met" }) });
    await now({ last: last(3), goal: row({ state: "met" }), unread: true });
    expect(titles()).toEqual([["Goal met", "success"]]);
  });

  it("is told in place of the turn that failed", async () => {
    await works();
    await now({ phase: "committing", last: last(3, "failed"), goal: row() });
    expect(told).not.toHaveBeenCalled();
    await now({
      last: last(3, "failed"),
      goal: row({ state: "stopped", why: "failed" }),
    });
    expect(titles()).toEqual([["Goal stopped", "danger"]]);
  });

  it("asks for the user when the agent is blocked, with its reason", async () => {
    await works();
    const asks = row({
      state: "stopped",
      why: "blocked",
      asks: true,
      said: "Which `KEY`?",
    });
    await now({ phase: "committing", last: last(3), goal: asks });
    expect(told).not.toHaveBeenCalled();
    await now({ last: last(3), goal: asks });
    await now({ last: last(3), goal: asks, unread: true });
    expect(told).toHaveBeenCalledTimes(1);
    const [{ row: shown, os }] = told.mock.calls[0];
    expect(shown).toMatchObject({
      kind: "agent-needs-you",
      tone: "warning",
      subtitle: "Which KEY?",
    });
    expect(shown.title).toMatch(/^Agent needs you: ./);
    expect(os).toMatchObject({ title: shown.title, body: "Which KEY?" });
  });

  it("is told as a failure when its turn broke off", async () => {
    await works();
    const broken = { ...last(3), outcome: "interrupted" as const };
    await now({ phase: "committing", last: broken, goal: row() });
    await now({ last: broken, goal: row() });
    expect(told).not.toHaveBeenCalled();
    await now({
      last: broken,
      goal: row({ state: "stopped", why: "failed" }),
    });
    expect(titles()).toEqual([["Goal stopped", "danger"]]);
  });

  it("leaves a turn that broke off without a goal untold", async () => {
    await now({ phase: "running" });
    await now({ last: { ...last(3), outcome: "interrupted" } });
    expect(told).not.toHaveBeenCalled();
  });

  it("isn't told to the user who stopped it, but the turn that went on is", async () => {
    await works();
    await now({ phase: "committing", last: last(3), goal: row() });
    const byUser = row({ state: "stopped", why: "user" });
    await now({ last: last(3), goal: byUser });
    expect(told).not.toHaveBeenCalled();
    await now({ phase: "running", last: last(3), goal: row() });
    await now({ phase: "running", last: last(3), goal: byUser });
    await now({ last: last(4), goal: byUser });
    expect(titles()).toEqual([["Agent finished", "success"]]);
  });

  it("isn't told while it waits for what the agent left running", async () => {
    await works();
    await now({ background: true, last: last(3), goal: row() });
    expect(told).not.toHaveBeenCalled();
  });
});

describe("what a screen reader hears", () => {
  it("is each change of the goal once, and not the number of each turn", async () => {
    await drawComposer([
      session("a", {
        phase: "running",
        turns: [running("t1")],
        record: { goal: goal() },
      }),
    ]);
    render(<Announcer sessionId="a" />);
    const heard = () => screen.getAllByRole("status").at(-1)?.textContent;
    await rowSays("a", { phase: "running", goal: row({ turn: 2 }) });
    await rowSays("a", { phase: "running", goal: row() });
    await happens("a", { kind: "phaseChanged", phase: "waiting" } as never);
    await happens("a", { kind: "phaseChanged", phase: "running" } as never);
    expect(heard()).toBe("");
    await happens(
      "a",
      {
        kind: "turnEnded",
        turnId: "t1",
        outcome: "done",
        endedAt: 3000,
      } as never,
      {
        kind: "checkpointed",
        turnId: "t1",
        checkpoint: { type: "commit", hash: "h", files: 2 },
      } as never,
      {
        kind: "sessionPatched",
        patch: { goal: goal({ state: "met", turns: 3 }) },
      } as never,
    );
    await waitFor(() =>
      expect(heard()).toBe("Committed 2 files. Goal met after 3 turns."),
    );
    await becomes("a", stopped("user"));
    expect(heard()).toBe("Goal stopped.");
    // The row still says how the last one ended.
    await rowSays("a", { goal: row({ state: "stopped", turn: 10 }) });
    await becomes("a", goal({ from: 1 }));
    expect(heard()).toBe("Goal, turn 1 of 10: All tests pass");
    await becomes("a", null);
    await becomes("a", goal({ text: "All tests pass\nand more", from: 1 }));
    expect(heard()).toBe("Goal, turn 1 of 10: All tests pass …");
    expect(button("Stop goal")).toHaveAccessibleDescription(/tests pass …$/);
  });
});
