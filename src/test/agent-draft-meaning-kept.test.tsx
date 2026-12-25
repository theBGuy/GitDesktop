// What a draft still knows after its page was loaded again or its conversation closed.
import "./fixtures/agent/composer-mocks";
import { act, cleanup } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useBoxes } from "@/features/agent/composer/pending";
import type { Request, Snapshot } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { createDraftStorage } from "@/features/agent/store/drafts";
import {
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
  show,
  unsent,
} from "./fixtures/agent/composer-harness";
import {
  approval,
  question,
  queued,
  running,
  session,
} from "./fixtures/agent/composer-sessions";
import { attachment } from "./fixtures/agent/sessions";

beforeEach(resetComposer);

const asked = (...requests: Request[]) =>
  session("a", { phase: "waiting", turns: [running("t1")], requests });
/** The page goes and comes back: only what was stored is left. */
async function reload(state: Snapshot) {
  act(() => void window.dispatchEvent(new Event("pagehide")));
  cleanup();
  useBoxes.setState({}, true);
  useAgentStore.setState((s) => ({
    drafts: createDraftStorage().load(Date.now()),
    open: { ...s.open, a: state },
  }));
  return drawComposer([state]);
}
const replies = () => sent("replyToRequest").map(([, id, said]) => [id, said]);

describe("an answer begun in the box, after a reload", () => {
  it.each([
    ["an answer", question(), "Send answer", "answer"],
    ["a reason to decline", approval(), "Decline", "decline"],
  ])(
    "is still %s while its request is open",
    async (_, request, name, type) => {
      const { user } = await drawComposer([asked(request)]);
      await user.type(box(), "Neither");
      const again = await reload(asked(request));
      expect(box()).toHaveValue("Neither");
      expect(button(name)).toBeVisible();
      act(() => box().focus());
      await again.user.keyboard("{Enter}");
      expect(replies()).toMatchObject([[request.id, { type }]]);
    },
  );

  it("is set aside, never sent, once its request is closed", async () => {
    const { user } = await drawComposer([asked(question())]);
    await user.type(box(), "Neither");
    const again = await reload(session("a", { turns: [running("t1")] }));
    expect(button("Set aside")).toBeVisible();
    act(() => box().focus());
    await again.user.keyboard("{Enter}");
    expect(sent("sendToSession")).toEqual([]);
    expect(unsent()).toEqual(["Neither"]);
    expect(draftOf("a").unsent).toMatchObject([{ why: "requestClosed" }]);
  });

  it("stays a message when it was begun as one", async () => {
    const { user } = await drawComposer([asked()]);
    await user.type(box(), "Use tabs");
    await happens("a", { kind: "requestOpened", request: question() });
    await reload(asked(question()));
    expect(noButton("Send answer")).toBe(true);
    expect(noButton("Set aside")).toBe(true);
  });

  it("means nothing any more once the box was emptied", async () => {
    const { user } = await drawComposer([asked(question())]);
    setDraft("a", { attachments: [attachment("shot")] });
    await user.type(box(), "N");
    expect(draftOf("a").meant).toBe("ask-2");
    await user.type(box(), "{Backspace}");
    expect(draftOf("a")).not.toHaveProperty("meant");
  });
});

describe("a file added to a queued message's change", () => {
  const old = attachment("old");
  const first = queued("one");
  first.prompt.attachments = [old];
  const QUEUE = [first, queued("two")];
  const state = (queue = QUEUE) =>
    session("a", { phase: "running", turns: [running("t1")], queue });
  const edit = async () => {
    const drawn = await drawComposer([state(), session("b")]);
    await press(drawn.user, "Edit: Message one");
    return drawn;
  };
  const KEY = "new:queued/a/one";
  const addShot = () =>
    setDraft(KEY, ({ attachments }) => ({
      attachments: [...attachments, attachment("shot")],
    }));
  const leftWith = () => {
    const [row] = draftOf("a").unsent ?? [];
    return [row?.text, row?.attachments, row?.lost];
  };

  it("stays with it when the message leaves while another session shows", async () => {
    const { user } = await edit();
    addShot();
    await press(user, "Edit: Message two");
    await show(session("b"));
    await happens("a", { kind: "queueChanged", queue: [QUEUE[1]] });
    await show(state());
    await act(flush);
    expect(leftWith()).toEqual([
      "Message one",
      [attachment("shot")],
      ["old.png"],
    ]);
  });

  it("stays with it after a reload, also when the text was typed anew", async () => {
    const { user } = await edit();
    setDraft(KEY, { attachments: [] });
    await user.clear(box());
    expect(draftOf(KEY)).toBeUndefined();
    await user.type(box(), "Other words");
    addShot();
    await reload(state([QUEUE[1]]));
    expect(leftWith()).toEqual([
      "Other words",
      [attachment("shot")],
      undefined,
    ]);
  });

  it("isn't given back when nothing was changed", async () => {
    await edit();
    await reload(state([QUEUE[1]]));
    expect(unsent()).toEqual([]);
    expect(draftOf(KEY)).toBeUndefined();
  });
});
