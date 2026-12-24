// What a session's agent asked others, in the Subagents tab and in the timeline.
import "./fixtures/agent/composer-mocks";
import { act, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Item,
  SessionSummary,
  SubagentStatus,
} from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { askedSaid, askedState } from "@/features/agent/words/asked";
import { draftOf, flush } from "./fixtures/agent/composer-harness";
import {
  approval,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import {
  chat,
  chatRow,
  drawSide,
  openAll,
  pane,
  reports,
  resetSide,
  said,
  shelve,
} from "./fixtures/agent/side-harness";
import { callsOf, channelOf, emit, fake } from "./fixtures/agent/store-harness";
import { summary } from "./fixtures/agent/summaries";

const size = vi.hoisted(() => ({ width: 1200 }));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, size.width],
}));
vi.mock("@/features/agent/panel/ChangesPane", () => ({
  ChangesPane: () => <p>Changes of the session</p>,
}));
vi.mock("@/features/agent/panel/TerminalPane", () => ({
  openTerminal: () => undefined,
  TerminalPane: () => <p>Terminal of the session</p>,
}));
vi.mock("@/lib/pulls/audit", async (original) => ({
  ...(await original<object>()),
  usePrAuditByBranch: () => new Map(),
}));

beforeEach(async () => {
  size.width = 1200;
  await resetSide();
});

const A = summary("a", { title: "Fix the cart" });
/** The row of an agent that the one of `a` asked. */
const askedRow = (id: string, change: Partial<SessionSummary> = {}) =>
  chatRow(id, "a", {
    agent: "codex",
    title: `Look at ${id}`,
    links: [{ type: "sideOf", sessionId: "a", byAgent: true }],
    ...change,
  });
const asked = (
  id: string,
  change: Partial<Extract<Item, { type: "subagent" }>> = {},
): Item => ({
  type: "subagent",
  id: `t1/${id}`,
  name: `Codex: Look at ${id}`,
  status: "done",
  sessionId: id,
  ...change,
});
const native: Item = {
  type: "subagent",
  id: "t1/native",
  name: "Explorer",
  status: "done",
};
const answered = (id: string) =>
  chat(id, {
    record: { agent: "codex" },
    turns: [
      turn(`${id}-t1`, {
        access: "plan",
        agent: "codex",
        trigger: "asked",
        prompt: {
          text: `Look at ${id}`,
          attachments: [],
          comments: [],
          context: [],
        },
        items: [said(`Answer of ${id}`)],
      }),
    ],
  });
const parent = (...items: Item[]) =>
  session("a", { turns: [turn("t1", { items })] });

const list = () => screen.getByRole("group", { name: "Subagents" });
const row = (name: string | RegExp) =>
  within(list()).getByRole("button", { name });
const tab = () => screen.getByRole("tab", { name: /^Subagents/ });
const back = () => screen.getByRole("button", { name: "Back to subagents" });
const spoken = () =>
  screen
    .getAllByRole("status")
    .map((one) => one.textContent)
    .filter(Boolean);

async function drawTab(
  rows: SessionSummary[],
  items: Item[],
  ...more: ReturnType<typeof chat>[]
) {
  const view = await drawSide([A, ...rows], [parent(...items), ...more]);
  await view.user.click(tab());
  return view;
}

