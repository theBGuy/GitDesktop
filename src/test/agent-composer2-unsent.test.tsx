// One rule: the box's text changes only by the user's own act. What the app has to give
// back waits above it, but for a flagged message that the user chose to edit
// (agent-returned-message.test.tsx).
import "./fixtures/agent/composer-mocks";
import {
  act,
  cleanup,
  fireEvent,
  screen,
  within,
} from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueOp, Reply, Snapshot } from "@/features/agent/contract";
import {
  type DraftPatch,
  newDraftKey,
  type UnsentWhy,
  useAgentStore,
} from "@/features/agent/store";
import { createDraftStorage, EMPTY_DRAFT } from "@/features/agent/store/drafts";
import { returnDraft } from "@/features/agent/store/index";
import { useUiStore } from "@/lib/stores/ui";
import {
  answer,
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  happens,
  NEW,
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
} from "./fixtures/agent/composer-harness";
import {
  approval,
  COMMENTS,
  ISSUE,
  planSession,
  question,
  queued,
  running,
  session,
  turn,
  unable,
} from "./fixtures/agent/composer-sessions";
import { attachment } from "./fixtures/agent/sessions";
import { fake } from "./fixtures/agent/store-harness";
import { OTHER_REPO } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const busy = (change: Parameters<typeof session>[1] = {}) =>
  session("a", {
    phase: "running",
    turns: [turn("t0"), running("t1")],
    ...change,
  });
const asked = (change: Parameters<typeof session>[1] = {}) =>
  busy({ phase: "waiting", requests: [approval()], ...change });
const QUEUE = [queued("one"), queued("two")];
const opens = (request: ReturnType<typeof approval | typeof question>) =>
  happens(
    "a",
    { kind: "requestOpened", request },
    { kind: "phaseChanged", phase: "waiting" },
  );
const queueIs = (...ids: string[]) =>
  happens("a", { kind: "queueChanged", queue: ids.map((id) => queued(id)) });
const messages = () =>
  sent("sendToSession").map(([, prompt, how]) => [
    (prompt as { text: string }).text,
    how,
  ]);
const ops = () => sent("changeQueue").map(([, op]) => op);

const blank = { attachments: [], comments: [], context: [] };
/** Puts a text above the box as a failed send would. */
const giveBack = (
  key: string,
  text: string,
  { why = "failed", ...content }: DraftPatch & { why?: UnsentWhy } = {},
) =>
  act(() =>
    returnDraft(key, { id: "staged", ...blank, ...content, text }, { why }),
  );
const row = (text: string) => button(`Edit: ${text}`).closest("li");

