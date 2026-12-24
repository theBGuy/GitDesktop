// "Other agents" among a session's tools: where it stands, what it says, and what is sent.
import "./fixtures/agent/composer-mocks";
import { act, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGENTS_ID, CAN_ASK } from "@/features/agent/contract";
import { SERVERS } from "./fixtures/agent/composer-client";
import {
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
import { able, session } from "./fixtures/agent/composer-sessions";
import { fake } from "./fixtures/agent/store-harness";
import { NO_WORKSPACE } from "./fixtures/agent/summaries";

beforeEach(resetComposer);

const NONE = { mcpServers: [] };
const LINE = "Can ask another agent for a second opinion.";
const openTools = async (user: UserEvent) => {
  await user.click(button(/^Tools: /));
  return within(await screen.findByRole("dialog", { name: "Tools" }));
};
const others = () => screen.getByRole("checkbox", { name: "Other agents" });
const start = async (user: UserEvent) => {
  await user.type(
    screen.getByRole("textbox", { name: "What the agent should do" }),
    "Do it",
  );
  await press(user, "Start");
  return (sent("createSession").at(-1) as [{ mcpServers: string[] | null }])[0]
    .mcpServers;
};

describe("a new session", () => {
  it("has it ticked and named, without a server too", async () => {
    const { user } = await drawComposer([], { settings: NONE });
    const list = await (async () => {
      expect(button("Tools: Other agents")).toHaveTextContent("Other agents");
      return openTools(user);
    })();
    expect(others()).toBeChecked();
    expect(others()).toHaveAccessibleDescription(LINE);
    expect(list.getAllByRole("checkbox")).toHaveLength(1);
    await user.click(others());
    expect(others()).not.toBeChecked();
    expect(button("Tools: No tools")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(await start(user)).toEqual([]);
  });

  it("counts it with the servers, first in the list", async () => {
    const { user } = await drawComposer();
    expect(button("Tools: 3 tools")).toBeVisible();
    const list = await openTools(user);
    expect(list.getAllByRole("checkbox").map((one) => one.ariaChecked)).toEqual(
      ["true", "true", "true", "false"],
    );
    expect(list.getAllByRole("checkbox")[0]).toBe(others());
    for (const name of ["github", "browser"])
      await user.click(list.getByRole("checkbox", { name }));
    expect(button("Tools: Other agents")).toBeInTheDocument();
    await user.click(others());
    await user.click(list.getByRole("checkbox", { name: "database" }));
    expect(button("Tools: 1 tool")).toBeInTheDocument();
    await user.click(others());
    await user.keyboard("{Escape}");
    expect(await start(user)).toEqual([AGENTS_ID, "database"]);
  });

  it("offers nothing with the setting off", async () => {
    const off = { letAgentsAskAgents: false };
    const view = await drawComposer([], { settings: { ...NONE, ...off } });
    expect(noButton(/^Tools/)).toBe(true);
    view.unmount();
    const { user } = await drawComposer([], { settings: off });
    expect(button("Tools: 2 tools")).toBeVisible();
    const list = await openTools(user);
    expect(list.queryByRole("checkbox", { name: "Other agents" })).toBeNull();
  });

  it("holds it in a container, where a press changes nothing", async () => {
    setDraft(NEW, { start: { isolation: "container" } });
    const { user } = await drawComposer([], { settings: NONE });
    await user.click(button("Tools: No tools"));
    expect(others()).not.toBeChecked();
    expect(others()).toHaveAttribute("aria-disabled", "true");
    expect(others()).toHaveAccessibleDescription(
      "An agent in a container can't ask another one.",
    );
    act(() => others().focus());
    expect(others()).toHaveFocus();
    await user.keyboard(" ");
    expect(others()).not.toBeChecked();
    expect(draftOf(NEW).start).toEqual({ isolation: "container" });
    await user.keyboard("{Escape}");
    // The pick is there again on this computer.
    setDraft(NEW, { start: { isolation: "host" } });
    expect(button("Tools: Other agents")).toBeInTheDocument();
  });

  it("holds it for an agent that can't ask", async () => {
    const { user } = await drawComposer([], { settings: NONE });
    const held = async () => {
      await user.click(button("Tools: No tools"));
      const words = others().getAttribute("aria-describedby") ?? "";
      const said = document.getElementById(words)?.textContent;
      await user.keyboard("{Escape}");
      return said;
    };
    // One turn at a time, so it raises no card.
    fake.answers.agentCapabilities = able({ live: false });
    setDraft(NEW, { start: { agent: "copilot" } });
    await act(flush);
    expect(await held()).toBe("Copilot can't ask another agent.");
    fake.answers.agentCapabilities = able();
    const all = CAN_ASK as string[];
    const at = all.indexOf("codex");
    all.splice(at, 1);
    try {
      setDraft(NEW, { start: { agent: "codex" } });
      await act(flush);
      expect(await held()).toBe("Codex can't ask another agent.");
    } finally {
      all.splice(at, 0, "codex");
    }
  });

  it("isn't taken for a server of the user's that has its id", async () => {
    const mine = { ...SERVERS[0], id: AGENTS_ID, name: "mine" };
    const { user } = await drawComposer([], {
      settings: { mcpServers: [mine] as never },
    });
    const list = await openTools(user);
    expect(list.getAllByRole("checkbox")).toEqual([others()]);
  });
});

describe("an open session", () => {
  const settings = NONE;
  const openPicks = async (user: UserEvent) =>
    user.click(button(/^Agent and model/));

  it("made before has it unticked, and a press ticks it from the next turn", async () => {
    const { user } = await drawComposer(
      [session("a", { record: { mcpServers: ["github"] } })],
      {},
    );
    await openPicks(user);
    expect(others()).not.toBeChecked();
    await user.click(others());
    expect(sent("configureSession").at(-1)).toEqual([
      "a",
      { mcpServers: [AGENTS_ID, "github"] },
    ]);
  });

  it("holds it in a container", async () => {
    const { user } = await drawComposer(
      [
        session("a", {
          record: { isolation: "container", mcpServers: [AGENTS_ID] },
        }),
      ],
      { settings },
    );
    await openPicks(user);
    expect(others()).not.toBeChecked();
    expect(others()).toHaveAttribute("aria-disabled", "true");
  });

  it("shows none in a side chat that lost its session", async () => {
    const { user } = await drawComposer(
      [
        session("a", {
          record: {
            access: "plan",
            workspace: NO_WORKSPACE,
            links: [{ type: "sideOf", sessionId: "gone", byAgent: true }],
          },
        }),
      ],
      { settings },
    );
    const { useAgentStore } = await import("@/features/agent/store");
    act(() =>
      useAgentStore.setState(({ summaries }) => ({
        summaries: {
          a: {
            ...summaries.a,
            links: [{ type: "sideOf", sessionId: "gone", byAgent: true }],
          },
        },
      })),
    );
    await openPicks(user);
    expect(screen.queryByRole("checkbox", { name: "Other agents" })).toBeNull();
  });
});

it("is part of what a schedule shows and sends", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { user } = await drawComposer([], { settings: NONE });
  setDraft(NEW, {
    text: "Do it",
    start: { when: { every: "day", time: "09:00" } as never },
  });
  await act(flush);
  expect(button("Tools: Other agents")).toBeVisible();
  await press(user, "Schedule");
  const [[made]] = sent("createSchedule") as [
    [{ input: { mcpServers: string[] } }],
  ];
  expect(made.input.mcpServers).toEqual([AGENTS_ID]);
  vi.useRealTimers();
});
