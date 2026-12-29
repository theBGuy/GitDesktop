// Another agent takes a session over: what the page says until its first turn, and what the
// change takes along.
import "./fixtures/agent/composer-mocks";
import { act, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Access,
  Agent,
  Conversation,
  Isolation,
  PageEvent,
  SessionRecord,
  Snapshot,
} from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { useContainerStatus } from "@/lib/ai/sandbox-queries";
import { readAgentCommands } from "@/lib/git/api";
import { useUiStore } from "@/lib/stores/ui";
import { SERVERS } from "./fixtures/agent/composer-client";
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
  planSession,
  question,
  queued,
  running,
  session,
  turn,
  unable,
} from "./fixtures/agent/composer-sessions";
import { fake } from "./fixtures/agent/store-harness";
import { REPO, worktree } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const FOLDER = worktree("a").path;
const REMOTE = ["docs", "tickets", "wiki"].map((id) => ({
  ...SERVERS[0],
  id,
  name: id,
  transport: "http",
}));
const settings = { mcpServers: [...SERVERS, ...REMOTE] } as never;

type Change = Omit<Partial<Snapshot>, "record"> & {
  record?: Partial<SessionRecord>;
};
/** Claude had the last turn, and Codex is picked for the next. */
const switched = ({ record, ...change }: Change = {}) =>
  session("a", { ...change, record: { agent: "codex", ...record } });
const busy = (change: Change = {}) =>
  switched({ phase: "running", turns: [running("t1")], ...change });
const memory = (cwd = FOLDER): Partial<Record<Agent, Conversation>> => ({
  codex: { id: "c", nativeId: "native", cwd },
});
const open = { ...question(), blocking: false };

/** The line under the box, or null. */
const note = () =>
  screen
    .getAllByRole("status")
    .map((one) => one.textContent?.trim() ?? "")
    .find((one) => /takes over when|Your next message goes to/.test(one)) ??
  null;

const pickAgent = async (user: UserEvent, name: string) => {
  await user.click(button(/^Agent and model/));
  await user.click(await screen.findByRole("combobox", { name: "Agent" }));
  await user.click(await screen.findByRole("option", { name }));
  await act(flush);
};

const NEXT = "Your next message goes to Codex.";
const TOLD = "It gets a summary of this conversation.";

