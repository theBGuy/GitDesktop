// Where a container can be used: only by a session with a worktree of its own.
import "./fixtures/agent/composer-mocks";
import { act, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NewSession } from "@/features/agent/contract";
import { newDraftKey } from "@/features/agent/store";
import { choicesHelp } from "@/features/agent/words/timeline";
import { useContainerStatus } from "@/lib/ai/sandbox-queries";
import type { AppSettings } from "@/lib/settings/api";
import {
  box,
  button,
  draftOf,
  drawComposer,
  flush,
  noButton,
  notice,
  pickIn,
  press,
  resetComposer,
  sent,
  setDraft,
  writes,
} from "./fixtures/agent/composer-harness";
import { able, planSession } from "./fixtures/agent/composer-sessions";
import { fake } from "./fixtures/agent/store-harness";
import { REPO } from "./fixtures/agent/summaries";

const NEW = newDraftKey(REPO);
const READS_HERE = "Research and Plan run on this computer. They only read.";
const NO_CHECKOUT =
  "A session in a container can't work in your current checkout.";
const IN_CONTAINER =
  "It never asks, and it can change everything in its container and its folder.";
const settings: Partial<AppSettings> = {
  agentIsolation: "container",
  agentImageProviders: ["claude"],
};
const containerIs = (change: object | null) =>
  vi.mocked(useContainerStatus).mockReturnValue({
    data: change && {
      runtime: "docker",
      ready: true,
      imagePresent: true,
      imageMatches: true,
      opencodeOutdated: false,
      ...change,
    },
    isError: false,
  } as never);

beforeEach(async () => {
  await resetComposer();
  containerIs({});
});

const place = () => button(/^Where it runs/);
const made = async (user: UserEvent) => {
  setDraft(NEW, { text: "Do it" });
  await press(user, /^(Start|Schedule)$/);
  return sent("createSession").at(-1)?.[0] as NewSession;
};
const menuOf = async (user: UserEvent, name: string | RegExp) => {
  await user.click(button(name));
  await act(flush);
  return within(await screen.findByRole("menu"));
};

describe("a new session", () => {
  it.each(["Research", "Plan"])(
    "at %s runs on this computer, and the default counts again at Edit",
    async (level) => {
      const { user } = await drawComposer([], { settings });
      expect(place()).toHaveAccessibleName("Where it runs: Container");
      await press(user, level);
      expect(place()).toHaveAccessibleName("Where it runs: This computer");
      expect(screen.getByText(READS_HERE)).toBeVisible();
      const menu = await menuOf(user, /^Where it runs/);
      expect(
        menu.getByRole("menuitemradio", { name: /^Container/ }),
      ).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Escape}");
      expect((await made(user)).isolation).toBe("host");
      await press(user, "Edit");
      expect(place()).toHaveAccessibleName("Where it runs: Container");
    },
  );

  it("keeps the pick over the levels, whatever the default", async () => {
    const { user } = await drawComposer();
    await pickIn(user, /^Where it runs/, "Container");
    await press(user, "Plan");
    expect(place()).toHaveAccessibleName("Where it runs: This computer");
    expect(screen.getByText(READS_HERE)).toBeVisible();
    expect(draftOf(NEW)?.start?.isolation).toBe("container");
    await press(user, "Edit");
    expect(place()).toHaveAccessibleName("Where it runs: Container");
  });

  it("at Plan says nothing of it to a user who wants no container", async () => {
    const { user } = await drawComposer();
    await press(user, "Plan");
    expect(screen.queryByText(READS_HERE)).toBeNull();
  });

  it("at Plan isn't held by an image that isn't built, nor by the agent", async () => {
    containerIs({ imagePresent: false });
    const { user } = await drawComposer([], {
      settings: { ...settings, defaultAgent: "antigravity" },
    });
    await press(user, "Plan");
    expect((await made(user)).agent).toBe("antigravity");
  });

  it("in a container can't be sent into the checkout, nor the other way", async () => {
    const { user } = await drawComposer([], { settings });
    let menu = await menuOf(user, /^Where it edits/);
    expect(
      menu.getByRole("menuitemradio", { name: /^Current checkout/ }),
    ).toHaveTextContent(NO_CHECKOUT);
    await user.keyboard("{Escape}");
    // A default that changed under the pick.
    setDraft(NEW, {
      text: "Do it",
      start: { workspace: { mode: "checkout" } },
    });
    await act(flush);
    expect(button("Start")).toHaveAccessibleDescription(NO_CHECKOUT);
    box().focus();
    await user.keyboard("{Enter}");
    expect(writes()).toEqual([]);
    menu = await menuOf(user, /^Where it runs/);
    expect(
      menu.getByRole("menuitemradio", { name: /^Container/ }),
    ).toHaveAttribute("aria-disabled", "true");
    await user.click(
      menu.getByRole("menuitemradio", { name: "This computer" }),
    );
    await act(flush);
    expect(await made(user)).toMatchObject({
      isolation: "host",
      workspace: { mode: "checkout" },
    });
  });

  it("several agents at once each get the container", async () => {
    const { user } = await drawComposer([], { settings });
    setDraft(NEW, {
      text: "Do it",
      start: { compareWith: [{ agent: "claude", model: "opus", effort: "" }] },
    });
    await act(flush);
    await press(user, "Start 2 sessions");
    expect(sent("createSession")[0][0]).toMatchObject({
      isolation: "container",
      workspace: { mode: "worktree" },
    });
  });

  it("that never asks says what a container lets it reach", async () => {
    fake.answers.agentCapabilities = able({ permissions: ["full"] });
    const { user } = await drawComposer([], { settings });
    setDraft(NEW, { start: { permission: "full" } });
    await act(flush);
    expect(screen.getByText(IN_CONTAINER)).toBeVisible();
    const menu = await menuOf(user, /^Permission/);
    expect(menu.getByText(IN_CONTAINER)).toBeVisible();
    await user.keyboard("{Escape}");
    setDraft(NEW, {
      start: {
        permission: "full",
        when: { every: "day", date: "", time: "09:00", day: 1 },
      },
    });
    await act(flush);
    expect(
      screen.getByText(`Nobody is there to watch. ${IN_CONTAINER}`),
    ).toBeVisible();
    expect(document.body.textContent).not.toMatch(
      /reach everything on this computer/,
    );
    expect(choicesHelp("edit", "worktree", "full")).toBe(
      "It can reach everything on this computer and never asks.",
    );
  });
});

