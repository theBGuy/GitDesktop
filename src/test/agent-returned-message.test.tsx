// A message that its agent never read, or that the user took back to edit it: from its card or
// its place in the conversation into the box again.
import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { say } from "@/features/agent/composer/pending";
import type {
  Item,
  PageEvent,
  Prompt,
  Question,
  Snapshot,
  Turn,
} from "@/features/agent/contract";
import { SETTLE_MS } from "@/features/agent/requests/use-card-sight";
import { openSide } from "@/features/agent/store/side";
import {
  answer,
  box,
  button,
  draftOf,
  flush,
  happens,
  noButton,
  notice,
  press as pressButton,
  sent,
  setDraft,
  unsent,
} from "./fixtures/agent/composer-harness";
import {
  queued,
  running,
  session,
  turn,
  unable,
} from "./fixtures/agent/composer-sessions";
import { attachment, comment, issueBlock } from "./fixtures/agent/sessions";
import {
  chat,
  chatBox,
  chatRow,
  drawSide,
  mainBox,
  openAll,
  resetSide,
} from "./fixtures/agent/side-harness";
import { fake } from "./fixtures/agent/store-harness";
import { NOW, summary } from "./fixtures/agent/summaries";

const size = vi.hoisted(() => ({ width: 640 }));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, size.width],
}));
vi.mock("@/lib/pulls/audit", async (original) => ({
  ...(await original<object>()),
  usePrAuditByBranch: () => new Map(),
}));

beforeEach(resetSide);

const PROMPT = {
  text: "Only the first one",
  attachments: [attachment("f1")],
  comments: [],
  context: [],
};
const steer: Item = {
  type: "steer",
  id: "t1/m1",
  prompt: PROMPT,
  state: "returned",
};
const drawn = (change: Partial<Snapshot> = {}) =>
  drawSide(
    [summary("a")],
    [session("a", { turns: [turn("t1", { items: [steer] })], ...change })],
  );
const action = () =>
  screen.queryByRole("button", { name: "Put it in the box" });
const press = async ({ user }: Awaited<ReturnType<typeof drawn>>) => {
  const button = action();
  if (!button) throw new Error("no action");
  await user.click(button);
};

it("goes into the box with its files, and what was there waits above", async () => {
  const view = await drawn();
  // It came back while the session wasn't open, so nothing gave it back.
  expect(unsent()).toEqual([]);
  setDraft("a", { text: "Something else" });
  await press(view);
  expect(box()).toHaveValue(PROMPT.text);
  expect(box()).toHaveFocus();
  expect(draftOf("a")?.attachments).toEqual(PROMPT.attachments);
  expect(unsent()).toEqual(["Something else"]);
  // It is there already.
  await press(view);
  expect(unsent()).toEqual(["Something else"]);
  expect(box()).toHaveFocus();
});

describe("more lines than the box shows", () => {
  /** jsdom lays nothing out. */
  const tall = () =>
    Object.defineProperty(box(), "scrollHeight", { value: 376 });

  it("shows where the caret is, and stays there while the user types", async () => {
    const view = await drawn();
    tall();
    expect(box().scrollTop).toBe(0);
    await press(view);
    expect(box().scrollTop).toBe(376);
    box().scrollTop = 40;
    await view.user.type(box(), "!", {
      initialSelectionStart: 4,
      initialSelectionEnd: 4,
    });
    expect(box()).toHaveValue("Only! the first one");
    await view.user.type(box(), "?");
    expect(box()).toHaveValue("Only! the first one?");
    expect(box().scrollTop).toBe(40);
  });

  it("shows where the caret is in an earlier message too", async () => {
    const { user } = await drawn();
    tall();
    await user.type(box(), "{ArrowUp}");
    expect(box().value).not.toBe("");
    expect(box().scrollTop).toBe(376);
  });

  it("isn't scrolled when it is drawn with its text", async () => {
    const height = vi.spyOn(Element.prototype, "scrollHeight", "get");
    height.mockReturnValue(376);
    // jsdom leaves the caret at the start here.
    const field = HTMLTextAreaElement.prototype;
    const caret = vi.spyOn(field, "selectionEnd", "get");
    caret.mockReturnValue("Something else".length);
    setDraft("a", { text: "Something else" });
    await drawn();
    height.mockRestore();
    caret.mockRestore();
    expect(box()).toHaveValue("Something else");
    expect(box().scrollTop).toBe(0);
  });
});