describe("the note under the box", () => {
  it.each<[string, Snapshot, string | null]>([
    ["nothing while one agent has it all", session("a"), null],
    ["nothing before a first turn", switched({ turns: [] }), null],
    ["who comes next", switched(), `${NEXT} ${TOLD}`],
    [
      "that it waits for the one that works",
      busy(),
      `Codex takes over when Claude has finished. ${TOLD}`,
    ],
    ...(["stopping", "committing"] as const).map(
      (phase): [string, Snapshot, string] => [
        `that it waits for one that is ${phase}`,
        busy({ phase }),
        `Codex takes over when Claude has finished. ${TOLD}`,
      ],
    ),
    [
      "that it remembers its part",
      switched({ record: { conversations: memory() } }),
      `${NEXT} It remembers its own part and gets a summary of the rest.`,
    ],
    [
      "one queued message",
      switched({ queue: [queued("q")], paused: "restart" }),
      `${NEXT} ${TOLD} The queued message goes to Codex too.`,
    ],
    [
      "three of them",
      busy({ queue: ["q", "r", "s"].map((id) => queued(id)) }),
      `Codex takes over when Claude has finished. ${TOLD} The 3 queued messages go to Codex too.`,
    ],
    [
      "a question that doesn't block",
      switched({ requests: [open] }),
      `${NEXT} ${TOLD} Claude's open question closes then.`,
    ],
    [
      "two of them",
      switched({ requests: [open, { ...open, id: "ask-3" }] }),
      `${NEXT} ${TOLD} Claude's open questions close then.`,
    ],
    [
      "nothing of a question that holds the turn",
      busy({ phase: "waiting", requests: [question()] }),
      `Codex takes over when Claude has finished. ${TOLD}`,
    ],
    [
      "a server it can't use",
      switched({ record: { mcpServers: ["github", "docs"] } }),
      `${NEXT} ${TOLD} Codex can't use docs. It stays picked for the other agents.`,
    ],
    [
      "several of them",
      switched({ record: { mcpServers: ["docs", "tickets", "wiki"] } }),
      `${NEXT} ${TOLD} Codex can't use docs, tickets and wiki. They stay picked for the other agents.`,
    ],
    [
      "all of it at once",
      busy({
        requests: [open],
        queue: [queued("q")],
        record: { conversations: memory(), mcpServers: ["docs", "wiki"] },
      }),
      [
        "Codex takes over when Claude has finished.",
        "It remembers its own part and gets a summary of the rest.",
        "The queued message goes to Codex too.",
        "Claude's open question closes then.",
        "Codex can't use docs and wiki. They stay picked for the other agents.",
      ].join(" "),
    ],
    [
      "nothing where nothing can be sent",
      switched({ record: { kept: true } }),
      null,
    ],
    ["nothing in the other window", switched({ heldElsewhere: true }), null],
    [
      "nothing for a turn the user went back past",
      switched({
        turns: [turn("t1", { agent: "codex" }), turn("t2", { hidden: true })],
      }),
      null,
    ],
  ])("says %s", async (_, one, says) => {
    await drawComposer([one], { settings });
    expect(note()).toBe(says);
  });

  it("names no server this repository doesn't have", async () => {
    const off = { ...REMOTE[1], repoOverrides: { [REPO]: "off" } };
    await drawComposer(
      [switched({ record: { mcpServers: ["docs", "tickets"] } })],
      { settings: { mcpServers: [REMOTE[0], off] } as never },
    );
    expect(note()).toMatch(/Codex can't use docs[.] It stays picked/);
  });

  it("is there for a screen reader before it says something", async () => {
    const { user } = await drawComposer([session("a")]);
    const lines = () => screen.getAllByRole("status");
    const lineOf = (text: RegExp) =>
      screen.getByText(text).closest<HTMLElement>("[role=status]");
    const before = lines();
    await happens("a", { kind: "sessionPatched", patch: { agent: "codex" } });
    const line = lineOf(/Your next message goes to/);
    expect(before).toContain(line);
    delete fake.answers.agentCapabilities;
    await user.click(button(/^Agent and model/));
    await user.click(await screen.findByRole("combobox", { name: "Agent" }));
    const option = await screen.findByRole("option", { name: /Copilot/ });
    const inside = [...document.querySelectorAll("[role=status]")];
    await user.click(option);
    await act(flush);
    const check = lineOf(/^Checking what/);
    expect(inside).toContain(check);
    // jsdom has no styles, so a class that hides them is told by its name.
    for (const one of [line, check])
      expect(one?.className).not.toMatch(/hidden/);
  });

  it("doesn't say what was answered already closes", async () => {
    await drawComposer([switched({ requests: [open] })]);
    act(() => useAgentStore.setState({ answered: { a: [open.id] } }));
    expect(note()).toBe(`${NEXT} ${TOLD}`);
  });

  it.each<[string, boolean, string]>([
    ["follows", true, "It remembers its own part and gets a summary"],
    ["can't follow", false, TOLD],
  ])("knows an agent that %s to another folder", async (_, moves, says) => {
    fake.answers.agentCapabilities = able({ moveFolder: moves });
    await drawComposer([
      switched({ record: { conversations: memory("C:/repos/shop") } }),
    ]);
    expect(note()).toContain(says);
  });

  it("promises no memory while the agent hasn't said, or once Edit is picked", async () => {
    const plan = planSession("a", {
      record: { agent: "codex", conversations: memory(REPO) },
    });
    delete fake.answers.agentCapabilities;
    await drawComposer([plan]);
    expect(note()).toMatch(/It remembers its own part/);
    setDraft("a", { start: { access: "edit" } });
    await act(flush);
    expect(note()).toBe(NEXT);
    for (const one of fake.calls)
      if (one.name === "agentCapabilities")
        await act(async () => {
          await one.resolve(able({ moveFolder: false }));
          await flush();
        });
    expect(note()).toBe(`${NEXT} ${TOLD}`);
  });

  it("names every tool for an agent that takes none", async () => {
    fake.answers.agentCapabilities = unable(["mcp"]);
    const { user } = await drawComposer([
      switched({ record: { agent: "antigravity", mcpServers: ["github"] } }),
    ]);
    expect(note()).toMatch(
      /Antigravity can't use github\. It stays picked for the other agents\.$/,
    );
    await user.click(button(/^Agent and model/));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
  });

  it("goes with the new agent's first turn, and stands in for the old mark", async () => {
    const { user } = await drawComposer([
      session("a", { phase: "running", turns: [running("t1")] }),
    ]);
    await pickAgent(user, "Codex");
    await happens("a", { kind: "sessionPatched", patch: { agent: "codex" } });
    const nextTurn = ["agent", "model", "effort"];
    await happens("a", { kind: "nextTurnChanged", nextTurn });
    expect(note()).toMatch(/^Codex takes over when Claude has finished/);
    expect(screen.queryByText("from the next turn")).toBeNull();
    await happens(
      "a",
      { kind: "turnEnded", turnId: "t1", outcome: "done" },
      { kind: "phaseChanged", phase: "idle" },
    );
    expect(note()).toMatch(/^Your next message goes to Codex/);
    await happens(
      "a",
      { kind: "turnStarted", turn: { ...running("t2"), agent: "codex" } },
      { kind: "nextTurnChanged", nextTurn: [] },
    );
    expect(note()).toBeNull();
  });

  it("leaves the permission its own mark, also when the old agent is picked again", async () => {
    const { user } = await drawComposer([
      session("a", { phase: "running", turns: [running("t1")] }),
    ]);
    // Throws when there is more than one.
    const markStands = () => {
      const mark = screen.getByText("from the next turn");
      const place = button(/^Permission/).compareDocumentPosition(mark);
      expect(place & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    };
    await pickAgent(user, "Codex");
    await happens("a", { kind: "sessionPatched", patch: { agent: "codex" } });
    const nextTurn = ["agent", "model", "effort", "permission"];
    await happens("a", { kind: "nextTurnChanged", nextTurn });
    expect(note()).toMatch(/^Codex takes over when Claude has finished/);
    markStands();
    await answer("configureSession", { now: [], nextTurn });
    await user.keyboard("{Escape}");
    await act(flush);
    await pickAgent(user, "Claude");
    await happens(
      "a",
      { kind: "sessionPatched", patch: { agent: "claude" } },
      { kind: "nextTurnChanged", nextTurn: ["permission"] },
    );
    expect(note()).toBeNull();
    markStands();
  });

  it("reads out one sentence at a time", async () => {
    await drawComposer([busy()]);
    const line = screen.getByText(/takes over when/).closest("[role=status]");
    expect(line).toHaveAttribute("aria-atomic", "false");
    const first = screen.getByText(/takes over when/);
    await happens("a", { kind: "queueChanged", queue: [queued("q")] });
    expect(screen.getByText(/takes over when/)).toBe(first);
    expect(screen.getByText(/^The queued message goes/)).toBeVisible();
  });
});

describe("a message while the old agent works", () => {
  const delivered = () =>
    sent("sendToSession").map(([, prompt, how]) => [
      (prompt as { text: string }).text,
      how,
    ]);

  it("waits for the new one, or steers the old one when that is picked", async () => {
    const { user } = await drawComposer([busy()]);
    expect(box()).toHaveAttribute(
      "placeholder",
      "Goes to Codex when Claude has finished…",
    );
    await user.type(box(), "Then the tests{Enter}");
    await answer("sendToSession", "queued");
    expect(delivered()).toEqual([["Then the tests", "queue"]]);
    await user.type(box(), "Not that file");
    expect(button("Queue")).toBeVisible();
    await pickIn(user, "Other ways to send", "Steer Claude now");
    expect(delivered().at(-1)).toEqual(["Not that file", "steer"]);
  });

  it.each<[string, (user: UserEvent) => Promise<void>]>([
    [
      "the pointer",
      (user) => pickIn(user, "Other ways to send", "Steer Claude now"),
    ],
    [
      "the keyboard",
      async (user) => {
        act(() => button("Other ways to send").focus());
        await user.keyboard("{Enter}");
        const row = await screen.findByRole("menuitem", {
          name: "Steer Claude now",
        });
        await vi.waitFor(() => expect(row).toHaveFocus());
        await user.keyboard("{Enter}");
        await act(flush);
      },
    ],
  ])(
    "stays in the box with its files when %s steered too late",
    async (_, steer) => {
      const { user } = await drawComposer([busy()]);
      const attachments = [
        { id: "f1", name: "a.txt", mime: "text/plain", bytes: 1 },
      ];
      setDraft("a", { attachments });
      await user.type(box(), "Not that file");
      await steer(user);
      expect(delivered()).toEqual([["Not that file", "steer"]]);
      // On its way it can't be changed, and no second press sends it again.
      box().focus();
      await user.keyboard("!{Enter}");
      expect(notice()).toContain("Wait until the last step is done.");
      expect(delivered()).toHaveLength(1);
      await refuse("sendToSession");
      expect([box().value, unsent()]).toEqual(["Not that file", []]);
      expect(draftOf("a").attachments).toEqual(attachments);
      await steer(user);
      await answer("sendToSession", "steered");
      expect([box().value, draftOf("a")]).toEqual(["", undefined]);
    },
  );

  it("takes focus back when the way to steer goes", async () => {
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "Not that file");
    act(() => button("Other ways to send").focus());
    await happens("a", {
      kind: "connectionChanged",
      capabilities: unable(["steer"]),
      heldElsewhere: false,
    });
    expect(noButton("Other ways to send")).toBe(true);
    expect(box()).toHaveFocus();
  });

  it("is written out by the commands of the agent it goes to", async () => {
    vi.mocked(readAgentCommands).mockImplementation((async (
      _: string,
      agent: string,
    ) => [
      {
        name: "tidy",
        description: "",
        prompt: `Tidy for ${agent}.`,
        kind: "command",
        scope: "project",
      },
    ]) as never);
    const { user } = await drawComposer([busy()]);
    await user.type(box(), "/tidy ");
    await act(flush);
    await pickIn(user, "Other ways to send", "Steer Claude now");
    await answer("sendToSession", "steered");
    await user.type(box(), "/tidy ");
    await act(flush);
    await user.keyboard("{Enter}");
    await act(flush);
    expect(delivered()).toEqual([
      ["Tidy for claude.", "steer"],
      ["Tidy for codex.", "queue"],
    ]);
  });

  it("goes out again the same way from above the box", async () => {
    const { user } = await drawComposer([busy()]);
    const row = {
      ...{ id: "u", attachments: [], comments: [], context: [] },
      text: "Later",
      why: "failed",
    };
    setDraft("a", { unsent: [row] } as never);
    await press(user, /^Send again/);
    expect(delivered()).toEqual([["Later", "queue"]]);
  });
});

describe("a queued message while the old agent works", () => {
  const queue = [queued("one"), queued("two")];

  it("is sent next, not now", async () => {
    const { user } = await drawComposer([busy({ queue })]);
    expect(noButton(/^Send now/)).toBe(true);
    expect(button("Send next: Message one")).toHaveAccessibleDescription(
      "This is next already.",
    );
    await press(user, "Send next: Message one");
    expect(sent("changeQueue")).toEqual([]);
    await press(user, "Send next: Message two");
    expect(sent("changeQueue")).toEqual([["a", { op: "sendNow", id: "two" }]]);
  });

  it("is sent next for the same agent too, when it can't be steered", async () => {
    await drawComposer([
      session("a", {
        queue,
        phase: "running",
        turns: [running("t1")],
        capabilities: unable(["steer"]),
      }),
    ]);
    expect(button("Send next: Message one")).toHaveAccessibleDescription(
      "This is next already.",
    );
    expect(button("Send next: Message two")).toBeEnabled();
  });

  it.each<[string, Snapshot, string]>([
    ["the queue is paused", busy({ queue, paused: "restart" }), "Send next"],
    [
      "the queue is paused for an agent that can't be steered",
      session("a", {
        queue,
        paused: "stopped",
        phase: "running",
        turns: [running("t1")],
        capabilities: unable(["steer"]),
      }),
      "Send next",
    ],
    ["the turn stops", busy({ queue, phase: "stopping" }), "Send next"],
    ["nothing runs", switched({ queue, paused: "restart" }), "Send now"],
    [
      "the same agent works",
      session("a", { queue, phase: "running", turns: [running("t1")] }),
      "Send now",
    ],
  ])("the first can still be pressed when %s", async (_, one, name) => {
    await drawComposer([one]);
    expect(button(`${name}: Message one`)).not.toHaveAttribute("aria-disabled");
  });
});

it.each<[string, Agent, string]>([
  ["keeps it", "claude", "Claude keeps this conversation"],
  ["gets a summary", "codex", "Codex gets a summary of this conversation"],
])("says at a ready plan that the agent %s", async (_, agent, says) => {
  await drawComposer([planSession("a", { record: { agent } })]);
  expect(screen.getByText(`${says} and starts editing.`)).toBeVisible();
});

describe("going back to an agent", () => {
  const used = (agent: Agent, model: string, effort: string, id: string) =>
    turn(id, { agent, model, effort });
  const turns = [
    used("claude", "opus", "high", "t1"),
    used("claude", "sonnet", "low", "t2"),
    used("codex", "gpt-x", "medium", "t3"),
    { ...used("claude", "haiku", "max", "t4"), hidden: true },
  ];

  it("brings its last model and effort here, and no looser permission", async () => {
    const { user } = await drawComposer([
      session("a", {
        turns,
        record: { agent: "codex", model: "gpt-x", permission: "askAll" },
      }),
    ]);
    await pickAgent(user, "Claude");
    expect(sent("configureSession")).toEqual([
      ["a", { agent: "claude", model: "sonnet", effort: "low" }],
    ]);
  });

  it("brings what was picked for it here and never had a turn", async () => {
    const { user } = await drawComposer([
      session("a", {
        turns,
        record: { agent: "claude", model: "haiku", effort: "max" },
      }),
      session("b", { turns, record: { agent: "codex" } }),
    ]);
    await pickAgent(user, "Codex");
    await answer("configureSession", { now: ["agent"], nextTurn: [] });
    await happens("a", {
      kind: "sessionPatched",
      patch: { agent: "codex", model: "gpt-x", effort: "medium" },
    });
    await user.keyboard("{Escape}");
    await act(flush);
    await pickAgent(user, "Claude");
    expect(sent("configureSession").at(-1)).toEqual([
      "a",
      { agent: "claude", model: "haiku", effort: "max" },
    ]);
    // Another session's own agents were never set to that.
    await user.keyboard("{Escape}");
    await show(session("b", { turns, record: { agent: "codex" } }));
    await pickAgent(user, "Claude");
    expect(sent("configureSession").at(-1)).toEqual([
      "b",
      { agent: "claude", model: "sonnet", effort: "low" },
    ]);
  });

  it("brings none for one that never worked here", async () => {
    const { user } = await drawComposer([
      session("a", { turns, record: { agent: "codex", model: "gpt-x" } }),
    ]);
    await pickAgent(user, "GitHub Copilot");
    expect(sent("configureSession")).toEqual([["a", { agent: "copilot" }]]);
  });

  it("says nothing once the agent that works is picked again", async () => {
    const works = { ...running("t1"), model: "opus", effort: "high" };
    const nextTurn = ["agent", "model", "effort"];
    const { user } = await drawComposer([busy({ turns: [works], nextTurn })]);
    expect(note()).toMatch(/^Codex takes over when Claude has finished/);
    await pickAgent(user, "Claude");
    expect(sent("configureSession")).toEqual([
      ["a", { agent: "claude", model: "opus", effort: "high" }],
    ]);
    // The page can draw between the two.
    for (const event of [
      { kind: "sessionPatched", patch: { agent: "claude" } },
      { kind: "nextTurnChanged", nextTurn: [] },
    ] satisfies PageEvent[]) {
      await happens("a", event);
      expect(note()).toBeNull();
      expect(screen.queryByText("from the next turn")).toBeNull();
    }
  });

  it("brings them to a plan it starts to edit from", async () => {
    const plan = planSession("a");
    const { user } = await drawComposer([
      {
        ...plan,
        turns: [
          turn("t0", { agent: "codex", model: "gpt-x", effort: "high" }),
          ...plan.turns,
        ],
      },
    ]);
    await pickIn(user, "Use another agent", "Codex");
    expect(writes()).toEqual([]);
    await press(user, "Start editing with Codex");
    expect(writes()).toEqual(["startEditingSession"]);
    await answer("startEditingSession");
    expect(sent("configureSession")).toEqual([
      ["a", { model: "gpt-x", effort: "high" }],
    ]);
    await answer("configureSession", { now: [], nextTurn: [] });
    expect(writes().at(-1)).toBe("sendToSession");
  });
});

it("keeps the tools the new agent can't use through a tick", async () => {
  const { user } = await drawComposer(
    [switched({ record: { mcpServers: ["docs", "github"] } })],
    { settings },
  );
  const tick = async (name: string) => {
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("checkbox", { name }));
    return sent("configureSession").at(-1)?.[1];
  };
  await user.click(button(/^Agent and model/));
  expect(screen.queryByRole("checkbox", { name: "docs" })).toBeNull();
  expect(await tick("browser")).toEqual({
    mcpServers: ["docs", "github", "browser"],
  });
  expect(await tick("github")).toEqual({ mcpServers: ["docs"] });
});