describe("the list", () => {
  it("holds both kinds, and only an asked one says who it is", async () => {
    await drawTab(
      [askedRow("c", { costUsd: 0.12 }), askedRow("d", { costUsd: 0 })],
      [native, asked("c", { summary: "It is fine." }), asked("d")],
    );
    expect(row(/^Explorer/)).toHaveAttribute("aria-expanded", "false");
    expect(row(/^Explorer/)).toHaveTextContent("Done");
    expect(row(/Look at c/)).toHaveTextContent(
      "Codex: Look at cAnother agent, done, $0.120It is fine.",
    );
    expect(row(/Look at c/)).not.toHaveAttribute("aria-expanded");
    expect(row(/Look at d/)).toHaveTextContent(/Another agent, done$/);
  });

  it("says that one waits for the user, on its row and on the tab", async () => {
    await drawTab(
      [askedRow("c", { phase: "waiting", approvals: 1 })],
      [asked("c", { status: "running" })],
    );
    expect(row(/Look at c/)).toHaveTextContent("Another agent, needs you");
    expect(tab()).toHaveAccessibleName(/Another agent needs you/);
    await reports(askedRow("c", { phase: "running" }));
    expect(row(/Look at c/)).toHaveTextContent("Another agent, running");
    expect(tab()).not.toHaveAccessibleName(/needs you/);
  });

  it("unfolds one whose conversation is gone, or isn't there yet", async () => {
    const { user } = await drawTab(
      [],
      [
        asked("c", { summary: "It is fine." }),
        asked("d", { status: "running" }),
        asked("e", { status: "stopped" }),
        asked("f", { status: "failed", summary: "It didn't start." }),
      ],
    );
    await user.click(row(/Look at c/));
    expect(row(/Look at c/)).toHaveAttribute("aria-expanded", "true");
    within(list()).getByText("Its conversation was discarded.");
    within(list()).getByText("It is fine.");
    await user.click(row(/Look at d/));
    within(list()).getByText("Its conversation hasn't started yet.");
    expect(row(/Look at e/)).toHaveTextContent(
      "It was stopped with this turn.",
    );
    // Neither may ever have had one.
    for (const name of [/Look at e/, /Look at f/]) await user.click(row(name));
    expect(
      within(list()).getAllByText("There is no conversation to open."),
    ).toHaveLength(2);
    within(list()).getByText("Its conversation was discarded.");
  });

  it("lists one that works or waits though its turn is gone, after the others", async () => {
    const { user } = await drawTab(
      [
        askedRow("c", { phase: "waiting", approvals: 1 }),
        askedRow("d", { phase: "running" }),
        askedRow("rests"),
      ],
      [native],
      answered("c"),
    );
    const names = () =>
      within(list())
        .getAllByRole("button")
        .map((one) => one.textContent);
    expect(names()).toEqual([
      expect.stringMatching(/^Explorer/),
      "Codex: Look at cAnother agent, needs you",
      "Codex: Look at dAnother agent, running",
    ]);
    expect(
      within(list())
        .getAllByRole("heading")
        .map((one) => one.textContent),
    ).toEqual(["Turn 1", "From a turn that isn't shown"]);
    await user.click(row(/Look at c/));
    await openAll();
    expect(pane()).toHaveTextContent("Answer of c");
  });

  it("has its tab in a narrow window while one waits, whatever the turns show", async () => {
    size.width = 600;
    await drawSide(
      [A, askedRow("c", { phase: "waiting", approvals: 1 })],
      [parent()],
    );
    expect(tab()).toHaveAccessibleName(/Another agent needs you/);
    await reports(askedRow("c"));
    expect(screen.queryByRole("tab", { name: /^Subagents/ })).toBeNull();
  });

  it("keeps the focus on a row whose conversation arrives", async () => {
    await drawTab([], [asked("c", { status: "running" })]);
    act(() => row(/Look at c/).focus());
    await reports(askedRow("c", { phase: "running" }));
    expect(row(/Look at c/)).toHaveFocus();
  });

  it("hands the focus to the next row when the one that has it goes", async () => {
    await drawTab([askedRow("c"), askedRow("d")], [asked("c"), asked("d")]);
    act(() => row(/Look at c/).focus());
    act(() =>
      useAgentStore.setState((s) => ({
        open: {
          ...s.open,
          a: { ...s.open.a, turns: [turn("t1", { items: [asked("d")] })] },
        },
      })),
    );
    expect(row(/Look at d/)).toHaveFocus();
  });
});

