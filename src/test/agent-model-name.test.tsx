// The agent's button names Claude's model as people say it. The model box keeps the id.
import "./fixtures/agent/composer-mocks";
import { act, screen } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { modelName } from "@/features/agent/composer/model-name";
import type { Agent } from "@/features/agent/contract";
import {
  button,
  drawComposer,
  flush,
  happens,
  press,
  resetComposer,
  sent,
} from "./fixtures/agent/composer-harness";
import { session } from "./fixtures/agent/composer-sessions";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const ID = "claude-opus-4-8";
const on = (agent: Agent, model = ID) =>
  drawComposer([session("a", { record: { agent, model } })]);
const box = () => screen.getByRole("combobox", { name: "Agent model" });
/** Found by its label, since an open popover hides the page behind it. */
const opener = () =>
  document.querySelector('button[aria-label^="Agent and model: "]');
const isOpen = () =>
  screen.queryByRole("dialog", { name: "Agent and model" }) !== null;
/** Escape closes the list first, when there is one. */
const closePickers = async (user: UserEvent) => {
  for (let i = 0; i < 2 && isOpen(); i++) {
    await user.keyboard("{Escape}");
    await act(flush);
  }
  expect(isOpen()).toBe(false);
};

describe("the name of a model", () => {
  it.each([
    [ID, "Opus 4.8"],
    ["claude-opus-5", "Opus 5"],
    ["claude-haiku-4-5-20251001", "Haiku 4.5"],
    ["claude-opus-4-20250514", "Opus 4"],
    ["claude-opus-4-8[1m]", "Opus 4.8 [1m]"],
    ["claude-haiku-4-5-20251001[1m]", "Haiku 4.5 [1m]"],
  ])("reads %s as %s", (id, name) => {
    expect(modelName(id)).toBe(name);
  });

  it.each([
    "fable",
    "opus[1m]",
    "claude-opus",
    "claude-3-5-sonnet-20241022",
    "us.anthropic.claude-opus-4-8",
    "anthropic/claude-opus-4-8",
    "",
    "default",
    "claude-Opus-4-8",
    "claude-opus-4-8-1",
    "claude-opus-4-8-fast",
    "claude-opus-20250514",
    "claude-opus-4-8[1m][1m]",
  ])("leaves %j as it is", (id) => {
    expect(modelName(id)).toBe(id);
  });
});

describe("the agent's button", () => {
  it.each<[Agent, string, string]>([
    ["claude", ID, "Claude Opus 4.8"],
    ["claude", "claude-opus-4-8[1m]", "Claude Opus 4.8 [1m]"],
    ["opencode", ID, `opencode ${ID}`],
    ["copilot", ID, `Copilot ${ID}`],
  ])("on %s with %s reads %s", async (agent, model, name) => {
    await on(agent, model);
    expect(button(`Agent and model: ${name}`)).toBeVisible();
    expect(opener()?.textContent).toBe(name);
  });

  it("leaves the id in the model box, and closing changes nothing", async () => {
    const { user } = await on("claude");
    await press(user, /^Agent and model/);
    expect(box()).toHaveValue(ID);
    expect(opener()?.textContent).toBe("Claude Opus 4.8");
    await closePickers(user);
    expect(sent("configureSession")).toEqual([]);
  });

  it("shows the letters while an id is typed, and its name after", async () => {
    const { user } = await on("claude", "");
    await press(user, /^Agent and model/);
    await user.type(box(), ID);
    expect(opener()?.textContent).toBe(`Claude ${ID}`);
    expect(opener()).toHaveAccessibleName(`Agent and model: Claude ${ID}`);
    await closePickers(user);
    expect(sent("configureSession")).toEqual([["a", { model: ID }]]);
    await happens("a", { kind: "sessionPatched", patch: { model: ID } });
    expect(opener()?.textContent).toBe("Claude Opus 4.8");
  });
});
