// A message that would leave a line comment behind that is still being written.
import "./fixtures/agent/composer-mocks";
import { act } from "@testing-library/react";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import {
  closeEditor,
  type OpenEditor,
  openEditor,
  panelSession,
  patchEditor,
  usePanelStore,
} from "@/features/agent/panel/store";
import { readAgentCommands } from "@/lib/git/api";
import {
  box,
  draftOf,
  drawComposer,
  flush,
  notice,
  resetComposer,
  sent,
  setDraft,
  show,
} from "./fixtures/agent/composer-harness";
import { approval, running, session } from "./fixtures/agent/composer-sessions";
import { unmockedCommands } from "./setup";

beforeEach(async () => {
  usePanelStore.setState({ sessions: {} });
  await resetComposer();
});
afterAll(() => expect(unmockedCommands).toEqual([]));

const SAID =
  "The comment on line 3 of a.ts isn't added yet. Add it or cancel it, or send again to leave it out.";

const write = (text: string, line = 3): string => {
  let id = "";
  act(() => {
    id = openEditor(
      "s",
      { path: "src/a.ts", side: "new", line, excerpt: "x" },
      "mouse",
    );
    patchEditor("s", id, { text });
  });
  return id;
};
const editors = () =>
  panelSession("s").editors.map(({ text }: OpenEditor) => text);
const messages = () =>
  sent("sendToSession").map(([, prompt]) => (prompt as { text: string }).text);

it("the first press says so and sends nothing, the second sends without it", async () => {
  const { user } = await drawComposer([session("s")]);
  write("Half a thought");
  await user.type(box(), "Go on{Enter}");
  expect([notice(), messages(), box().value]).toEqual([SAID, [], "Go on"]);
  await user.keyboard("{Enter}");
  await act(flush);
  expect(messages()).toEqual(["Go on"]);
  const [, prompt] = sent("sendToSession")[0] as [
    string,
    { comments: unknown[] },
  ];
  expect(prompt.comments).toEqual([]);
  expect(editors()).toEqual(["Half a thought"]);
  expect(draftOf("s")?.unfinished).toHaveLength(1);
});

it.each(["", "  \n"])(
  "an editor with %j in it counts for nothing",
  async (text) => {
    const { user } = await drawComposer([session("s")]);
    write(text);
    await user.type(box(), "Go on{Enter}");
    await act(flush);
    expect(messages()).toEqual(["Go on"]);
  },
);

it("a change that emptied its editor counts for nothing either", async () => {
  const { user } = await drawComposer([session("s")]);
  setDraft("s", {
    unfinished: [
      {
        path: "src/a.ts",
        side: "new",
        line: 3,
        excerpt: "x",
        text: " ",
        edits: "Old",
      },
    ],
  });
  await user.type(box(), "Go on{Enter}");
  await act(flush);
  expect(messages()).toEqual(["Go on"]);
});

it("the words go with the comment, and another one is said anew", async () => {
  const { user } = await drawComposer([session("s")]);
  const id = write("Half a thought");
  await user.type(box(), "Go on{Enter}");
  act(() => closeEditor("s", id));
  expect(notice()).toBe("");
  write("One more", 8);
  await user.keyboard("{Enter}");
  expect(notice()).toContain("line 8 of a.ts");
  expect(messages()).toEqual([]);
});

it("names one of several, and a change to one that is added", async () => {
  const { user } = await drawComposer([session("s")]);
  write("One");
  write("Two", 8);
  await user.type(box(), "Go on{Enter}");
  expect(notice()).toBe(
    "2 comments aren't added yet, one of them on line 3 of a.ts. Add or cancel them, or send again to leave them out.",
  );
  act(() => usePanelStore.setState({ sessions: {} }));
  const added = {
    path: "src/a.ts",
    side: "new" as const,
    line: 3,
    excerpt: "x",
    text: "Old",
  };
  setDraft("s", {
    comments: [added],
    unfinished: [{ ...added, text: "New", edits: "Old" }],
  });
  await user.keyboard("{Enter}");
  expect(notice()).toBe(
    "Your change to the comment on line 3 of a.ts isn't saved yet. Save it or cancel it, or send again to leave it out.",
  );
});

it("counts a change among several, which has nothing to add", async () => {
  const { user } = await drawComposer([session("s")]);
  const one = {
    path: "src/a.ts",
    side: "new" as const,
    line: 3,
    excerpt: "x",
    text: "One",
  };
  setDraft("s", { unfinished: [one, { ...one, line: 8, edits: "Old" }] });
  await user.type(box(), "Go on{Enter}");
  expect(notice()).toBe(
    "2 comments aren't finished yet, one of them on line 3 of a.ts. Finish or cancel them, or send again to leave them out.",
  );
});

it("says a comment begun after another warning, before that message goes", async () => {
  vi.mocked(readAgentCommands).mockRejectedValue(new Error("no folder"));
  const { user } = await drawComposer([session("s")]);
  await user.type(box(), "/deploy now{Enter}");
  await act(flush);
  expect(notice()).toMatch(/^Your commands couldn't be read/);
  write("Half a thought");
  await user.click(box());
  await user.keyboard("{Enter}");
  expect(notice()).toContain(SAID);
  expect(messages()).toEqual([]);
  await user.keyboard("{Enter}");
  await act(flush);
  expect(messages()).toEqual(["/deploy now"]);
});

it("holds a steered message, and no answer to a request", async () => {
  const { user } = await drawComposer([
    session("s", { phase: "running", turns: [running("t1")] }),
  ]);
  write("Half a thought");
  await user.type(box(), "Stop there{Enter}");
  expect([notice(), messages()]).toEqual([SAID, []]);
});

it("doesn't hold back a reason for a no, which takes no comment along", async () => {
  const { user } = await drawComposer([
    session("s", {
      phase: "waiting",
      turns: [running("t1")],
      requests: [approval()],
    }),
  ]);
  write("Half a thought");
  await user.type(box(), "Not that one{Enter}");
  await act(flush);
  expect(sent("replyToRequest")).toHaveLength(1);
});

it("keeps the comment over a change of the session, and says it again there", async () => {
  const { user } = await drawComposer([session("s"), session("other")]);
  write("Half a thought");
  await user.type(box(), "Go on{Enter}");
  expect(notice()).toBe(SAID);
  await show(session("other"));
  expect(notice()).toBe("");
  await user.type(box(), "Hi{Enter}");
  await act(flush);
  expect(messages()).toEqual(["Hi"]);
  await show(session("s"));
  expect(editors()).toEqual(["Half a thought"]);
  await user.click(box());
  await user.keyboard("{Enter}");
  expect(notice()).toBe(SAID);
  expect(messages()).toEqual(["Hi"]);
});