describe("a plan that is ready", () => {
  const ENTRY = "In a container, as a new session";
  const HERE = "On this computer, on a new branch from main.";
  const withPlan = (options = {}, record: object = {}) =>
    drawComposer([planSession("a", { record })], options);

  it("opens a new session in a container with it, and starts nothing", async () => {
    setDraft(NEW, {
      start: { permission: "full", workspace: { mode: "checkout" } },
    });
    const { user } = await withPlan({
      settings: { agentImageProviders: ["claude"] },
    });
    expect(screen.queryByText(HERE)).toBeNull();
    await pickIn(user, "Where to edit", ENTRY);
    await act(flush);
    expect(writes()).toEqual([]);
    expect(place()).toHaveAccessibleName("Where it runs: Container");
    expect(button("Edit")).toHaveAttribute("aria-pressed", "true");
    const { text, context, start } = draftOf(NEW) ?? {};
    expect(text).toMatch(/^Carry out the plan “.+”[.]$/);
    expect(context).toEqual([
      expect.objectContaining({
        type: "answer",
        title: expect.stringMatching(/^Plan: ./),
        body: expect.stringMatching(/./),
      }),
    ]);
    expect(start).toMatchObject({
      access: "edit",
      agent: "claude",
      isolation: "container",
      workspace: { mode: "worktree", from: "main" },
    });
    expect(start?.permission).toBeUndefined();
  });

  it("joins what the user wrote there already", async () => {
    setDraft(NEW, { text: "My own words" });
    const { user } = await withPlan({
      settings: { agentImageProviders: ["claude"] },
    });
    await pickIn(user, "Where to edit", ENTRY);
    await act(flush);
    expect(draftOf(NEW)?.text).toBe("My own words");
    expect(draftOf(NEW)?.context).toHaveLength(1);
  });

  it.each<[string, object | null, Partial<AppSettings>]>([
    ["Docker isn't there", { runtime: null }, settings],
    ["it isn't known yet", null, settings],
    ["the image isn't built", { imagePresent: false }, settings],
    ["the image has another agent", {}, { agentImageProviders: ["codex"] }],
  ])("has no such entry while %s", async (_, status, set) => {
    containerIs(status);
    const { user } = await withPlan({ settings: set });
    const menu = await menuOf(user, "Where to edit");
    expect(menu.getAllByRole("menuitem")).toHaveLength(2);
  });

  it("asks for the container only once the menu is open", async () => {
    const { user } = await withPlan({ settings });
    const asked = () =>
      vi.mocked(useContainerStatus).mock.lastCall?.[0].enabled;
    expect(asked()).toBe(false);
    await menuOf(user, "Where to edit");
    expect(asked()).toBe(true);
  });

  it("says before the press that edits run here, when the default is a container", async () => {
    await withPlan({ settings });
    expect(screen.getByText(HERE)).toBeVisible();
  });

  it("of a session in a container can't go into the checkout", async () => {
    const { user } = await withPlan({ settings }, { isolation: "container" });
    expect(screen.queryByText(HERE)).toBeNull();
    const menu = await menuOf(user, "Where to edit");
    const checkout = menu.getByRole("menuitem", {
      name: "In my current checkout",
    });
    expect(checkout).toHaveAttribute("aria-disabled", "true");
    expect(checkout).toHaveAccessibleDescription(NO_CHECKOUT);
    expect(menu.queryByRole("menuitem", { name: ENTRY })).toBeNull();
    await user.click(checkout);
    expect(writes()).toEqual([]);
  });

  it("nor by the level, or by a goal", async () => {
    const { user } = await withPlan({ settings }, { isolation: "container" });
    await pickIn(user, /^What the agent may do/, /^Edit/);
    const menu = await menuOf(user, /^Where it edits/);
    expect(
      menu.getByRole("menuitemradio", { name: /^Current checkout/ }),
    ).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    // From before the page held it.
    setDraft("a", {
      start: { access: "edit", workspace: { mode: "checkout" } },
    });
    for (const text of ["/goal all tests pass", "Go on"]) {
      setDraft("a", { text });
      await act(flush);
      box().focus();
      await user.keyboard("{Enter}");
      await act(flush);
      expect(notice()).toContain(NO_CHECKOUT);
    }
    expect(writes()).toEqual([]);
    expect(noButton("Stop goal")).toBe(true);
  });
});
