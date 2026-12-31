import "./fixtures/agent/composer-mocks";
import { act, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { NewSession } from "@/features/agent/contract";
import {
  answer,
  button,
  draftOf,
  drawComposer,
  flush,
  NEW,
  noButton,
  press,
  resetComposer,
  sent,
  setDraft,
} from "./fixtures/agent/composer-harness";
import { able } from "./fixtures/agent/composer-sessions";
import { attachment } from "./fixtures/agent/sessions";
import { emit, fake } from "./fixtures/agent/store-harness";
import { summary } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const TURN_ON = /^Send the same task to several agents/;
const arms = () =>
  within(
    screen.getByRole("region", { name: "Agents to compare" }),
  ).getAllByRole("listitem");
const add = () => button("Add an agent");

async function compare() {
  const drawn = await drawComposer();
  await press(drawn.user, TURN_ON);
  return drawn;
}
async function start(user: UserEvent) {
  setDraft(NEW, { text: "Do it" });
  await press(user, /^Start \d sessions$/);
}

describe("several agents for one task", () => {
  it("starts with two different ones", async () => {
    await compare();
    expect(arms().map((one) => one.getAttribute("aria-label"))).toEqual([
      "Agent 1: Claude",
      "Agent 2: Codex",
    ]);
    expect(button("Start 2 sessions")).toBeVisible();
    expect(noButton(TURN_ON)).toBe(true);
  });

  it("goes from two to five", async () => {
    const { user } = await compare();
    expect(button("Remove agent 1")).toHaveAccessibleDescription(
      "A comparison needs at least 2 agents.",
    );
    for (let count = 3; count <= 5; count++) {
      expect(add()).not.toHaveAttribute("aria-disabled");
      await press(user, "Add an agent");
      expect(arms()).toHaveLength(count);
    }
    expect(add()).toHaveAccessibleDescription("5 agents at most.");
    await press(user, "Remove agent 1");
    expect(arms()[0]).toHaveAccessibleName("Agent 1: Codex");
    expect(add()).toHaveFocus();
  });

  it("starts one session for each, in one group and with a worktree each", async () => {
    const { user } = await compare();
    setDraft(NEW, { attachments: [attachment("f")] });
    await start(user);
    await answer("createSession", "one");
    await answer("createSession", "two");
    const made = sent("createSession").map(([input]) => input as NewSession);
    expect(made.map(({ agent }) => agent)).toEqual(["claude", "codex"]);
    expect(new Set(made.map(({ groupId }) => groupId)).size).toBe(1);
    expect(made[0].groupId).toEqual(expect.any(String));
    for (const { workspace, prompt } of made) {
      expect(workspace).toEqual({ mode: "worktree", from: "main" });
      expect(prompt.attachments).toHaveLength(1);
    }
  });

  it("gives each its own worktree even after the checkout was picked", async () => {
    const { user } = await drawComposer();
    setDraft(NEW, { start: { workspace: { mode: "checkout" } } });
    await press(user, TURN_ON);
    await start(user);
    expect((sent("createSession")[0][0] as NewSession).workspace.mode).toBe(
      "worktree",
    );
  });

  it("asks for a permission when one of them offers only something looser", async () => {
    delete fake.answers.agentCapabilities;
    const drawn = await drawComposer();
    await answer("agentCapabilities", able());
    await press(drawn.user, TURN_ON);
    expect(button("Start 2 sessions")).toHaveAccessibleDescription(
      "Checking what the other agents can do here.",
    );
    await answer("agentCapabilities", able({ permissions: ["full"] }));
    setDraft(NEW, { text: "Do it" });
    expect(button("Start 2 sessions")).toHaveAccessibleDescription(
      /^Codex offers nothing as strict as/,
    );
    await drawn.user.click(
      within(arms()[1]).getByRole("button", { name: "Use “Never asks”" }),
    );
    expect(within(arms()[1]).getByText("Never asks")).toBeVisible();
    await start(drawn.user);
    await answer("createSession", "one");
    expect(
      sent("createSession").map(([input]) => (input as NewSession).permission),
    ).toEqual(["editFreely", "full"]);
  });

  it("holds a file that one of them can't read, and names a weak permission", async () => {
    delete fake.answers.agentCapabilities;
    const drawn = await drawComposer();
    await answer("agentCapabilities", able());
    setDraft(NEW, { text: "Do it", attachments: [attachment("f")] });
    expect(button("Start")).not.toHaveAttribute("aria-disabled");
    await press(drawn.user, TURN_ON);
    await answer(
      "agentCapabilities",
      able({
        attachments: { images: false, files: false },
        notes: [
          { feature: "editFreely", text: "Its rules count." },
          { feature: "firstCommand", text: "The first one is slow." },
        ],
      }),
    );
    expect(within(arms()[1]).getByText("The first one is slow.")).toBeVisible();
    expect(button("Start 2 sessions")).toHaveAccessibleDescription(
      /^Codex can't read (images|files) here\.$/,
    );
    expect(within(arms()[1]).getByText("Its rules count.")).toBeVisible();
    expect(within(arms()[0]).queryByText("Its rules count.")).toBeNull();
  });

  it.each([
    ["the main choice", "full", "editFreely", 1],
    ["the main choice", "full", "auto", 1],
    ["another agent", "askAll", "full", 0],
  ] as const)(
    "says how Codex's sandbox works in each row that has one: Never asks for %s, %s and %s",
    async (_, main, arm, sandboxed) => {
      const OFFLINE = "Told to stay offline.";
      const SLOW = "The first one is slow.";
      const STOPS = "What runs in the background stops.";
      fake.answers.agentCapabilities = able({
        permissions: ["askAll", "editFreely", "auto", "full"],
        notes: [
          { feature: "offline", text: OFFLINE },
          { feature: "firstCommand", text: SLOW },
          { feature: "background", text: STOPS },
        ],
      });
      await drawComposer([], { settings: { defaultAgent: "codex" } });
      setDraft(NEW, {
        start: {
          permission: main,
          compareWith: [
            { agent: "codex", model: "", effort: "", permission: arm },
          ],
        },
      });
      await act(flush);
      expect(arms()).toHaveLength(2);
      for (const text of [OFFLINE, SLOW]) {
        const row = within(arms()[sandboxed]);
        expect(row.getAllByText(text)).toHaveLength(1);
        const open = within(arms()[1 - sandboxed]);
        expect(open.queryByText(text)).toBeNull();
      }
      expect(screen.queryByText(STOPS)).toBeNull();
    },
  );

  it("says once why the main choice isn't at the level picked", async () => {
    const CANT = "Auto isn't offered for this model.";
    fake.answers.agentCapabilities = able({
      permissions: ["askAll", "editFreely", "auto", "full"],
      autoModels: ["default"],
    });
    await compare();
    setDraft(NEW, ({ start }) => ({
      start: { ...start, permission: "auto", model: "haiku" },
    }));
    await act(flush);
    expect(screen.getAllByText(CANT)).toHaveLength(1);
    expect(within(arms()[0]).queryByText(CANT)).toBeNull();
  });

  it.each([true, false])(
    "says why an arm isn't at the main choice's level, asked still: %s",
    async (autoPending) => {
      const WHY = "About Auto.";
      const OTHER = "The first one is slow.";
      delete fake.answers.agentCapabilities;
      const { user } = await drawComposer([], {
        settings: { defaultAgent: "codex" },
      });
      await answer(
        "agentCapabilities",
        able({ permissions: ["askAll", "editFreely", "auto", "full"] }),
      );
      setDraft(NEW, { start: { permission: "auto" } });
      await press(user, TURN_ON);
      expect(arms()[1]).toHaveAccessibleName("Agent 2: Claude");
      const said = within(arms()[1]).getByRole("status");
      expect(said).toBeEmptyDOMElement();
      expect(said).toHaveClass("empty:-ms-1.5", "empty:basis-0", "empty:pl-0");
      await answer(
        "agentCapabilities",
        able({
          notes: [
            { feature: "auto", text: WHY },
            { feature: "firstCommand", text: OTHER },
          ],
          autoPending,
        }),
      );
      expect(said).toHaveTextContent(new RegExp(`^${WHY}$`));
      expect(within(arms()[1]).getByText(OTHER)).toBeVisible();
      expect(within(arms()[1]).getByText("Accept edits")).toBeVisible();
      expect(screen.getAllByText(WHY)).toHaveLength(1);
      expect(within(arms()[1]).getByText(WHY)).toBeVisible();
    },
  );

  it("lists what each agent says about nothing on the page", async () => {
    delete fake.answers.agentCapabilities;
    const drawn = await drawComposer();
    const notes = (text: string) => [
      { feature: "approvals", text },
      { feature: "mcp", text: `${text} Tools too.` },
    ];
    await answer("agentCapabilities", able({ notes: notes("Claude can't.") }));
    await press(drawn.user, TURN_ON);
    await answer(
      "agentCapabilities",
      able({ permissions: ["full"], notes: notes("Codex can't.") }),
    );
    expect(within(arms()[0]).getByText("Claude can't.")).toBeVisible();
    // The first one's tools have their control below, with this note.
    expect(within(arms()[0]).queryByText(/Tools too/)).toBeNull();
    for (const text of ["Codex can't.", "Codex can't. Tools too."])
      expect(within(arms()[1]).getByText(text)).toBeVisible();
  });

  it("adds up what each agent's own sessions cost, and names the others once", async () => {
    await compare();
    setDraft(NEW, {
      start: {
        compareWith: ["codex", "codex", "opencode"].map((agent) => ({
          agent: agent as "codex",
          model: "",
          effort: "",
        })),
      },
    });
    const have = (...all: ReturnType<typeof summary>[]) =>
      act(async () => {
        emit({ kind: "all", summaries: all });
        await flush();
      });
    await have(summary("a", { costUsd: 0.5 }));
    expect(
      screen.getByText(
        "About $0.500 in total, from what your past sessions cost. Codex reports no cost. opencode has no cost on record here yet.",
      ),
    ).toBeVisible();
    await have(
      summary("a", { costUsd: 0.5 }),
      summary("b", { agent: "opencode", costUsd: 2 }),
    );
    expect(
      screen.getByText(
        "About $2.50 in total, from what your past sessions cost. Codex reports no cost.",
      ),
    ).toBeVisible();
  });

  it("says what it may cost, once sessions here had a price", async () => {
    await compare();
    expect(screen.queryByText(/in total/)).toBeNull();
    await act(async () => {
      emit({
        kind: "all",
        summaries: [
          summary("a", { costUsd: 0.5 }),
          summary("b", { costUsd: 1.5 }),
          summary("c"),
          summary("d", { costUsd: 90, repoPath: "C:/repos/docs" }),
          summary("e", { agent: "opencode", costUsd: 3 }),
        ],
      });
      await flush();
    });
    const said = "About $1.00 in total, from what your past sessions cost.";
    expect(screen.getByText(`${said} Codex reports no cost.`)).toBeVisible();
  });

  it("counts no price for an agent that reports none", async () => {
    await compare();
    await act(async () => {
      emit({
        kind: "all",
        // It was Claude's, and goes on with Codex.
        summaries: [
          summary("a", { costUsd: 0.5 }),
          summary("b", { agent: "codex", costUsd: 2 }),
        ],
      });
      await flush();
    });
    expect(
      screen.getByText(
        "About $0.500 in total, from what your past sessions cost. Codex reports no cost.",
      ),
    ).toBeVisible();
  });

  it("moves between the agents with the arrow keys", async () => {
    const { user } = await compare();
    act(() => arms()[0].focus());
    await user.keyboard("{ArrowDown}");
    expect(arms()[1]).toHaveFocus();
    await user.keyboard("{ArrowDown}{ArrowUp}");
    expect(arms()[0]).toHaveFocus();
  });

  it("goes back to one agent, and is for Edit only", async () => {
    const { user } = await compare();
    await press(user, "Plan");
    expect(noButton("Add an agent")).toBe(true);
    expect(noButton(TURN_ON)).toBe(true);
    await press(user, "Edit");
    await press(user, "Use one agent");
    expect(draftOf(NEW)?.start).toEqual({ access: "edit" });
    expect(button("Start")).toBeVisible();
  });
});