describe("one with line comments", () => {
  const withComments = (text: string) => {
    const prompt = { ...PROMPT, text, attachments: [], comments: [comment(1)] };
    return {
      prompt,
      turns: [turn("t1", { items: [{ ...steer, prompt }] })],
    };
  };

  it.each([
    ["alone", "", []],
    ["under the words that are in the box", "Fix this", ["Fix this"]],
  ])("brings them back: %s", async (_, text, above) => {
    const { prompt, turns } = withComments(text);
    const view = await drawn({ turns });
    if (text) setDraft("a", { text });
    await press(view);
    expect(draftOf("a")).toMatchObject({ text, comments: prompt.comments });
    expect(unsent()).toEqual(above);
    // The box holds it now.
    await press(view);
    expect(unsent()).toEqual(above);
  });

  it("is still offered after another message without text", async () => {
    const { turns } = withComments("");
    const other = { ...PROMPT, text: "" };
    await drawn({ turns: [...turns, turn("t2", { index: 1, prompt: other })] });
    expect(action()).not.toBeNull();
  });
});

it.each<[string, Partial<Snapshot>]>([
  ["waits in the queue", { queue: [queued("m1", PROMPT.text)] }],
  [
    "waits in the queue with other words",
    { queue: [queued("m1", "Other words")] },
  ],
  [
    "was sent since",
    {
      turns: [
        turn("t1", { items: [steer] }),
        turn("t2", { index: 1, prompt: PROMPT }),
      ],
    },
  ],
  [
    "was sent since, with what the engine tells the agent",
    {
      turns: [
        turn("t1", { items: [steer] }),
        turn("t2", {
          index: 1,
          prompt: {
            ...PROMPT,
            context: [
              { type: "digest", title: "Before", body: "What was said" },
              { type: "goal", title: "Goal", body: "Make it pass" },
            ],
          },
        }),
      ],
    },
  ],
  [
    "was read",
    { turns: [turn("t1", { items: [{ ...steer, state: "read" }] })] },
  ],
])("offers nothing for one that %s", async (_, change) => {
  await drawn(change);
  expect(action()).toBeNull();
});

