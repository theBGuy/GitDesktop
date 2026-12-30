// No note of an agent goes unseen, whatever it is about.
import "./fixtures/agent/composer-mocks";
import { act, cleanup, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { reloadNotesRead } from "@/features/agent/composer/notes-read";
import type { Capabilities, Permission } from "@/features/agent/contract";
import {
  button,
  drawComposer,
  flush,
  happens,
  NEW,
  pickIn,
  press,
  resetComposer,
  setDraft,
  show,
  shown,
} from "./fixtures/agent/composer-harness";
import {
  able,
  planSession,
  researchSession,
  session,
} from "./fixtures/agent/composer-sessions";
import { fake } from "./fixtures/agent/store-harness";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const says = (...notes: [string, string][]): Capabilities =>
  able({ notes: notes.map(([feature, text]) => ({ feature, text })) });
const MADE_UP: [string, string] = [
  "moonPhase",
  "It runs commands at full moon.",
];
const LATER: [string, string] = ["tides", "It also runs them at high tide."];
const changed = (capabilities: Capabilities) =>
  happens("a", {
    kind: "connectionChanged",
    capabilities,
    heldElsewhere: false,
  });
const open = async (user: UserEvent, name: RegExp) => {
  await user.click(button(name));
  return screen.findByRole("menu");
};
const mark = () => document.querySelector("[data-new-note]");

it.each(["a new session", "a session"])(
  "%s: a note about anything stands in the permission menu",
  async (where) => {
    const capabilities = says(MADE_UP);
    fake.answers.agentCapabilities = capabilities;
    const { user } = await drawComposer(
      where === "a session" ? [session("a", { capabilities })] : [],
    );
    // The first one of all is new too.
    expect(mark()).not.toBeNull();
    const menu = await open(user, /^Permission: Accept edits, new note$/);
    expect(within(menu).getByText("About Claude here")).toBeVisible();
    expect(within(menu).getByText(MADE_UP[1])).toBeVisible();
    expect(menu).toHaveAccessibleDescription(MADE_UP[1]);
  },
);

it.each(["a new session", "a session"])(
  "%s: shows it where nothing asks for a permission, too",
  async (where) => {
    const capabilities = says(MADE_UP);
    fake.answers.agentCapabilities = capabilities;
    const { user } = await drawComposer(
      where === "a session" ? [researchSession("a", { capabilities })] : [],
    );
    if (where === "a new session") await user.click(button("Plan"));
    await act(flush);
    const menu = await open(user, /^Notes: About Claude here, new note$/);
    expect(within(menu).getByText(MADE_UP[1])).toBeVisible();
  },
);

it("says a sentence that has several names once", async () => {
  const errors = vi.spyOn(console, "error");
  const TWICE = "Codex can read files outside this repository.";
  const capabilities = says(
    ["reads", TWICE],
    ["plan", TWICE],
    ["editFreely", TWICE],
    ["mcp", TWICE],
  );
  fake.answers.agentCapabilities = capabilities;
  const { user } = await drawComposer([planSession("a", { capabilities })]);
  expect(screen.getAllByText(TWICE)).toHaveLength(1);
  const menu = await open(user, /^Notes: About Claude here/);
  expect(within(menu).getAllByText(TWICE)).toHaveLength(1);
  await user.keyboard("{Escape}");
  await pickIn(user, "Use another agent", "Codex");
  const [bar] = screen.getAllByRole("group", { name: "The plan is ready" });
  // The plan's own agent says it, and the next one.
  expect(within(bar).getAllByText(TWICE)).toHaveLength(2);
  expect(
    errors.mock.calls.filter(([one]) => /same key/.test(String(one))),
  ).toEqual([]);
});

it("marks the button when one arrives, until it was read", async () => {
  const start = session("a", { capabilities: says(MADE_UP) });
  const { user } = await drawComposer([start, session("b")]);
  await open(user, /^Permission/);
  await user.keyboard("{Escape}");
  expect(mark()).toBeNull();
  await changed(says(MADE_UP, LATER));
  expect(button(/^Permission: Accept edits, new note$/)).toBeVisible();
  expect(mark()).not.toBeNull();
  // It waits for the user to come back.
  await show(session("b"));
  expect(mark()).toBeNull();
  await show(start);
  expect(mark()).not.toBeNull();
  const menu = await open(user, /^Permission/);
  expect(within(menu).getByText(LATER[1])).toBeVisible();
  await user.keyboard("{Escape}");
  expect(mark()).toBeNull();
  await changed(says(MADE_UP));
  await changed(says(LATER, MADE_UP));
  expect(mark()).toBeNull();
});

it("remembers what was read of each agent, in other sessions and after a restart", async () => {
  const capabilities = says(MADE_UP);
  fake.answers.agentCapabilities = capabilities;
  const { user } = await drawComposer([
    session("a", { capabilities }),
    session("b", { capabilities }),
  ]);
  await open(user, /^Permission/);
  await user.keyboard("{Escape}");
  await show(session("b", { capabilities }));
  expect(mark()).toBeNull();
  cleanup();
  reloadNotesRead();
  await drawComposer([session("c", { capabilities })]);
  expect(mark()).toBeNull();
  await show(session("d", { capabilities, record: { agent: "codex" } }));
  expect(button(/^Permission: .*, new note$/)).toBeVisible();
});

it("counts one as read that stood in full on the plan's bar or in a comparison", async () => {
  const capabilities = says(MADE_UP);
  fake.answers.agentCapabilities = capabilities;
  const running = session("a", { capabilities });
  shown.ratio = 0.5;
  await drawComposer([planSession("p", { capabilities }), running]);
  expect(screen.getByText(MADE_UP[1])).toBeVisible();
  await show(running);
  expect(mark()).not.toBeNull();
  cleanup();
  shown.ratio = 1;
  await drawComposer([planSession("p", { capabilities }), running]);
  await show(running);
  expect(mark()).toBeNull();
  cleanup();
  const { user } = await drawComposer();
  await user.click(button(/^Send the same task to several/));
  await act(flush);
  cleanup();
  await drawComposer([
    session("c", { capabilities, record: { agent: "codex" } }),
  ]);
  expect(mark()).toBeNull();
});

it("a stored list that can't be read marks them again", async () => {
  for (const odd of ["{", "null", '{"claude":3}']) {
    localStorage.setItem("gd-agent-notes-read", odd);
    reloadNotesRead();
    await drawComposer([session("a", { capabilities: says(MADE_UP) })]);
    expect(mark()).not.toBeNull();
    cleanup();
  }
});

it("the note about tools stands with them only where they have a control", async () => {
  const TOOLS = "Tools run without asking.";
  fake.answers.agentCapabilities = says(["mcp", TOOLS]);
  const { user } = await drawComposer();
  expect(screen.getByText(TOOLS)).toBeVisible();
  const menu = await open(user, /^Permission: Accept edits$/);
  expect(within(menu).queryByText(TOOLS)).toBeNull();
  cleanup();
  const without = await drawComposer([], { settings: { mcpServers: [] } });
  expect(screen.queryByText(TOOLS)).toBeNull();
  const other = await open(
    without.user,
    /^Permission: Accept edits, new note$/,
  );
  expect(within(other).getByText(TOOLS)).toBeVisible();
});

it("marks one that is the agent's first", async () => {
  await drawComposer([session("a")]);
  expect(mark()).toBeNull();
  await changed(says(LATER));
  expect(mark()).not.toBeNull();
});

it("leaves a note that has a place in that place", async () => {
  const { user } = await drawComposer([
    session("a", {
      capabilities: says(
        ["editFreely", "At this level."],
        ["mcp", "About tools."],
        // Nothing else could show it: the level isn't on offer.
        ["auto", "No automatic approval."],
      ),
    }),
  ]);
  const menu = await open(user, /^Permission/);
  expect(within(menu).getAllByText("At this level.")).toHaveLength(1);
  // The tools are in another menu here, where a note can go unseen.
  expect(menu).toHaveAccessibleDescription(
    "About tools. No automatic approval.",
  );
  await user.keyboard("{Escape}");
  await user.click(button(/^Agent and model/));
  expect(await screen.findByText("About tools.")).toBeVisible();
});

describe("what Codex says about its sandbox", () => {
  const OFFLINE = "Told to stay offline.";
  const SLOW = "The first one is slow.";
  const STOPS = "What runs in the background stops.";
  const OUTSIDE = "It reads outside.";
  const RULES = "Its rules count.";
  const codexs = ({ windows }: { windows: boolean }): Capabilities => ({
    ...says(
      ["stopItem", "It can't stop one command."],
      ...((windows
        ? [
            ["offline", OFFLINE],
            ["firstCommand", SLOW],
          ]
        : []) as [string, string][]),
      ["background", STOPS],
      ["research", OUTSIDE],
      ["plan", OUTSIDE],
      ["askAll", RULES],
      ["editFreely", RULES],
      ["auto", RULES],
    ),
    permissions: ["askAll", "editFreely", "auto", "full"],
  });
  const form = async (permission: Permission, windows = true) => {
    fake.answers.agentCapabilities = codexs({ windows });
    const drawn = await drawComposer([], {
      settings: { defaultAgent: "codex" },
    });
    setDraft(NEW, { start: { permission } });
    await act(flush);
    return drawn;
  };

  it.each([
    ["askAll", true, `${OFFLINE} ${SLOW} `],
    ["editFreely", true, `${OFFLINE} ${SLOW} `],
    ["auto", true, `${OFFLINE} ${SLOW} `],
    ["editFreely", false, ""],
  ] as const)(
    "at %s stands in the menu, not beside the form; on Windows: %s",
    async (permission, windows, sandbox) => {
      const { user } = await form(permission, windows);
      expect(screen.getAllByText(RULES)).toHaveLength(1);
      for (const text of [OFFLINE, SLOW, STOPS, OUTSIDE])
        expect(screen.queryByText(text)).toBeNull();
      expect(mark()).not.toBeNull();
      const menu = await open(user, /^Permission: .*, new note$/);
      expect(menu).toHaveAccessibleDescription(
        `${sandbox}${OUTSIDE} ${STOPS} ${RULES}`,
      );
      await user.keyboard("{Escape}");
      expect(mark()).toBeNull();
    },
  );

  it("leaves out the notes about the sandbox at Never asks", async () => {
    const { user } = await form("full");
    for (const text of [OFFLINE, SLOW, STOPS, RULES])
      expect(screen.queryByText(text)).toBeNull();
    const menu = await open(user, /^Permission: Never asks, new note$/);
    expect(menu).toHaveAccessibleDescription(`${OUTSIDE} ${STOPS} ${RULES}`);
  });

  it.each(["Research", "Plan"])(
    "in %s shows only the note about going offline, whatever was picked before",
    async (level) => {
      const { user } = await form("full");
      await press(user, level);
      const menu = await open(user, /^Notes: About Codex here/);
      expect(within(menu).getByText(OFFLINE)).toBeVisible();
      for (const text of [SLOW, STOPS])
        expect(within(menu).queryByText(text)).toBeNull();
    },
  );

  it.each(["full", "editFreely"] as const)(
    "in an open plan that is to be edited at %s, too",
    async (permission) => {
      const capabilities = codexs({ windows: true });
      fake.answers.agentCapabilities = capabilities;
      const record = { agent: "codex", permission } as const;
      const { user } = await drawComposer([
        planSession("a", { capabilities, record }),
      ]);
      const menu = await open(user, /^Notes: About Codex here/);
      expect(within(menu).getByText(OFFLINE)).toBeVisible();
      for (const text of [SLOW, STOPS])
        expect(within(menu).queryByText(text)).toBeNull();
    },
  );

  it("stands in the menu of an open session, not beside its box", async () => {
    const capabilities = codexs({ windows: true });
    fake.answers.agentCapabilities = capabilities;
    const { user } = await drawComposer([
      session("a", { capabilities, record: { agent: "codex" } }),
    ]);
    expect(screen.getByText(RULES)).toBeVisible();
    for (const text of [OFFLINE, SLOW, STOPS])
      expect(screen.queryByText(text)).toBeNull();
    const menu = await open(user, /^Permission/);
    for (const text of [OFFLINE, SLOW, STOPS])
      expect(within(menu).getByText(text)).toBeVisible();
  });
});
