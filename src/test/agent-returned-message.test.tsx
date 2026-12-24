// A message that its agent never read, from its place in the conversation back into the box.
import "./fixtures/agent/composer-mocks";
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Item, Snapshot } from "@/features/agent/contract";
import {
  box,
  draftOf,
  setDraft,
  unsent,
} from "./fixtures/agent/composer-harness";
import { queued, session, turn } from "./fixtures/agent/composer-sessions";
import { attachment, comment } from "./fixtures/agent/sessions";
import { drawSide, resetSide } from "./fixtures/agent/side-harness";
import { summary } from "./fixtures/agent/summaries";

vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 640],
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
