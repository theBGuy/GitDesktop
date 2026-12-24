import "./fixtures/agent/composer-mocks";
import { screen, within } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  box,
  button,
  draftOf,
  drawComposer,
  press,
  resetComposer,
  sent,
  setDraft,
} from "./fixtures/agent/composer-harness";
import {
  COMMENTS,
  ISSUE,
  session,
  TWIN_COMMENTS,
} from "./fixtures/agent/composer-sessions";
import { attachment } from "./fixtures/agent/sessions";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const chips = () =>
  within(screen.getByRole("list", { name: "Sent with the message" }))
    .getAllByRole("listitem")
    .map((one) => one.textContent);

const FULL = {
  comments: COMMENTS,
  context: [ISSUE],
  attachments: [attachment("shot")],
};

describe("what goes along with a message", () => {
  it("shows the comments, the issue and the file", async () => {
    await drawComposer([session("a")]);
    setDraft("a", FULL);
    expect(chips()).toEqual([
      "SettingsPage.tsx:31",
      "sections.ts:12",
      "#12 Login retries twice",
      "shot.png2.0 KB",
    ]);
  });

  it("tells two files of one name apart", async () => {
    await drawComposer([session("a")]);
    setDraft("a", { comments: TWIN_COMMENTS });
    expect(chips()).toEqual(["src/a/index.ts:12", "src/b/index.ts:12"]);
  });

  it("tells two issues of one number apart by their repository", async () => {
    const { user } = await drawComposer([session("a")]);
    const twin = { ...ISSUE, title: "Login page is slow" };
    setDraft("a", {
      context: [
        { ...ISSUE, lens: "origin" },
        { ...twin, lens: "upstream" },
      ],
    });
    expect(chips()).toEqual([
      "#12 Login retries twicein origin",
      "#12 Login page is slowin upstream",
    ]);
    await press(user, "Remove Login retries twice in origin");
    expect(chips()).toEqual(["#12 Login page is slow"]);
    // Only the page tells them apart that way.
    await press(user, "Send");
    expect(sent("sendToSession")[0][1]).toMatchObject({ context: [twin] });
    expect(sent("sendToSession")[0][1]).not.toHaveProperty("context.0.lens");
  });

  it("takes one off, and goes on to the next", async () => {
    const { user } = await drawComposer([session("a")]);
    setDraft("a", FULL);
    await press(user, "Remove the comment on SettingsPage.tsx:31");
    expect(draftOf("a").comments).toEqual([COMMENTS[1]]);
    expect(button("Remove the comment on sections.ts:12")).toHaveFocus();
    await press(user, "Remove the comment on sections.ts:12");
    expect(button("Remove Login retries twice")).toHaveFocus();
    await press(user, "Remove Login retries twice");
    await press(user, "Remove shot.png");
    expect(draftOf("a")).toBeUndefined();
    expect(box()).toHaveFocus();
  });

  it("goes to the box when the last one in the row goes", async () => {
    const { user } = await drawComposer([session("a")]);
    setDraft("a", FULL);
    await press(user, "Remove shot.png");
    expect(box()).toHaveFocus();
  });

  it("is sent with the text, or without any", async () => {
    const { user } = await drawComposer([session("a")]);
    setDraft("a", FULL);
    await user.type(box(), "Fix these{Enter}");
    setDraft("a", { comments: [COMMENTS[0]] });
    await press(user, "Send");
    expect(sent("sendToSession").map(([, prompt]) => prompt)).toEqual([
      { text: "Fix these", ...FULL },
      { text: "", attachments: [], context: [], comments: [COMMENTS[0]] },
    ]);
  });
});