describe("what a press sends", () => {
  /** Everything a user could have meant by a call, in words. */
  function wordsOf(name: string, args: unknown[]): string | null {
    switch (name) {
      case "sendToSession":
        return (args[1] as { text: string }).text;
      case "createSession":
        return (args[0] as { prompt: { text: string } }).prompt.text;
      case "replyToRequest": {
        const reply = args[2] as Reply;
        if (reply.type === "decline") return reply.feedback ?? "";
        return reply.type === "answer" ? (reply.answers[0].text ?? "") : null;
      }
      case "changeQueue": {
        const op = args[1] as QueueOp;
        return op.op === "edit" ? op.prompt.text : null;
      }
      default:
        return null;
    }
  }
  const said = () =>
    fake.calls
      .map(({ name, args }) => wordsOf(name, args))
      .filter((one) => one !== null);

  const inBox = (name: string) => screen.queryByRole("button", { name });
  const SENDS =
    /^(Send|Steer|Queue|Save|Close|Decline|Send answer|Start|Start editing and send|Set aside)$/;
  const key = (name: string) => {
    fireEvent.keyDown(box(), { key: name });
  };
  const PRESSES: Record<string, (user: UserEvent) => Promise<void> | void> = {
    Enter: () => key("Enter"),
    "Ctrl+Enter": (user) => user.type(box(), "{Control>}{Enter}{/Control}"),
    "two quick Enters": () => {
      key("Enter");
      key("Enter");
    },
    Escape: () => key("Escape"),
    Up: () => key("ArrowUp"),
    Down: () => key("ArrowDown"),
    "the button": async (user) => {
      const [send] = screen.queryAllByRole("button", { name: SENDS });
      if (send) await user.click(send);
    },
    "a double click on it": async (user) => {
      const [send] = screen.queryAllByRole("button", { name: SENDS });
      if (send) await user.dblClick(send);
    },
    "Queue for the next turn": async (user) => {
      if (inBox("Other ways to send"))
        await pickIn(user, "Other ways to send", /^Queue for the next turn/);
    },
  };

  type Arrange = (user: UserEvent) => Promise<void>;
  const edits: Arrange = async (user) => {
    setDraft("a", { text: "Parked" });
    await press(user, "Edit: Message two");
    await user.type(box(), "!");
  };
  const STATES: Record<string, [Snapshot | null, Arrange?]> = {
    idle: [session("a")],
    running: [busy()],
    "running, no steer": [busy({ capabilities: unable(["steer"]) })],
    stopping: [busy({ phase: "stopping" })],
    interrupted: [
      session("a", { turns: [turn("t1", { outcome: "interrupted" })] }),
    ],
    paused: [session("a", { queue: QUEUE, paused: "failed" })],
    approval: [asked()],
    question: [asked({ requests: [question()] })],
    "an answered request": [
      asked(),
      async (user) => void (await user.type(box(), "No{Enter}")),
    ],
    "a request that closed": [
      asked(),
      async (user) => {
        await user.type(box(), "No");
        await happens(
          "a",
          { kind: "requestClosed", requestId: "ask-1", by: "agent" },
          { kind: "phaseChanged", phase: "running" },
        );
      },
    ],
    "Edit picked": [
      planSession("a"),
      async () => setDraft("a", { start: { access: "edit" } }),
    ],
    "an earlier prompt": [
      busy(),
      async (user) => {
        setDraft("a", { text: "Parked" });
        await user.type(box(), "{ArrowUp}");
      },
    ],
    "a changed earlier prompt": [
      busy(),
      async (user) => {
        setDraft("a", { text: "Parked" });
        await user.type(box(), "{ArrowUp}!");
      },
    ],
    "a queued message": [busy({ queue: QUEUE }), edits],
    "a queued message that left": [
      busy({ queue: QUEUE }),
      async (user) => {
        await edits(user);
        await queueIs("one");
      },
    ],
    "a queued message being saved": [
      busy({ queue: QUEUE }),
      async (user) => {
        await edits(user);
        await user.type(box(), "{Enter}");
      },
    ],
    "a new session": [null],
  };

  /** What they hold was for something that is gone. */
  const NEVER_SENDS = ["a queued message that left", "a request that closed"];

  /** A failure matters to the ways that send. */
  const WALK = Object.keys(PRESSES).flatMap((way) =>
    ["Enter", "a double click on it"].includes(way)
      ? [
          { way, works: true },
          { way, works: false },
        ]
      : [{ way, works: true }],
  );

  /** Answers all that waits, the moves of the access included. */
  const settleAll = (works: boolean) =>
    act(async () => {
      for (let i = 0; i < fake.calls.length; i++) {
        const one = fake.calls[i];
        if (works)
          await one.resolve(one.name === "createSession" ? "a" : "sent");
        else await one.reject();
      }
      await flush();
    });

  it.each(Object.keys(STATES))(
    "%s: only what was in the box when it began",
    { timeout: 240_000 },
    async (state) => {
      const [open, arrange] = STATES[state];
      const at = open ? "a" : NEW;
      const seen: string[] = [];
      let drawn: { user: UserEvent } | undefined;
      for (const { way, works } of WALK) {
        // One that was only opened is still the same after a press.
        if (!drawn || arrange || !open) {
          cleanup();
          await resetComposer();
          drawn = await drawComposer(open ? [open] : []);
        }
        const { user } = drawn;
        act(() => useAgentStore.setState({ drafts: {}, answered: {} }));
        giveBack(at, "Row one");
        giveBack(at, "Row two");
        await arrange?.(user);
        if (!box().value)
          fireEvent.change(box(), { target: { value: "Typed" } });
        // Twice: the second press begins with what the first and its answer left.
        for (const round of ["first", "second"]) {
          const before = said().length;
          const { value } = box();
          await PRESSES[way](user);
          await settleAll(works);
          const all = said().slice(before);
          seen.push(...all);
          // One press sends one message at most.
          expect([way, works, round, all]).toEqual([
            way,
            works,
            round,
            all.length === 0 ? [] : [value],
          ]);
        }
        expect(draftOf(at).unsent?.map(({ text }) => text)).toEqual(
          expect.arrayContaining(
            way === "Up" ? ["Row one"] : ["Row one", "Row two"],
          ),
        );
      }
      // The walk did send things.
      expect(seen.length > 0).toBe(!NEVER_SENDS.includes(state));
    },
  );
});

