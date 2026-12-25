// Text answers a request only when the user can see which one.
import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Approval, Question, Request } from "@/features/agent/contract";
import { forgetPressesForTests } from "@/features/agent/requests/presses";
import { reply } from "@/features/agent/store/actions";
import {
  answer,
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  happens,
  noButton,
  press,
  resetComposer,
  sent,
  setDraft,
  unsent,
} from "./fixtures/agent/composer-harness";
import {
  approval,
  question,
  queued,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { attachment } from "./fixtures/agent/sessions";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const ADD = approval();
const PUSH: Approval = {
  ...approval(),
  id: "push",
  title: "Claude wants to push",
  command: "\n git push\nrm -rf x",
};
const open = (id: string, text: string): Question => {
  const base = question();
  return {
    ...base,
    id,
    questions: [{ ...base.questions[0], text, options: [] }],
  };
};
const FORMAT = open("format", "Which format?");
const PLACE = open("place", "Which place?");
const [SAY_WHY, ANSWER] = ["Decline and say why…", "Answer…"];

const asked = (...requests: Request[]) =>
  session("a", {
    phase: "waiting",
    turns: [turn("t0"), running("t1")],
    requests,
  });
const draw = (...requests: Request[]) =>
  drawComposer([asked(...requests)], { withCards: true });
const card = ({ id }: Request) =>
  within(
    document.querySelector(`[data-agent-request-card="${id}"]`) as HTMLElement,
  );
/** From the keyboard, so no card has to stand still first. */
const pick = (request: Request, name: string) =>
  act(async () => {
    // A while after the last press elsewhere.
    forgetPressesForTests();
    fireEvent.click(card(request).getByRole("button", { name }), { detail: 0 });
    await flush();
  });
const closes = ({ id }: Request) =>
  happens("a", { kind: "requestClosed", requestId: id, by: "agent" });
const replies = () => sent("replyToRequest").map(([, id, said]) => [id, said]);
const messages = () =>
  sent("sendToSession").map(([, prompt]) => (prompt as { text: string }).text);
/** The line above the text, as a screen reader gets it with the box. */
const line = () => {
  const [id] = (box().getAttribute("aria-describedby") ?? "").split(" ");
  return document.getElementById(id)?.textContent ?? null;
};
const HINT = /^Or type a reply below/;

describe("one open request", () => {
  it("is answered by the box, which names it once text is there", async () => {
    const { user } = await draw(PUSH);
    expect(card(PUSH).getByText(HINT)).toBeVisible();
    expect(noButton(SAY_WHY)).toBe(true);
    expect(line()).toBeNull();
    await user.type(box(), "Never");
    expect(line()).toBe("Declines git push: say why");
    await user.keyboard("{Enter}");
    expect(replies()).toEqual([
      ["push", { type: "decline", feedback: "Never" }],
    ]);
  });

  it("leaves no gap before the colon where the command is cut", async () => {
    const { user } = await draw(PUSH);
    await user.type(box(), "Never");
    // Cut to whole characters, which only a browser can draw.
    expect(
      screen.getByText("git push", { selector: ".truncate" }).style.maxWidth,
    ).toMatch(/round\(/);
  });

  it("offers it again once the box holds something else", async () => {
    const { user } = await draw(PUSH);
    await user.type(box(), "Use tabs");
    await press(user, "Make it a message");
    await pick(PUSH, SAY_WHY);
    expect(unsent()).toEqual(["Use tabs"]);
    expect(card(PUSH).getByText(HINT)).toBeVisible();
  });

  it("with options that takes text offers it too", async () => {
    const { user } = await draw();
    await user.type(box(), "Half a message");
    await happens("a", { kind: "requestOpened", request: question() });
    await pick(question(), ANSWER);
    await user.type(box(), "ISO{Enter}");
    expect(replies()).toMatchObject([["ask-2", { type: "answer" }]]);
  });

  it("isn't answered by a text that was made a message", async () => {
    const { user } = await draw(PUSH);
    await user.type(box(), "Use tabs");
    await press(user, "Make it a message");
    expect(box()).toHaveFocus();
    expect(line()).toBeNull();
    expect(card(PUSH).queryByText(HINT)).toBeNull();
    await user.keyboard("{Enter}");
    expect(messages()).toEqual(["Use tabs"]);
    expect(replies()).toEqual([]);
  });

  it("without options keeps a way to be answered while a message is in the box", async () => {
    const { user } = await draw();
    await user.type(box(), "Half a message");
    await happens("a", { kind: "requestOpened", request: FORMAT });
    expect(card(FORMAT).queryByText("Type your answer below.")).toBeNull();
    await pick(FORMAT, ANSWER);
    expect(unsent()).toEqual(["Half a message"]);
    expect(card(FORMAT).getByText("Type your answer below.")).toBeVisible();
    await user.type(box(), "ISO{Enter}");
    expect(replies()).toMatchObject([["format", { type: "answer" }]]);
  });
});

describe("several open requests", () => {
  it("get no text before one is picked", async () => {
    const { user } = await draw(ADD, PUSH);
    expect(screen.queryByText(HINT)).toBeNull();
    await user.type(box(), "Never push from here{Enter}");
    expect(replies()).toEqual([]);
    expect(messages()).toEqual(["Never push from here"]);
  });

  it("the one that is picked takes the text, and only its card says so", async () => {
    const { user } = await draw(ADD, PUSH);
    await pick(PUSH, SAY_WHY);
    expect(box()).toHaveFocus();
    expect(line()).toBe("Declines git push: say why");
    expect(card(PUSH).getByText(HINT)).toBeVisible();
    expect(card(ADD).queryByText(HINT)).toBeNull();
    // The hint stands in place of the button.
    expect(card(PUSH).queryByRole("button", { name: SAY_WHY })).toBeNull();
    expect(card(ADD).getByRole("button", { name: SAY_WHY })).toBeVisible();
    // Emptied, it is still the one.
    await user.type(box(), "N{Backspace}Never{Enter}");
    expect(replies()).toEqual([
      ["push", { type: "decline", feedback: "Never" }],
    ]);
  });

  it("offer it only where text gets through", async () => {
    await draw({ ...ADD, takesFeedback: false }, PUSH);
    expect(card(ADD).queryByRole("button", { name: SAY_WHY })).toBeNull();
    expect(card(PUSH).getByRole("button", { name: SAY_WHY })).toBeVisible();
  });

  it("two questions without options are each answered in the box", async () => {
    const { user } = await draw(FORMAT, PLACE);
    await pick(PLACE, ANSWER);
    expect(line()).toBe("Answers: Which place?");
    await user.type(box(), "harbor{Enter}");
    expect(replies()).toMatchObject([
      ["place", { answers: [{ text: "harbor" }] }],
    ]);
  });

  it("a text keeps its meaning: another pick puts it above the box", async () => {
    const { user } = await draw(ADD, PUSH);
    await pick(ADD, SAY_WHY);
    await user.type(box(), "Use Intl");
    await pick(PUSH, SAY_WHY);
    expect(box()).toHaveValue("");
    expect(unsent()).toEqual(["Use Intl"]);
    await user.type(box(), "Never{Enter}");
    expect(replies()).toMatchObject([["push", { feedback: "Never" }]]);
  });

  it("a pick can be taken back, until those requests are closed", async () => {
    const { user } = await draw(ADD, PUSH);
    await pick(PUSH, SAY_WHY);
    await press(user, "Write a message instead");
    expect(line()).toBeNull();
    await closes(PUSH);
    // One is left, but the next words were said to be a message.
    expect(card(ADD).queryByText(HINT)).toBeNull();
    await user.type(box(), "Go on{Enter}");
    expect(messages()).toEqual(["Go on"]);
  });

  it("a message that was picked is over with the requests it passed by", async () => {
    const { user } = await draw(ADD, PUSH);
    await pick(PUSH, SAY_WHY);
    await press(user, "Write a message instead");
    await closes(PUSH);
    await closes(ADD);
    await happens("a", { kind: "requestOpened", request: FORMAT });
    expect(card(FORMAT).getByText("Type your answer below.")).toBeVisible();
  });

  it("a queued message or an earlier prompt in the box answers none", async () => {
    const { user } = await drawComposer(
      [{ ...asked(PUSH), queue: [queued("one")] }],
      { withCards: true },
    );
    await user.type(box(), "{ArrowUp}");
    expect(box()).toHaveValue("Prompt t1");
    expect(card(PUSH).queryByText(HINT)).toBeNull();
    await user.keyboard("{Escape}");
    expect(card(PUSH).getByText(HINT)).toBeVisible();
    await press(user, "Edit: Message one");
    expect(card(PUSH).queryByText(HINT)).toBeNull();
  });

  it("a pick takes the box from a queued message that is edited", async () => {
    const { user } = await drawComposer(
      [{ ...asked(ADD, PUSH), queue: [queued("one")] }],
      { withCards: true },
    );
    await press(user, "Edit: Message one");
    await user.type(box(), "!");
    await pick(PUSH, SAY_WHY);
    expect(box()).toHaveValue("");
    expect(screen.getByText("Edit not saved")).toBeVisible();
    await user.type(box(), "Never{Enter}");
    expect(replies()).toMatchObject([["push", { feedback: "Never" }]]);
  });
});

describe("a request that closed", () => {
  it("before its reason was typed never passes it to another one", async () => {
    const { user } = await draw(ADD, PUSH);
    await pick(PUSH, SAY_WHY);
    await closes(PUSH);
    expect(line()).toBe("The request you picked is no longer open.");
    await user.type(box(), "Never");
    expect(line()).toBe("The request you wrote this for is no longer open.");
    await press(user, "Set aside");
    expect([replies(), messages(), unsent()]).toEqual([[], [], ["Never"]]);
  });

  it("is over at once when it was answered on its card", async () => {
    const { user } = await draw(ADD, PUSH);
    await pick(PUSH, SAY_WHY);
    act(() => void reply("a", "push", { type: "decline" }));
    expect(line()).toBeNull();
    await user.type(box(), "Never{Enter}");
    expect(replies()).toEqual([
      ["push", { type: "decline" }],
      ["ask-1", { type: "decline", feedback: "Never" }],
    ]);
  });

  it("is over for good, whatever is answered next", async () => {
    const { user } = await draw(ADD, PUSH);
    await pick(PUSH, SAY_WHY);
    await pick(PUSH, "Allow once");
    await answer("replyToRequest", "sent");
    await closes(PUSH);
    await pick(ADD, "Allow once");
    await answer("replyToRequest", "sent");
    await closes(ADD);
    expect(line()).toBeNull();
    await user.type(box(), "Now run the tests");
    expect(noButton("Set aside")).toBe(true);
    await user.keyboard("{Enter}");
    expect(messages()).toEqual(["Now run the tests"]);
  });

  it("is read out while its text is in the box", async () => {
    const { user } = await draw(PUSH);
    await user.type(box(), "Never");
    const status = document
      .querySelector("[data-agent-composer-input]")
      ?.parentElement?.querySelector(".order-first [role=status]");
    expect(status?.textContent).toBe("");
    await closes(PUSH);
    // The same node, or a reader would miss it.
    expect(status?.isConnected).toBe(true);
    expect(status?.textContent).toMatch(/no longer open/);
  });

  it("names the button by what a press does, with why beside it", async () => {
    const { user } = await draw(PUSH);
    await user.type(box(), "Never");
    await closes(PUSH);
    expect(noButton("Steer")).toBe(true);
    expect(noButton("Other ways to send")).toBe(true);
    expect(line()).toBe("The request you wrote this for is no longer open.");
    await press(user, "Make it a message");
    expect(button("Steer")).toBeVisible();
    await user.keyboard("{Enter}");
    expect(messages()).toEqual(["Never"]);
  });

  it("holds back no plan: its text goes above the box and editing starts", async () => {
    const { planSession } = await import("./fixtures/agent/composer-sessions");
    const { user } = await drawComposer([
      { ...planSession("a"), phase: "waiting", requests: [PUSH] },
    ]);
    await user.type(box(), "Never");
    await closes(PUSH);
    await happens("a", { kind: "phaseChanged", phase: "idle" });
    expect(button("Set aside")).toBeVisible();
    // The text doesn't go along.
    await press(user, "Start editing");
    expect(unsent()).toEqual(["Never"]);
    expect(sent("startEditingSession")).toHaveLength(1);
  });
});

it("a file waits for the next message when a request is picked", async () => {
  const { user } = await draw(ADD, PUSH);
  setDraft("a", { attachments: [attachment("shot")] });
  await pick(PUSH, SAY_WHY);
  await user.type(box(), "Never{Enter}");
  expect(replies()).toHaveLength(1);
  expect(draftOf("a").attachments).toHaveLength(1);
});