it("shows no memory of the agent that isn't next", async () => {
  const meter = { context: { used: 50, window: 100 } };
  const said = /of the agent's memory for this conversation/;
  await drawComposer([session("a", { meter }), { ...session("b"), meter }]);
  expect(screen.getByText(said)).toBeInTheDocument();
  await happens("a", { kind: "sessionPatched", patch: { agent: "codex" } });
  expect(screen.queryByText(said)).toBeNull();
});

describe("a session in a container", () => {
  const contained = (change: Change = {}) =>
    switched({
      ...change,
      record: { isolation: "container", ...change.record },
    });
  const image = {
    runtime: "docker",
    ready: true,
    imagePresent: true,
    imageMatches: true,
  };
  const status = (data: object) =>
    vi.mocked(useContainerStatus).mockReturnValue({ data } as never);

  it("takes no agent that has no container form, and asks nobody", async () => {
    status(image);
    const isolation: Isolation = "container";
    const { user } = await drawComposer([
      session("a", { record: { isolation } }),
    ]);
    fake.log.length = 0;
    await pickAgent(user, "Antigravity");
    expect(
      screen.getByText(
        "Antigravity runs on this computer only, not in a container. This session stays in its container.",
      ),
    ).toBeVisible();
    expect(noButton(/^Switch to/)).toBe(true);
    expect(fake.log).toEqual([]);
  });

  it("drops the check of the agent picked before that one", async () => {
    status(image);
    delete fake.answers.agentCapabilities;
    const { user } = await drawComposer([
      session("a", { record: { isolation: "container" } }),
    ]);
    await user.click(button(/^Agent and model/));
    for (const name of ["Codex", "Antigravity"]) {
      await user.click(await screen.findByRole("combobox", { name: "Agent" }));
      await user.click(await screen.findByRole("option", { name }));
      await vi.waitFor(() => expect(screen.queryByRole("option")).toBeNull());
      await act(flush);
    }
    expect(sent("agentCapabilities").at(-1)?.[0]).toBe("codex");
    await answer("agentCapabilities", able());
    expect(sent("configureSession")).toEqual([]);
    expect(
      screen.getByText(/^Antigravity runs on this computer only/),
    ).toBeVisible();
  });

  it("says when the image lacks the new agent, with a way there", async () => {
    status(image);
    const openSettings = vi.fn();
    useUiStore.setState({ openSettings });
    const lacks = /^The agent image was built without Codex/;
    const { user } = await drawComposer([contained()], {
      settings: { agentImageProviders: ["claude"] } as never,
    });
    expect(screen.getByText(lacks)).toBeVisible();
    await press(user, "Set up in Settings…");
    expect(openSettings).toHaveBeenCalledWith("ai", "agent-sandbox");
    await show(session("b", { record: { isolation: "container" } }));
    expect(screen.queryByText(lacks)).toBeNull();
  });

  it("says nothing of the container on this computer", async () => {
    status({ runtime: null });
    await drawComposer([switched()], {
      settings: { agentIsolation: "container" } as never,
    });
    expect(screen.queryByText(/container/)).toBeNull();
  });
});

it("keeps an approval with the agent that asked", async () => {
  const access: Access = "edit";
  const { user } = await drawComposer(
    [
      busy({
        phase: "waiting",
        requests: [approval()],
        record: { access },
      }),
    ],
    { withCards: true },
  );
  expect(box().placeholder).toMatch(/to answer Claude…$/);
  await user.type(box(), "No, not now{Enter}");
  expect(sent("replyToRequest")).toEqual([
    ["a", "ask-1", { type: "decline", feedback: "No, not now" }],
  ]);
});