describe("the conversation", () => {
  it("opens from its row and leads back to it, by the keys", async () => {
    const { user } = await drawTab(
      [askedRow("c"), askedRow("d")],
      [asked("c"), asked("d")],
      answered("d"),
    );
    act(() => row(/Look at c/).focus());
    await user.keyboard("{ArrowDown}{Enter}");
    expect(back()).toHaveFocus();
    await openAll();
    expect(back()).toHaveFocus();
    expect(useAgentStore.getState().sideId).toBe("d");
    within(pane()).getByRole("heading", { name: "Codex: Look at d" });
    const first = within(pane()).getByRole("group", { name: "Look at d" });
    within(first).getByText("Another agent");
    expect(within(first).queryByText("You")).toBeNull();
    expect(pane()).toHaveTextContent("Answer of d");
    within(pane()).getByRole("textbox", { name: "Ask another question" });
    await user.keyboard("{Enter}");
    expect(row(/Look at d/)).toHaveFocus();
    expect(useAgentStore.getState().sideId).toBeNull();
  });

  it("shows paths from the folder it works in, which is the asker's", async () => {
    const path = "C:/worktrees/a/src/total.ts";
    const step: Item = {
      type: "tool",
      id: "r",
      tool: "read",
      title: path,
      target: path,
      status: "done",
      stoppable: false,
    };
    const { user } = await drawTab([askedRow("c")], [asked("c")]);
    const conversation = answered("c");
    shelve({
      ...conversation,
      phase: "waiting",
      turns: conversation.turns.map((one) => ({ ...one, items: [step] })),
      requests: [approval({ turnId: "c-t1", cwd: "C:/worktrees/a" })],
    });
    await user.click(row(/Look at c/));
    await openAll();
    expect(pane()).toHaveTextContent("src/total.ts");
    expect(pane()).not.toHaveTextContent("C:/worktrees");
    // Nor is that folder one worth a line on its card.
    expect(within(pane()).queryByText("Runs in")).toBeNull();
  });

  it("puts the focus on the card that waits", async () => {
    const { user } = await drawTab(
      [askedRow("c", { phase: "waiting", approvals: 1 })],
      [asked("c", { status: "running" })],
    );
    shelve({
      ...answered("c"),
      phase: "waiting",
      requests: [approval({ turnId: "c-t1" })],
    });
    await user.click(row(/Look at c/));
    expect(back()).toHaveFocus();
    await openAll();
    expect(document.activeElement?.closest("[data-agent-request-card]")).toBe(
      pane().querySelector("[data-agent-request-card]"),
    );
  });

  it("doesn't take the focus from a box the user went on to", async () => {
    const { user } = await drawTab([askedRow("c")], [asked("c")]);
    await user.click(row(/Look at c/));
    const box = screen.getByRole("textbox", { name: "Message to the agent" });
    await user.click(box);
    shelve(answered("c"));
    await openAll();
    expect(pane()).toHaveTextContent("Answer of c");
    expect(box).toHaveFocus();
  });

  it("brings its answer into the session's box under its name", async () => {
    const { user } = await drawTab(
      [askedRow("c")],
      [asked("c")],
      answered("c"),
    );
    await user.click(row(/Look at c/));
    await openAll();
    const add = () =>
      within(pane()).getByRole("button", { name: "Add to chat" });
    await user.click(add());
    expect(draftOf("a").context).toEqual([
      { type: "quote", title: "Codex's answer", body: "Answer of c" },
    ]);
    expect(add()).toHaveAttribute("aria-disabled", "true");
  });

  it("is discarded with its own words, and its row stays", async () => {
    fake.answers.sessionHasWork = false;
    const { user } = await drawTab(
      [askedRow("c")],
      [asked("c")],
      answered("c"),
    );
    await user.click(row(/Look at c/));
    await openAll();
    await user.click(
      within(pane()).getByRole("button", { name: "Discard conversation" }),
    );
    await act(flush);
    const prompt = await screen.findByRole("dialog");
    expect(prompt).toHaveTextContent("Discard this conversation?");
    expect(prompt).toHaveTextContent(
      "Deletes what the other agent was asked and what it answered here. The session stays as it is.",
    );
    await user.click(within(prompt).getByRole("button", { name: "Discard" }));
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    await act(async () => {
      emit({ kind: "removed", id: "c" });
      await callsOf("discardSession").at(-1)?.resolve(null);
      await flush();
    });
    expect(row(/Look at c/)).toHaveAttribute("aria-expanded", "false");
    expect(row(/Look at c/)).toHaveFocus();
  });

  it("goes only once the prompt has given the focus back", async () => {
    fake.answers.sessionHasWork = false;
    const { user } = await drawTab(
      [askedRow("c")],
      [asked("c")],
      answered("c"),
    );
    await user.click(row(/Look at c/));
    await openAll();
    const button = within(pane()).getByRole("button", {
      name: "Discard conversation",
    });
    await user.click(button);
    await act(flush);
    const atCall: (Element | null)[] = [];

    const prompt = await screen.findByRole("dialog");
    const stop = useAgentStore.subscribe(({ busy }) => {
      if (busy.c === "discard") atCall.push(document.activeElement);
    });
    await user.click(within(prompt).getByRole("button", { name: "Discard" }));
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    stop();
    expect(atCall[0]).toBe(button);
  });

  it("can't be discarded while it works", async () => {
    const { user } = await drawTab(
      [askedRow("c", { phase: "running" })],
      [asked("c", { status: "running" })],
      { ...answered("c"), phase: "running" },
    );
    await user.click(row(/Look at c/));
    await openAll();
    const button = within(pane()).getByRole("button", {
      name: "Discard conversation",
    });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("The agent is still working.");
    within(pane()).getByRole("button", { name: "Stop" });
  });

  it("opens in the tab of a copy that names it", async () => {
    const copy = summary("f", {
      title: "A copy",
      links: [{ type: "forkOf", sessionId: "a" }],
    });
    const { user } = await drawSide(
      [copy, A, askedRow("c")],
      [session("f", { turns: [turn("t1", { items: [asked("c")] })] })],
      { active: "f" },
    );
    shelve(answered("c"));
    await user.click(tab());
    await user.click(row(/Look at c/));
    await openAll();
    expect(useAgentStore.getState().activeId).toBe("f");
    expect(pane()).toHaveTextContent("Answer of c");
    fake.answers.sessionHasWork = false;
    await user.click(
      within(pane()).getByRole("button", { name: "Discard conversation" }),
    );
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "The session stays as it is. It also goes from “Fix the cart”.",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
  });
});