describe("a message that its agent never read", () => {
  it.each([
    ["unread", "claude", "Claude didn't read this, so it came back to you."],
    ["stopped", "codex", "Codex was stopped, so this wasn't sent."],
    [
      "unread",
      "unknown",
      "The agent didn't read this, so it came back to you.",
    ],
  ] as const)("says why it came back (%s, %s)", async (why, agent, note) => {
    await drawComposer([busy()]);
    act(() =>
      useAgentStore.setState({
        drafts: {
          a: {
            ...EMPTY_DRAFT,
            id: "d0",
            unsent: [
              {
                ...EMPTY_DRAFT,
                text: "Only the totals",
                id: "u1",
                draftId: "d1",
                why,
                steer: { id: "t1/m1", agent },
              },
            ],
          },
        },
      }),
    );
    expect(row("Only the totals")).toHaveTextContent(note);
    expect(
      screen.queryByRole("button", { name: "Send again: Only the totals" }),
    ).toBeNull();
  });
});

describe("a send that failed", () => {
  it("waits above the box, and goes again under its own words", async () => {
    const { user } = await drawComposer([busy()]);
    setDraft("a", { attachments: [attachment("shot")], context: [ISSUE] });
    await user.type(box(), "Fix this{Enter}");
    const [first] = sent("sendToSession");
    await user.type(box(), "And that");
    await refuse("sendToSession");
    expect(box()).toHaveValue("And that");
    expect(row("Fix this")).toHaveTextContent("It couldn't be sent.");
    expect(row("Fix this")).toHaveTextContent("shot.png, #12");
    expect(notice()).toMatch(/^Unsent, above the box: Fix this/);
    await press(user, "Send again: Fix this");
    expect(sent("sendToSession")[1]).toEqual(first);
    expect(unsent()).toEqual([]);
    expect(box()).toHaveValue("And that");
    await refuse("sendToSession");
    expect(unsent()).toEqual(["Fix this"]);
  });

  it("goes again the way a message goes now, not as an answer", async () => {
    const { user } = await drawComposer([busy()]);
    giveBack("a", "Fix this");
    await opens(approval());
    await press(user, "Send again: Fix this");
    expect(messages()).toEqual([["Fix this", "steer"]]);
    expect(sent("replyToRequest")).toEqual([]);
  });

  it("starts a new session again with what is picked now", async () => {
    const { user } = await drawComposer();
    await user.type(box(), "Fix it{Enter}");
    await refuse("createSession");
    expect(box()).toHaveValue("");
    await user.type(box(), "Something else");
    await user.click(button("Plan"));
    await act(flush);
    await press(user, "Send again: Fix it");
    expect(sent("createSession")[1][0]).toMatchObject({
      prompt: { text: "Fix it" },
      access: "plan",
    });
    expect(box()).toHaveValue("Something else");
  });

  it("waits for a file the agent can't read, but can be taken into the box", async () => {
    const { user } = await drawComposer([
      busy({ capabilities: unable(["attachments"]) }),
    ]);
    giveBack("a", "See this", { attachments: [attachment("shot")] });
    expect(button("Send again: See this")).toHaveAccessibleDescription(
      /takes images and text files/,
    );
    await press(user, "Edit: See this");
    expect(box()).toHaveValue("See this");
    expect(draftOf("a")).toMatchObject({
      id: "staged",
      attachments: [attachment("shot")],
    });
  });

  it("is dropped by Remove alone, and a double click drops one", async () => {
    const { user } = await drawComposer([busy()]);
    for (const text of ["One", "Two", "Three"]) giveBack("a", text);
    await user.dblClick(button("Remove: One"));
    expect(unsent()).toEqual(["Two", "Three"]);
    fireEvent.click(button("Send again: Two"), { detail: 2 });
    expect(messages()).toEqual([]);
  });
});