describe("a flagged message that the user took back", () => {
  const WHY = "Claude's safety check flagged this, so it came back to you.";
  const EDIT = "Edit the message";
  const DIGEST = { type: "digest", title: "Before", body: "What was said" };
  const OWN: Prompt = {
    text: "Only the totals",
    attachments: [attachment("f1"), attachment("f2")],
    comments: [comment(1)],
    context: [issueBlock("#12"), DIGEST as Prompt["context"][number]],
  };
  const ASK: Question = {
    type: "question",
    id: "flag",
    turnId: "t1",
    at: 1500,
    blocking: true,
    flagged: { own: true, steers: [] },
    questions: [
      {
        id: "0",
        text: "Claude's safety check flagged this message.",
        multi: false,
        allowText: false,
        options: [
          {
            label: "Switch to Opus 5.5",
            detail:
              "Claude answers with it and stays on it until you pick another model.",
            recommended: false,
          },
          {
            label: EDIT,
            detail: "You get your words back to change them.",
            recommended: false,
          },
        ],
      },
    ],
  };
  const CLOSED: Extract<PageEvent, { kind: "requestClosed" }> = {
    kind: "requestClosed",
    requestId: ASK.id,
    by: "user",
  };
  const ended = (turnId: string): PageEvent[] => [
    {
      kind: "turnEnded",
      turnId,
      outcome: "failed",
      withheld: "flagged",
      takenBack: true,
    },
    { kind: "phaseChanged", phase: "idle" },
  ];

  /** Later in every test, since the store remembers when it filled a box. */
  let start = NOW;
  beforeEach(() => {
    start += 60_000;
    vi.useFakeTimers({ toFake: ["Date"], now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
    size.width = 640;
  });
  const later = () => vi.setSystemTime(Date.now() + SETTLE_MS + 1);

  const asked = (change: Partial<Snapshot> = {}) =>
    drawn({
      phase: "waiting",
      turns: [{ ...running("t1"), prompt: OWN }],
      requests: [ASK],
      ...change,
    });
  const key = async (init: { repeat?: boolean } = {}) => {
    fireEvent.keyDown(box(), { key: "Enter", code: "Enter", ...init });
    await act(flush);
  };
  /** Its files, as its bubble in the conversation names them. */
  const sentAlong = () =>
    screen
      .getAllByRole("list", { name: "Sent along" })
      .map((one) => one.textContent)
      .join();

  /** Picks "Edit the message" on its card, by keys alone, and its turn ends. */
  async function edited() {
    const view = await asked();
    act(() =>
      screen.getByRole("group", { name: ASK.questions[0].text }).focus(),
    );
    later();
    await view.user.keyboard("2");
    await view.user.keyboard("{Enter}");
    await answer("replyToRequest");
    await happens("a", CLOSED);
    expect(box()).toHaveValue("");
    await happens("a", ...ended("t1"));
    return view;
  }

  it("comes from its card into the box, which has focus and says why", async () => {
    await edited();
    expect(sent("replyToRequest")).toEqual([
      [
        "a",
        ASK.id,
        { type: "answer", answers: [{ questionId: "0", labels: [EDIT] }] },
      ],
    ]);
    expect(box()).toHaveFocus();
    expect(box()).toHaveValue(OWN.text);
    expect([box().selectionStart, box().selectionEnd]).toEqual([
      OWN.text.length,
      OWN.text.length,
    ]);
    expect(notice()).toContain(WHY);
    expect(unsent()).toEqual([]);
  });

  it("isn't sent again by a held key, nor by a press that was on its way", async () => {
    const { user } = await edited();
    const goesNowhere = async (press: () => unknown) => {
      await press();
      await act(flush);
      expect(sent("sendToSession")).toEqual([]);
    };
    await goesNowhere(() => key({ repeat: true }));
    await goesNowhere(() => key());
    await goesNowhere(() => user.keyboard("{Control>}{Enter}{/Control}"));
    await goesNowhere(() => fireEvent.click(button("Send")));
    expect(box()).toHaveValue(OWN.text);
    expect(notice()).toContain(WHY);
    later();
    // Still the same key, however long it is held.
    await goesNowhere(() => key({ repeat: true }));
    await key();
    expect(sent("sendToSession")).toMatchObject([
      ["a", { text: OWN.text }, "auto", expect.any(String)],
    ]);
  });

  it("goes at once when the user has changed it", async () => {
    await edited();
    fireEvent.change(box(), { target: { value: "Only the averages" } });
    await key();
    expect(sent("sendToSession")).toMatchObject([
      ["a", { text: "Only the averages" }, "auto", expect.any(String)],
    ]);
  });

  it("takes no focus from where the user is by then, and shows its end", async () => {
    await asked({ requests: [] });
    Object.defineProperty(box(), "scrollHeight", { value: 376 });
    const elsewhere = button("Attach files");
    act(() => elsewhere.focus());
    await happens("a", ...ended("t1"));
    expect(box()).toHaveValue(OWN.text);
    expect(box().scrollTop).toBe(376);
    expect(elsewhere).toHaveFocus();
  });

  it("goes out as it was changed, and the conversation keeps the file", async () => {
    const { user } = await edited();
    later();
    const before = [...fake.log];
    await pressButton(user, "Remove f1.png");
    expect(fake.log).toEqual(before);
    expect(sentAlong()).toContain("f1.png");
    fireEvent.change(box(), { target: { value: "Only the averages" } });
    await key();
    expect(sent("sendToSession")).toEqual([
      [
        "a",
        {
          text: "Only the averages",
          attachments: [OWN.attachments[1]],
          comments: OWN.comments,
          context: [OWN.context[0]],
        },
        "auto",
        expect.any(String),
      ],
    ]);
  });

  it("brings a file again that was removed from the box", async () => {
    const view = await edited();
    later();
    await pressButton(view.user, "Remove f1.png");
    expect(draftOf("a").attachments).toEqual([OWN.attachments[1]]);
    await press(view);
    expect(draftOf("a").attachments).toEqual(OWN.attachments);
  });

  it("says why until the first character is typed", async () => {
    const { user } = await edited();
    await user.type(box(), "!");
    expect(box()).toHaveValue(`${OWN.text}!`);
    expect(notice()).not.toContain(WHY);
  });

  describe("under an earlier message that the user went up to", () => {
    const EARLIER = "Count the pineapples";
    const wentUp = async () => {
      const view = await asked({
        requests: [],
        turns: [
          turn("t0", { prompt: { ...PROMPT, text: EARLIER } }),
          { ...running("t1"), index: 1, prompt: OWN },
        ],
      });
      await happens("a", ...ended("t1"));
      await view.user.type(box(), "{ArrowUp}{ArrowUp}");
      expect(box()).toHaveValue(EARLIER);
      return view;
    };

    it("shows again when it is asked for in the conversation", async () => {
      const view = await wentUp();
      await press(view);
      expect(box()).toHaveValue(OWN.text);
      expect(box()).toHaveFocus();
      expect(unsent()).toEqual([]);
    });

    it("holds back no press that is meant for the earlier one", async () => {
      await wentUp();
      await key();
      expect(sent("sendToSession")).toMatchObject([
        ["a", { text: EARLIER }, "auto", expect.any(String)],
      ]);
    });

    it("is the same message one step up, which goes once and leaves no copy", async () => {
      const { user } = await edited();
      await user.type(box(), "{ArrowUp}");
      expect(box()).toHaveValue(OWN.text);
      await key();
      expect(sent("sendToSession")).toEqual([]);
      later();
      await key();
      expect(sent("sendToSession")).toMatchObject([
        ["a", { text: OWN.text }, "auto", expect.any(String)],
      ]);
      expect(unsent()).toEqual([]);
    });
  });

  it("says why until the box shows another message", async () => {
    const { user } = await asked({
      requests: [],
      turns: [
        turn("t0", { prompt: { ...PROMPT, text: "Count the pineapples" } }),
        { ...running("t1"), index: 1, prompt: OWN },
      ],
    });
    await happens("a", ...ended("t1"));
    await user.type(box(), "{ArrowUp}");
    expect(box()).toHaveValue(OWN.text);
    expect(notice()).toContain(WHY);
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("Count the pineapples");
    expect(notice()).not.toContain(WHY);
  });

  it("leaves a line about something else when an earlier message is shown", async () => {
    const { user } = await asked({
      requests: [],
      phase: "idle",
      turns: [turn("t1", { prompt: OWN })],
    });
    act(() => say("a", "About the files."));
    await user.type(box(), "{ArrowUp}");
    expect(box()).toHaveValue(OWN.text);
    expect(notice()).toContain("About the files.");
  });

  it("waits above a box with words in it, and can only be edited", async () => {
    await asked({ requests: [] });
    setDraft("a", { text: "Something else" });
    await happens("a", ...ended("t1"));
    expect(box()).toHaveValue("Something else");
    expect(unsent()).toEqual([OWN.text]);
    const row = within(
      screen.getByRole("list", { name: "Not sent" }),
    ).getByRole("listitem");
    expect(row).toHaveTextContent(WHY);
    expect(within(row).queryByRole("button", { name: /Send/ })).toBeNull();
  });

  it("comes back into the box of its own side chat", async () => {
    size.width = 1200;
    await drawSide(
      [summary("a"), chatRow("c", "a")],
      [
        session("a"),
        chat("c", {
          phase: "running",
          turns: [{ ...running("c-t1"), access: "plan", prompt: OWN }],
        }),
      ],
    );
    await act(async () => {
      openSide("a", "c");
      await flush();
    });
    await openAll();
    await happens("c", ...ended("c-t1"));
    expect(chatBox()).toHaveValue(OWN.text);
    expect(mainBox()).toHaveValue("");
    expect(draftOf("a")).toBeUndefined();
  });

  describe("in the conversation", () => {
    const back = (prompt: Prompt, change: Partial<Turn> = {}) =>
      turn("t1", {
        prompt,
        outcome: "failed",
        withheld: "flagged",
        takenBack: true,
        ...change,
      });
    const words = (text: string): Prompt => ({ ...PROMPT, text });
    const steered: Item = { ...steer, state: "takenBack" };
    const GOAL: Prompt = {
      ...words("ship it"),
      context: [{ type: "goal", title: "Goal", body: "ship it" }],
    };

    it.each<[string, Turn, string]>([
      ["the turn's own", back(OWN), OWN.text],
      ["one that set a goal", back(GOAL), "/goal ship it"],
      [
        "one that was read on the way",
        turn("t1", { items: [steered] }),
        PROMPT.text,
      ],
    ])("goes into the box on a press: %s", async (_, one, text) => {
      const view = await drawn({ turns: [one] });
      expect([box().value, unsent()]).toEqual(["", []]);
      setDraft("a", { text: "Something else" });
      await press(view);
      expect(box()).toHaveValue(text);
      expect(box()).toHaveFocus();
      expect(unsent()).toEqual(["Something else"]);
      await press(view);
      expect(box()).toHaveValue(text);
      expect(box()).toHaveFocus();
      expect(unsent()).toEqual(["Something else"]);
    });

    const since = (prompt: Prompt) => turn("t2", { index: 1, prompt });
    it.each<[string, Partial<Snapshot>]>([
      ["is kept", { record: session("a", { record: { kept: true } }).record }],
      ["is open in another window", { heldElsewhere: true }],
      ["sent it since", { turns: [back(OWN), since(OWN)] }],
      ["set the same goal since", { turns: [back(GOAL), since(GOAL)] }],
      [
        "has the same message in the queue",
        {
          turns: [turn("t1", { items: [steered] })],
          queue: [{ ...queued("m1"), prompt: PROMPT }],
        },
      ],
      [
        "sent it since, with what the engine tells the agent",
        {
          turns: [
            back({ ...OWN, context: [OWN.context[0]] }),
            since({
              ...OWN,
              context: [
                ...OWN.context,
                { type: "goal", title: "Goal", body: "Make it pass" },
              ],
            }),
          ],
        },
      ],
      [
        "ended the turn without giving it back",
        { turns: [back(OWN, { takenBack: undefined })] },
      ],
      [
        "had no words of the user's in that turn",
        { turns: [back({ ...words(""), attachments: [], context: [] })] },
      ],
      [
        "had only the engine's words in that turn",
        {
          turns: [
            back({
              ...words(""),
              attachments: [],
              context: OWN.context.slice(1),
            }),
          ],
        },
      ],
    ])("isn't offered once its session %s", async (_, change) => {
      await drawn({ turns: [back(OWN)], ...change });
      // Its bubble is there.
      screen.getAllByText("You");
      expect(action()).toBeNull();
    });

    it.each<[string, Partial<Snapshot>]>([
      [
        "a goal when its words alone were sent since",
        { turns: [back(GOAL), since(words("ship it"))] },
      ],
      [
        "words when a goal of the same words was set since",
        { turns: [back(words("ship it")), since(GOAL)] },
      ],
      [
        "one that was read when a rewritten copy waits in the queue",
        {
          turns: [turn("t1", { items: [steered] })],
          queue: [queued("m1", "Other words")],
        },
      ],
    ])("is still offered for %s", async (_, change) => {
      await drawn(change);
      expect(action()).not.toBeNull();
    });
  });

  describe("while its question is open", () => {
    const queue = [queued("one"), queued("two")];
    const ordinary: Question = { ...ASK, id: "other", flagged: undefined };

    /** Presses it. What reaches the engine is the same in every state. */
    const sends = async (
      { user }: Awaited<ReturnType<typeof asked>>,
      label: string,
    ) => {
      const before = sent("changeQueue");
      await pressButton(user, label);
      const op = ["a", { op: "sendNow", id: "two" }];
      expect(sent("changeQueue")).toEqual([...before, op]);
      await answer("changeQueue");
    };

    it("sends a queued message next, and into the turn again after it", async () => {
      const view = await asked({ queue });
      await sends(view, "Send next: Message two");
      expect(noButton(/^Send now/)).toBe(true);
      await happens("a", CLOSED);
      await sends(view, "Send now: Message two");
      await happens("a", { kind: "requestOpened", request: ordinary });
      await sends(view, "Send now: Message two");
    });

    it("sends it next until the turn ends, once the message is taken back", async () => {
      const view = await asked({ queue });
      await happens("a", {
        ...CLOSED,
        reply: {
          type: "answer",
          answers: [{ questionId: "0", labels: [EDIT] }],
        },
      });
      await sends(view, "Send next: Message two");
      expect(noButton(/^Send now/)).toBe(true);
      await happens("a", ended("t1")[0], {
        kind: "turnStarted",
        turn: { ...running("t2"), index: 1 },
      });
      await sends(view, "Send now: Message two");
    });

    it("takes the files of the next message's agent, not the asking one's", async () => {
      fake.answers.agentCapabilities = unable(["attachments"]);
      const held = () =>
        button("Attach files").getAttribute("aria-disabled") === "true";
      const { record } = session("a", { record: { agent: "codex" } });
      await asked({ record });
      expect(held()).toBe(true);
      await happens("a", CLOSED);
      expect(held()).toBe(false);
      await happens("a", { kind: "requestOpened", request: ordinary });
      expect(held()).toBe(false);
    });
  });
});