describe("every way in", () => {
  it("leads to the Subagents tab, and a side chat to its own", async () => {
    await drawSide(
      [A, askedRow("c"), chatRow("s", "a")],
      [parent(asked("c")), answered("c"), chat("s")],
    );
    // A notification, a link, the search and the palette all select it.
    await act(async () => {
      useAgentStore.getState().setActive("c");
      await flush();
    });
    await openAll();
    expect(useAgentStore.getState().activeId).toBe("a");
    expect(tab()).toHaveAttribute("aria-selected", "true");
    expect(back()).toHaveFocus();
    expect(pane()).toHaveTextContent("Answer of c");
    await act(async () => {
      useAgentStore.getState().setActive("s");
      await flush();
    });
    await openAll();
    expect(screen.getByRole("tab", { name: /^Side chat/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(pane()).toHaveTextContent("Answer of s");
  });

  it("goes by the timeline's row too, in a narrow window as well", async () => {
    size.width = 600;
    const { user } = await drawSide(
      [A, askedRow("c", { phase: "waiting", questions: 1 })],
      [parent(native, asked("c", { status: "running" })), answered("c")],
    );
    expect(tab()).toHaveAccessibleName(/Another agent needs you/);
    screen.getByText("Needs you");
    await user.click(
      screen.getByRole("button", { name: "Open Codex: Look at c" }),
    );
    await openAll();
    expect(tab()).toHaveAttribute("aria-selected", "true");
    expect(back()).toHaveFocus();
    expect(pane()).toHaveTextContent("Answer of c");
  });

  it("isn't counted among the side chats", async () => {
    const { user } = await drawSide(
      [A, askedRow("c", { unread: true })],
      [parent(asked("c"))],
    );
    const side = screen.getByRole("tab", { name: /^Side chat/ });
    expect(side).toHaveAccessibleName("Side chat");
    await user.click(side);
    screen.getByRole("textbox", { name: "Ask a question" });
    expect(pane()).not.toHaveTextContent("Look at c");
  });
});

describe("a screen reader", () => {
  const waiting = (count: number) =>
    askedRow("c", { phase: "waiting", approvals: count });
  const WORDS =
    "Codex, which this session asked, needs your answer. It stands under Subagents.";

  it("hears of each request once, from the session's half", async () => {
    await drawSide(
      [A, askedRow("c", { phase: "running" })],
      [parent(asked("c", { status: "running" }))],
    );
    expect(spoken()).not.toContain(WORDS);
    await reports(waiting(1));
    expect(spoken()).toContain(WORDS);
    await reports({ ...waiting(1), title: "Renamed" });
    expect(spoken()).toContain(WORDS);
    await reports(waiting(2));
    expect(spoken()).toContain(`${WORDS}${String.fromCharCode(0xa0)}`);
  });

  it("hears it from the conversation while that is on screen", async () => {
    const { user } = await drawTab(
      [askedRow("c", { phase: "running" })],
      [asked("c", { status: "running" })],
      { ...answered("c"), phase: "running", turns: [running("c-t1")] },
    );
    await user.click(row(/Look at c/));
    await openAll();
    await act(async () => {
      channelOf("c").emit({
        kind: "requestOpened",
        request: approval({ turnId: "c-t1" }),
      } as never);
      emit({ kind: "upserted", summary: waiting(1) });
      await flush();
    });
    const heard = spoken().join(" ");
    expect(heard).not.toContain(WORDS);
    expect(heard).toContain("Another agent: ");
  });
});

describe("the words", () => {
  const child = (change: Partial<SessionSummary>) => askedRow("c", change);
  it.each<[SubagentStatus, SessionSummary | undefined, string]>([
    ["running", undefined, "running"],
    ["running", child({ phase: "running" }), "running"],
    ["running", child({ phase: "waiting", questions: 1 }), "needs you"],
    ["done", child({}), "done"],
    ["done", child({ phase: "running" }), "working"],
    ["done", child({ phase: "waiting", approvals: 1 }), "needs you"],
    ["failed", child({}), "failed"],
    ["stopped", undefined, "stopped"],
  ])("%s, with its session as it is: %#", (status, one, word) => {
    expect(askedState(status, one).word).toBe(word);
  });

  it("name an end without an answer only for a stopped one", () => {
    expect(askedSaid("stopped", undefined)).toBe(
      "It was stopped with this turn.",
    );
    expect(askedSaid("stopped", "It took longer.")).toBe("It took longer.");
    expect(askedSaid("done", undefined)).toBeUndefined();
  });
});