describe("taking one into the box", () => {
  it("swaps it with what is there", async () => {
    const { user } = await drawComposer([busy()]);
    giveBack("a", "Row");
    await user.type(box(), "Typed");
    setDraft("a", { comments: [COMMENTS[0]] });
    await press(user, "Edit: Row");
    expect(box()).toHaveValue("Row");
    expect(box()).toHaveFocus();
    expect(draftOf("a").comments).toEqual([]);
    expect(unsent()).toEqual(["Typed"]);
    expect(row("Typed")).toHaveTextContent(COMMENTS[0].text);
    expect(noButton("Send again: Typed")).toBe(true);
    await press(user, "Edit: Typed");
    expect(box()).toHaveValue("Typed");
    expect(draftOf("a").comments).toEqual([COMMENTS[0]]);
  });

  it("is a message, though a request is open and another meaning was in the box", async () => {
    const { user } = await drawComposer([asked()]);
    giveBack("a", "Row");
    await user.type(box(), "No");
    expect(button("Decline")).toBeVisible();
    await press(user, "Edit: Row");
    expect(button("Steer")).toBeVisible();
    await user.keyboard("{Enter}");
    expect(messages()).toEqual([["Row", "steer"]]);
    expect(sent("replyToRequest")).toEqual([]);
  });

  it("Up takes the newest into an empty box, once per press", async () => {
    const { user } = await drawComposer([busy()]);
    giveBack("a", "Older");
    giveBack("a", "Newer");
    await user.click(box());
    fireEvent.keyDown(box(), { key: "ArrowUp" });
    fireEvent.keyDown(box(), { key: "ArrowUp", repeat: true });
    expect(box()).toHaveValue("Newer");
    expect(unsent()).toEqual(["Older"]);
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("Prompt t1");
    await user.keyboard("{ArrowDown}");
    expect(box()).toHaveValue("Newer");
  });

  it("Up takes it for a new session too", async () => {
    const { user } = await drawComposer();
    giveBack(NEW, "Older");
    await user.type(box(), "{ArrowUp}");
    expect(box()).toHaveValue("Older");
    expect(unsent()).toEqual([]);
  });

  it("waits for a file on its way into the box", async () => {
    const { user } = await drawComposer([busy()]);
    giveBack("a", "Row");
    fireEvent.paste(box(), {
      clipboardData: {
        files: [new File(["x"], "shot.png", { type: "image/png" })],
        types: ["Files"],
      },
    });
    await press(user, "Edit: Row");
    expect(box()).toHaveValue("");
    expect(notice()).toMatch(/Wait until the files are attached/);
    await press(user, "Remove shot.png");
    await press(user, "Edit: Row");
    expect(box()).toHaveValue("Row");
  });

  it("puts a queued message's change back to its message", async () => {
    const { user } = await drawComposer([busy({ queue: QUEUE })]);
    giveBack("a", "Row");
    await press(user, "Edit: Message two");
    await user.type(box(), "!");
    await press(user, "Edit: Row");
    expect(box()).toHaveValue("Row");
    expect(screen.getByText("Edit not saved")).toBeVisible();
    await press(user, "Edit: Message two");
    expect(box()).toHaveValue("Message two!");
    expect(unsent()).toEqual(["Row"]);
  });
});

