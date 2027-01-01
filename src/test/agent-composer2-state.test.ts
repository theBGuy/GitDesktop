import { describe, expect, it } from "vitest";
import { isSameForComposer } from "@/features/agent/composer/session";
import {
  type ComposerInput,
  type ComposerStateName,
  type ComposerView,
  composerState,
} from "@/features/agent/composer/state";
import type { PageEvent, Question, Snapshot } from "@/features/agent/contract";
import { applyEvent } from "@/features/agent/reducer";
import {
  able,
  approval,
  oneShot,
  plan,
  planSession,
  question,
  queued,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { summary } from "./fixtures/agent/summaries";

const view = (
  open: Snapshot | undefined,
  change: Partial<ComposerInput> = {},
): ComposerView =>
  composerState({
    sessionId: "a",
    session: open,
    summary: undefined,
    hasContent: true,
    hasText: true,
    editing: false,
    wantsFolder: false,
    recalling: false,
    ...change,
  });
const EMPTY = { hasContent: false, hasText: false };

const busy = session("a", { phase: "running", turns: [running("t1")] });
const asked = { ...busy, phase: "waiting" as const, requests: [approval()] };

/** The keys as "Enter with text / Mod+Enter with text", what the button says, and
 *  whether Up walks back. */
const STATES: Record<
  ComposerStateName,
  { open?: Snapshot; change?: Partial<ComposerInput>; does: string }
> = {
  heldElsewhere: {
    open: session("a", { heldElsewhere: true }),
    does: "nothing / nothing, no button, locked",
  },
  kept: {
    open: session("a", { record: { kept: true } }),
    does: "nothing / nothing, no button, locked",
  },
  cutOff: {
    open: session("a"),
    change: { cutOff: true },
    does: "nothing / nothing, no button, locked",
  },
  new: { change: { sessionId: null }, does: "start / start, Start" },
  opening: { does: "nothing / nothing, no button" },
  editingQueued: {
    open: { ...busy, queue: [queued("q")] },
    change: { editing: true },
    does: "save / save, Save",
  },
  approval: {
    open: asked,
    change: { meant: "ask-1" },
    does: "decline / decline, Decline, recalls",
  },
  question: {
    open: { ...asked, requests: [question()] },
    change: { meant: "ask-2" },
    does: "answer / answer, Send answer, recalls",
  },
  runningSteer: { open: busy, does: "steer / queue, Steer, recalls" },
  runningQueue: {
    open: { ...busy, capabilities: oneShot },
    does: "queue / queue, Queue, recalls",
  },
  stopping: {
    open: { ...busy, phase: "stopping" },
    does: "send / send, Send, recalls",
  },
  pausedQueue: {
    open: session("a", { queue: [queued("q")], paused: "limit" }),
    does: "send / send, Send, recalls",
  },
  interrupted: {
    open: session("a", { turns: [turn("t1", { outcome: "interrupted" })] }),
    does: "send / send, Send, recalls",
  },
  idle: { open: session("a"), does: "send / send, Send, recalls" },
};

const inWords = (one: ComposerView) =>
  [
    `${one.enter ?? "nothing"} / ${one.modEnter ?? "nothing"}`,
    one.primary?.label ?? "no button",
    one.locked && "locked",
    one.recalls && "recalls",
  ]
    .filter(Boolean)
    .join(", ");

describe("the composer's state", () => {
  const names = Object.keys(STATES) as ComposerStateName[];

  it.each(names)("%s: what the keys and the button do", (name) => {
    const { open, change, does } = STATES[name];
    const one = view(open, change);
    expect([one.name, inWords(one)]).toEqual([name, does]);
  });

  it.each(names)("%s: an empty box sends nothing", (name) => {
    const { open, change } = STATES[name];
    const one = view(open, { ...change, ...EMPTY });
    expect([one.enter, one.modEnter]).toEqual([null, null]);
  });

  it.each(names)("%s: Escape never stops the run", (name) => {
    const { open, change } = STATES[name];
    const [idle, recalling] = [false, true].map(
      (one) => view(open, { ...change, recalling: one }).escape,
    );
    expect(idle).toBe(name === "editingQueued" ? "leaveEditing" : null);
    if (STATES[name].does.includes("recalls"))
      expect(recalling).toBe("leaveRecall");
  });

  it.each<[string, ComposerStateName, ComposerView]>([
    [
      "another window before kept",
      "heldElsewhere",
      view(session("a", { heldElsewhere: true, record: { kept: true } })),
    ],
    [
      "kept before a request",
      "kept",
      view({
        ...session("a", { record: { kept: true } }),
        requests: [approval()],
      }),
    ],
    ["a request before the run", "approval", view(asked, EMPTY)],
    [
      "a queued message in the box before a request",
      "editingQueued",
      view(asked, { editing: true }),
    ],
    [
      "a queued message in the box before the run",
      "editingQueued",
      view(busy, { editing: true }),
    ],
    [
      "no request while nobody said which of several",
      "runningSteer",
      view({ ...asked, requests: [question(), approval()] }, EMPTY),
    ],
    [
      "the one of several that was picked",
      "approval",
      view(
        { ...asked, requests: [question(), approval()] },
        { ...EMPTY, aim: { request: "ask-1" } },
      ),
    ],
  ])("%s", (_, name, one) => {
    expect(one.name).toBe(name);
  });

  it("knows a held or kept session before it is open", () => {
    const at = (change: object) =>
      view(undefined, { summary: summary("a", change) }).name;
    expect([at({ heldElsewhere: true }), at({ kept: true }), at({})]).toEqual([
      "heldElsewhere",
      "kept",
      "opening",
    ]);
  });

  it.each<[string, Snapshot, ComposerStateName]>([
    [
      "an approval that takes no reason",
      { ...asked, requests: [approval({ takesFeedback: false })] },
      "runningSteer",
    ],
    [
      "an agent that takes no reason",
      { ...asked, capabilities: able({ declineFeedback: false }) },
      "runningSteer",
    ],
    [
      "a question in two parts",
      { ...asked, requests: [question("q1", "q2")] },
      "runningSteer",
    ],
    [
      "two questions at once",
      { ...asked, requests: [question(), { ...question(), id: "ask-3" }] },
      "runningSteer",
    ],
    [
      "committing, though the agent can be steered",
      { ...busy, phase: "committing" },
      "runningQueue",
    ],
    [
      "a queue that isn't paused",
      session("a", { queue: [queued("q")] }),
      "idle",
    ],
    [
      "an interrupted turn the user went back past",
      session("a", {
        turns: [
          turn("t1"),
          turn("t2", { outcome: "interrupted", hidden: true }),
        ],
      }),
      "idle",
    ],
  ])("%s keeps the run's own state", (_, open, name) => {
    expect(view(open).name).toBe(name);
    expect(view(open, EMPTY).name).toBe(name);
  });

  it.each<[string, Snapshot, string | null | undefined, string]>([
    ["a message stays one", asked, null, "steer, "],
    ["text from elsewhere is a message", asked, undefined, "steer, "],
    [
      "an answer stays with its question when an approval opens",
      { ...asked, requests: [question(), approval()] },
      "ask-2",
      "answer, ",
    ],
    [
      "an answer stays with its question when another opens",
      { ...asked, requests: [question(), { ...question(), id: "ask-3" }] },
      "ask-2",
      "answer, ",
    ],
    ["a request that is gone holds it", asked, "ask-0", "steer, orphaned"],
    [
      "so does one that takes no answer any more",
      { ...asked, capabilities: able({ declineFeedback: false }) },
      "ask-1",
      "steer, orphaned",
    ],
  ])("text keeps its meaning: %s", (_, open, meant, does) => {
    const one = view(open, { meant });
    expect(`${one.enter}, ${one.orphaned ? "orphaned" : ""}`).toBe(does);
  });

  describe("with another agent picked", () => {
    const next = (open: Snapshot): Snapshot => ({
      ...open,
      record: { ...open.record, agent: "codex" },
    });
    const WAITS = "Goes to Codex when Claude has finished…";

    it("queues for it, and still steers the one that works by a pick", () => {
      const one = view(next(busy));
      expect([one.name, inWords(one)]).toEqual([
        "runningQueue",
        "queue / queue, Queue, recalls",
      ]);
      expect(one.second).toEqual({
        label: "Steer Claude now",
        action: "steer",
      });
      expect(one.placeholder).toBe(WAITS);
    });

    it.each<[string, Snapshot]>([
      ["one that can't be steered", { ...busy, capabilities: oneShot }],
      ["one that saves its changes", { ...busy, phase: "committing" }],
      ["one that still starts", { ...busy, phase: "starting" }],
    ])("offers no steering of %s", (_, open) => {
      const one = view(next(open));
      expect([one.enter, one.second, one.placeholder]).toEqual([
        "queue",
        null,
        WAITS,
      ]);
    });

    it("steers again once the picked one works, or is the same", () => {
      const both = [turn("t1"), { ...running("t2"), agent: "codex" as const }];
      for (const open of [next({ ...busy, turns: both }), busy])
        expect(view(open)).toMatchObject({
          name: "runningSteer",
          second: { action: "queue" },
        });
    });

    it("answers the one that asked", () => {
      const own = (open: Snapshot, change = {}) =>
        view(next(open), { ...EMPTY, ...change }).placeholder;
      expect(own(asked)).toMatch(/to answer Claude…$/);
      const later = { ...question(), turnId: "t2" };
      const open: Snapshot = {
        ...asked,
        turns: [turn("t1", { agent: "copilot" }), running("t2")],
        requests: [approval(), later],
      };
      expect(own(open)).toMatch(/to answer Copilot, or type a message…$/);
      expect(own(open, { aim: { request: later.id } })).toMatch(
        /to answer Claude…$/,
      );
    });
  });

  describe("while the user is asked about a flagged message", () => {
    const ask: Question = {
      ...question(),
      flagged: { own: true, steers: [] },
      questions: [
        {
          id: "0",
          text: "Claude's safety check flagged this message.",
          multi: false,
          allowText: false,
          options: [{ label: "Edit the message", recommended: false }],
        },
      ],
    };
    const open = (request: Question): Snapshot => ({
      ...busy,
      phase: "waiting",
      requests: [request],
    });
    const other = (one: Snapshot): Snapshot => ({
      ...one,
      record: { ...one.record, agent: "codex" },
    });
    const plain: Question = { ...ask, flagged: undefined };

    it.each<[string, Partial<ComposerInput>]>([
      ["asked", {}],
      ["answered here, and not closed yet", { answered: [ask.id] }],
    ])("queues a message: %s", (_, change) => {
      const one = view(open(ask), change);
      expect([one.name, inWords(one), one.second]).toEqual([
        "runningQueue",
        "queue / queue, Queue, recalls",
        null,
      ]);
    });

    it("queues a message until the turn ends, once the user takes theirs back", () => {
      expect(view({ ...busy, takingBack: "t1" })).toMatchObject({
        name: "runningQueue",
        enter: "queue",
        second: null,
      });
    });

    it("steers beside another question, and once this one is closed", () => {
      for (const one of [open(plain), busy])
        expect(view(one)).toMatchObject({
          name: "runningSteer",
          enter: "steer",
        });
    });

    it("offers no way around another agent that is picked", () => {
      expect(view(other(open(ask))).second).toBeNull();
      for (const one of [open(plain), busy])
        expect(view(other(one)).second?.label).toBe("Steer Claude now");
    });
  });

  it("names nobody once the turn of a question is over", () => {
    const open = { ...question(), blocking: false };
    const parts = { ...question("q1", "q2"), blocking: false };
    const over = session("a", { requests: [open] });
    const says = (one: Snapshot) => view(one, EMPTY).placeholder;
    expect([
      says(over),
      says({ ...over, requests: [parts] }),
      says({ ...busy, requests: [open] }),
      says({ ...over, requests: [question()] }),
    ]).toEqual([
      "Type your own answer, or Shift+Tab to go to the question…",
      "Shift+Tab to go to the question, or type a message…",
      "Type your own answer, or Shift+Tab to answer Claude…",
      "Type your own answer, or Shift+Tab to answer Claude…",
    ]);
  });

  it("never takes a queued message in the box for an answer", () => {
    const one = view(asked, { ...EMPTY, editing: true });
    expect(one.answers).toBeNull();
  });

  it("shows an interrupted turn beside a paused queue", () => {
    const one = view(
      session("a", {
        turns: [turn("t1", { outcome: "interrupted" })],
        queue: [queued("q")],
        paused: "restart",
      }),
    );
    expect([one.name, one.interrupted]).toEqual(["pausedQueue", true]);
  });

  it("offers an answer button once the box holds something, a file included", () => {
    const [empty, file] = [EMPTY, { hasText: false }].map((change) =>
      view(asked, change),
    );
    expect([empty.primary, empty.enter, empty.answers]).toEqual([
      null,
      null,
      "ask-1",
    ]);
    expect([file.primary?.label, file.enter]).toEqual(["Decline", "decline"]);
  });

  it("takes nothing for a request that was answered already", () => {
    const answered = ["ask-1"];
    expect(view(asked, { ...EMPTY, answered })).toMatchObject({
      name: "runningSteer",
      answers: null,
      placeholder: "Steer it now, or queue this for the next turn…",
    });
    expect(view(asked, { meant: "ask-1", answered }).orphaned).toBe(true);
    const both = { ...asked, requests: [question(), approval()] };
    expect(view(both, { ...EMPTY, answered }).answers).toBe("ask-2");
  });

  it("gives the session a folder first when its level went to Edit", () => {
    const one = view(planSession("a"), { wantsFolder: true });
    expect([one.enter, one.primary?.label]).toEqual([
      "editAndSend",
      "Start editing and send",
    ]);
    expect(
      view({ ...planSession("a"), phase: "running" }, { wantsFolder: true })
        .enter,
    ).toBe("steer");
  });

  it("shows Stop while something runs, and holds it while that ends", () => {
    const stop = (open: Snapshot, background = false) =>
      view(open, { summary: summary("a", { background }) }).stop;
    expect([
      stop(busy),
      stop({ ...busy, phase: "stopping" }),
      stop({ ...busy, phase: "committing" }),
      stop(session("a")),
      stop(session("a"), true),
    ]).toEqual(["ready", "held", "none", "none", "ready"]);
  });
});

describe("/side", () => {
  const side = { command: "side" as const };

  it.each<[string, Snapshot, Partial<ComposerInput>]>([
    ["while nothing runs", session("a"), {}],
    ["while it works", busy, {}],
    ["while an approval is open", asked, { meant: "ask-1" }],
    [
      "while a question is open",
      { ...asked, requests: [question("q1")] },
      { meant: "ask-2" },
    ],
    ["with a request that closed", busy, { meant: "ask-1" }],
    ["at a move to Edit", planSession("a"), { wantsFolder: true }],
  ])("asks %s, and answers nothing", (_, open, change) => {
    const one = view(open, { ...change, ...side });
    expect(one).toMatchObject({
      primary: { label: "Ask", action: "side" },
      second: null,
      enter: "side",
      modEnter: "side",
      answers: null,
      about: null,
      orphaned: false,
    });
  });

  it("does nothing where nothing can be written, nor in a queued message", () => {
    expect(
      view(session("a", { record: { kept: true } }), side).primary,
    ).toBeNull();
    expect(view(session("a"), { ...side, editing: true }).enter).toBe("save");
  });
});

describe("what draws the composer again", () => {
  const open = session("a", { phase: "running", turns: [running("t1")] });
  const item = (one: object) =>
    ({ kind: "itemUpserted", turnId: "t1", item: one }) as PageEvent;

  it.each<[string, PageEvent, boolean]>([
    ["a step of the conversation", item({ type: "text", id: "x" }), false],
    ["a plan that is ready", item(plan("ready")), true],
    ["another phase", { kind: "phaseChanged", phase: "idle" }, true],
    ["a queued message", { kind: "queueChanged", queue: [queued("q")] }, true],
    ["a request", { kind: "requestOpened", request: approval() }, true],
    [
      "a change that waits for the next turn",
      { kind: "nextTurnChanged", nextTurn: ["permission"] },
      true,
    ],
    [
      "the turn's end",
      { kind: "turnEnded", turnId: "t1", outcome: "interrupted" } as PageEvent,
      true,
    ],
  ])("%s", (_, event, draws) => {
    const next = applyEvent(open, event);
    expect(next).not.toBe(open);
    expect(isSameForComposer(open, next)).toBe(!draws);
  });
});
