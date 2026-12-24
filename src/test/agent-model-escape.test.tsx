// Escape in every model box: it closes what is open, and never changes what was picked.
import "./fixtures/agent/composer-mocks";
import { act, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  button,
  draftOf,
  drawComposer,
  flush,
  NEW,
  press,
  resetComposer,
  sent,
} from "./fixtures/agent/composer-harness";
import { session } from "./fixtures/agent/composer-sessions";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const OPENER = /^Agent and model/;
const model = () => screen.getByRole("combobox", { name: "Agent model" });
const isListOpen = () => screen.queryByRole("listbox") !== null;
const isPopoverOpen = () =>
  screen.queryByRole("dialog", { name: "Agent and model" }) !== null;
const pressEscape = async (user: UserEvent) => {
  await user.keyboard("{Escape}");
  await act(flush);
};
const openBox = async (user: UserEvent) => {
  await press(user, OPENER);
  await user.click(model());
  await act(flush);
};
const pickHaiku = async (user: UserEvent) => {
  await user.click(await screen.findByRole("option", { name: "haiku" }));
  await act(flush);
};

describe("in the form for a new session", () => {
  it("keeps a pick, and names it on the button", async () => {
    const { user } = await drawComposer();
    await openBox(user);
    await pickHaiku(user);
    expect(isListOpen()).toBe(false);
    // Before the pickers close, too.
    expect(
      document.querySelector('[aria-label="Agent and model: Claude haiku"]'),
    ).not.toBeNull();
    await pressEscape(user);
    expect(isPopoverOpen()).toBe(false);
    expect(draftOf(NEW)?.start?.model).toBe("haiku");
    expect(button("Agent and model: Claude haiku")).toBeVisible();
  });

  it("closes the list first, and keeps what was typed without a pick", async () => {
    const { user } = await drawComposer();
    await openBox(user);
    await user.type(model(), "own-model");
    expect(isListOpen()).toBe(true);
    await pressEscape(user);
    expect([isListOpen(), isPopoverOpen()]).toEqual([false, true]);
    expect(model()).toHaveValue("own-model");
    await pressEscape(user);
    expect(isPopoverOpen()).toBe(false);
    expect(draftOf(NEW)?.start?.model).toBe("own-model");
  });

  it("leaves a box that the user emptied empty", async () => {
    const { user } = await drawComposer();
    await openBox(user);
    await pickHaiku(user);
    await user.clear(model());
    await pressEscape(user);
    await pressEscape(user);
    expect(isPopoverOpen()).toBe(false);
    expect(draftOf(NEW)?.start?.model ?? "").toBe("");
    expect(button("Agent and model: Claude")).toBeVisible();
  });
});

it("keeps a pick in an open session", async () => {
  const { user } = await drawComposer([session("a")]);
  await openBox(user);
  await pickHaiku(user);
  await pressEscape(user);
  expect(isPopoverOpen()).toBe(false);
  expect(sent("configureSession")).toEqual([["a", { model: "haiku" }]]);
});

it("keeps a pick in a row of a comparison", async () => {
  const { user } = await drawComposer();
  await press(user, /^Send the same task to several agents/);
  const row = within(screen.getAllByRole("listitem")[0]);
  const box = row.getByRole("combobox", { name: "Agent model" });
  await user.click(box);
  await pickHaiku(user);
  await pressEscape(user);
  await pressEscape(user);
  expect(box).toHaveValue("haiku");
  expect(draftOf(NEW)?.start?.model).toBe("haiku");
});