describe("the keys of the rows", () => {
  it("are one tab stop, with the arrows inside", async () => {
    const { user } = await drawComposer([busy({ queue: QUEUE })]);
    giveBack("a", "One", { attachments: [attachment("shot")] });
    giveBack("a", "Two");
    setDraft("a", { comments: COMMENTS });
    await user.click(box());
    await user.tab({ shift: true });
    expect(row("One")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(button("Send again: One")).toHaveFocus();
    await user.keyboard("{ArrowRight}{ArrowDown}");
    expect(button("Edit: Two")).toHaveFocus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(button("Remove: Two")).toHaveFocus();
    await user.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowUp}");
    expect(row("One")).toHaveFocus();
    await user.tab({ shift: true });
    expect(button("Edit: Message one").closest("li")).toHaveFocus();
    await user.tab({ shift: true });
    expect(document.body).toHaveFocus();
  });

  it("focus goes to the next row, then to the box", async () => {
    const { user } = await drawComposer([busy()]);
    giveBack("a", "One");
    giveBack("a", "Two");
    act(() => button("Remove: One").focus());
    await user.keyboard("{Enter}");
    expect(button("Remove: Two")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(box()).toHaveFocus();
  });
});

it("say so while they can't be stored", async () => {
  const LINE = /kept only until GitDesktop closes/;
  await drawComposer([busy()]);
  giveBack("a", "Row");
  act(() => void window.dispatchEvent(new Event("pagehide")));
  expect(row("Row")).not.toHaveTextContent(LINE);
  const full = vi.spyOn(Storage.prototype, "setItem");
  full.mockImplementation((key) => {
    if (key.endsWith(":a") || key.endsWith(":b")) throw new Error("quota");
  });
  setDraft("b", { text: "Another session's" });
  act(() => void window.dispatchEvent(new Event("pagehide")));
  expect(row("Row")).not.toHaveTextContent(LINE);
  setDraft("a", { text: "More" });
  act(() => void window.dispatchEvent(new Event("pagehide")));
  expect(row("Row")).toHaveTextContent(LINE);
  full.mockRestore();
  setDraft("a", { text: "Less" });
  act(() => void window.dispatchEvent(new Event("pagehide")));
  expect(row("Row")).not.toHaveTextContent(LINE);
});

describe("a restart", () => {
  it("keeps them with their files, on a session with nothing else unsent", async () => {
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "Half a thought{ArrowUp}!");
    expect(box()).toHaveValue("Prompt t1!");
    await user.clear(box());
    giveBack("a", "Row", { attachments: [attachment("shot")] });
    window.dispatchEvent(new Event("pagehide"));
    const { a } = createDraftStorage().load(Date.now());
    expect(a.text).toBe("");
    expect(a.unsent).toMatchObject([
      { text: "Half a thought", why: "replaced" },
      {
        text: "Row",
        why: "failed",
        draftId: "staged",
        attachments: [attachment("shot")],
      },
    ]);
  });

  it("shows them, and says nothing about old ones", async () => {
    useAgentStore.setState({
      drafts: {
        a: {
          id: "d",
          ...blank,
          text: "",
          unsent: [
            { id: "u", draftId: "d", why: "failed", text: "Row", ...blank },
          ],
        },
      },
    });
    await drawComposer([busy()]);
    expect(unsent()).toEqual(["Row"]);
    expect(notice()).toBe("");
  });

  it("follows a repository that moved, beside the draft that is there", async () => {
    await drawComposer();
    const { relocateRepo } = await import("@/features/agent/store/index");
    const there = newDraftKey(OTHER_REPO);
    setDraft(NEW, { text: "Old" });
    giveBack(NEW, "Row");
    setDraft(there, { text: "New" });
    act(
      () => void relocateRepo(useUiStore.getState().repoPath ?? "", OTHER_REPO),
    );
    expect(draftOf(there)).toMatchObject({
      text: "New",
      unsent: [{ text: "Row" }, { text: "Old", why: "replaced" }],
    });
  });
});

describe("a change to a queued message", () => {
  async function edit(change = {}) {
    const drawn = await drawComposer([busy({ queue: QUEUE, ...change })]);
    await press(drawn.user, "Edit: Message two");
    return drawn;
  }

  it("asks again only for the files that went with the message", async () => {
    const before = queued("two");
    before.prompt.attachments = [attachment("old")];
    const { user } = await edit({ queue: [QUEUE[0], before] });
    const key = Object.keys(useAgentStore.getState().drafts)[0];
    setDraft(key, {
      attachments: [attachment("old"), attachment("added")],
    });
    await user.type(box(), "!");
    await queueIs("one");
    await user.keyboard("{Enter}");
    expect(row("Message two!")).toHaveTextContent(
      "The queued message was sent before you saved this change. Attach this file again: old.png.",
    );
    const [one] = draftOf("a").unsent ?? [];
    expect(one.attachments).toEqual([attachment("added")]);
    expect(one.draftId).not.toBe(draftOf("a").id);
  });

  it("takes nothing in once it was cancelled", async () => {
    const { user } = await edit();
    fireEvent.paste(box(), {
      clipboardData: {
        files: [new File(["x"], "shot.png", { type: "image/png" })],
        types: ["Files"],
      },
    });
    await act(flush);
    await user.type(box(), "{Escape}");
    await answer("addAttachment", attachment("shot"));
    expect(screen.queryByText("Edit not saved")).toBeNull();
    await press(user, "Edit: Message two");
    expect(box()).toHaveValue("Message two");
    expect(screen.queryByText("shot.png")).toBeNull();
    await user.keyboard("{Enter}");
    expect(ops()).toMatchObject([
      { op: "edit", prompt: { text: "Message two", attachments: [] } },
    ]);
  });

  it("leaves a comment that joined meanwhile above the box", async () => {
    const { user } = await edit();
    setDraft("a", { comments: [COMMENTS[1]] });
    await user.keyboard("{Enter}");
    await answer("changeQueue");
    expect(unsent()).toEqual([COMMENTS[1].text]);
    await user.keyboard("{Enter}");
    expect(messages()).toEqual([]);
  });

  it("survives a remove that failed", async () => {
    const { user } = await edit();
    await user.type(box(), "!");
    await press(user, "Edit: Message one");
    await press(user, "Remove: Message two");
    await refuse("changeQueue");
    await queueIs("one");
    expect(unsent()).toEqual(["Message two!"]);
  });

  it("isn't given back while it is being saved", async () => {
    const { user } = await edit();
    await user.type(box(), "!{Enter}");
    await queueIs("one");
    expect(screen.queryByText(/left the queue/)).toBeNull();
    expect(button("Save")).toHaveAccessibleDescription(
      "The message is being saved.",
    );
    await answer("changeQueue");
    expect(unsent()).toEqual([]);
    expect(box()).toHaveValue("");
    expect(screen.queryByText(/left the queue/)).toBeNull();
  });

  it("is given back when the message was sent before it was saved", async () => {
    const { user } = await edit();
    await user.type(box(), "!{Enter}");
    await queueIs("one");
    await refuse("changeQueue");
    expect(box()).toHaveValue("");
    expect(unsent()).toEqual(["Message two!"]);
    expect(row("Message two!")).toHaveTextContent(/was sent before you saved/);
  });

  it("stays in the box when it couldn't be saved and its message still waits", async () => {
    const { user } = await edit();
    await user.type(box(), "!{Enter}");
    await refuse("changeQueue");
    expect(box()).toHaveValue("Message two!");
    expect(unsent()).toEqual([]);
  });
});

describe("what a text means", () => {
  it("is forgotten with the last character", async () => {
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "Also fix the footer{Enter}");
    await opens(approval());
    await user.type(box(), "N{Backspace}");
    await refuse("sendToSession");
    expect(box()).toHaveValue("");
    // As “Edit from here” does.
    setDraft("a", { text: "Put there" });
    expect(button("Steer")).toBeVisible();
  });

  it("is forgotten with an answer that was sent", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "No{Enter}");
    await refuse("replyToRequest");
    setDraft("a", { text: "Put there" });
    expect(button("Steer")).toBeVisible();
  });

  it("is a message once the open request is answered from the box", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "No{Enter}");
    await answer("replyToRequest", "sent");
    await user.type(box(), "Use Intl");
    await happens("a", {
      kind: "requestClosed",
      requestId: "ask-1",
      by: "user",
    });
    await user.keyboard("{Enter}");
    expect(messages()).toEqual([["Use Intl", "steer"]]);
    expect(unsent()).toEqual([]);
  });

  it("is a message once it is answered on its card", async () => {
    const { reply } = await import("@/features/agent/store/actions");
    const { user } = await drawComposer([asked()]);
    act(() => void reply("a", "ask-1", { type: "decline" }));
    expect(box().placeholder).toMatch(/^Steer it now/);
    await user.type(box(), "Use Intl{Enter}");
    expect(messages()).toEqual([["Use Intl", "steer"]]);
    await refuse("replyToRequest");
    await user.type(box(), "No");
    expect(button("Decline")).toBeVisible();
  });

  it("an answer that came too late waits above the box as a message", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "No{Enter}");
    await answer("replyToRequest", "alreadyClosed");
    expect(row("No")).toHaveTextContent(/no longer open/);
    expect(noButton("Send again: No")).toBe(true);
    expect(box()).toHaveValue("");
  });

  it("a file alone is no answer, and says so", async () => {
    const { user } = await drawComposer([busy()]);
    setDraft("a", { attachments: [attachment("shot")] });
    await opens(approval());
    expect(button("Decline")).toHaveAccessibleDescription(
      /^A reason needs words/,
    );
    await user.type(box(), "{Enter}");
    expect(notice()).toMatch(/^A reason needs words/);
    expect(sent("replyToRequest")).toEqual([]);
    await user.type(box(), "No{Enter}");
    expect(sent("replyToRequest")).toHaveLength(1);
    expect(draftOf("a").attachments).toHaveLength(1);
  });
});

it("keeps them with their session", async () => {
  await drawComposer([busy(), session("b")]);
  giveBack("a", "Row");
  await show(session("b"));
  expect(unsent()).toEqual([]);
  await show(busy());
  expect(unsent()).toEqual(["Row"]);
});

it("names one without text by what goes along", async () => {
  await drawComposer([busy()]);
  giveBack("a", "", { attachments: [attachment("shot")], context: [ISSUE] });
  const line = row("shot.png, #12");
  expect(
    within(line as HTMLElement).getAllByText("shot.png, #12"),
  ).toHaveLength(1);
  vi.clearAllMocks();
});
