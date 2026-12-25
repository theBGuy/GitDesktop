// Find and Escape in the two message boxes of the Agent screen: each belongs to the
// conversation above it, not to the session list's filter.
import "./fixtures/agent/composer-mocks";
import { act, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgentStore } from "@/features/agent/store";
import { openSide } from "@/features/agent/store/side";
import {
  type HandlerEntry,
  registerHandler,
  unregisterHandler,
} from "@/lib/hotkeys/handler-registry";
import { flush } from "./fixtures/agent/composer-harness";
import { queued, session, turn } from "./fixtures/agent/composer-sessions";
import {
  chat,
  chatBox,
  chatRow,
  drawSide,
  mainBox,
  newBox,
  openAll,
  pane,
  resetSide,
  said,
} from "./fixtures/agent/side-harness";
import { summary } from "./fixtures/agent/summaries";

vi.mock("@/features/find/highlight-registry", async (original) => ({
  ...(await original<object>()),
  highlightsSupported: () => true,
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 1200],
}));
vi.mock("@/features/agent/panel/ChangesPane", () => ({
  ChangesPane: () => <p>Changes of the session</p>,
}));
vi.mock("@/features/agent/panel/TerminalPane", () => ({
  openTerminal: () => undefined,
  TerminalPane: () => null,
}));
vi.mock("@/lib/pulls/audit", async (original) => ({
  ...(await original<object>()),
  usePrAuditByBranch: () => new Map(),
}));

/** The session list's, which takes the key where nothing nearer does. */
const filter = {
  run: vi.fn(),
  enabled: true,
  scope: null,
  tier: "surface",
} as unknown as HandlerEntry;
beforeEach(async () => {
  await resetSide();
  registerHandler("focus-filter", filter);
});
afterEach(() => unregisterHandler("focus-filter", filter));

const FIND = "{Control>}f{/Control}";
const bar = () => screen.queryByRole("search");
const isInPane = () => pane().contains(bar());

const SAID = { turns: [turn("t1", { items: [said("It counts both.")] })] };

async function draw(change = {}): Promise<UserEvent> {
  const { user } = await drawSide(
    [summary("a"), chatRow("c", "a")],
    [session("a", { ...SAID, ...change }), chat("c")],
  );
  await act(async () => {
    openSide("a", "c");
    await flush();
  });
  await openAll();
  return user;
}

it("opens find in the conversation the box belongs to", async () => {
  const user = await draw();
  await user.click(chatBox());
  await user.keyboard(FIND);
  expect(isInPane()).toBe(true);
  // From the bar back to the box it came from.
  await user.keyboard("{Escape}");
  expect(bar()).toBeNull();
  expect(chatBox()).toHaveFocus();
  await user.click(mainBox());
  await user.keyboard(FIND);
  expect(bar()).not.toBeNull();
  expect(isInPane()).toBe(false);
  // While that one is open, the other half still answers for itself.
  await user.click(chatBox());
  await user.keyboard(FIND);
  expect(isInPane()).toBe(true);
});

it("opens none for the box of a new question, which has no conversation", async () => {
  const { user } = await drawSide([summary("a")], [session("a", SAID)]);
  await act(async () => {
    openSide("a", "new");
    await flush();
  });
  await user.click(newBox());
  await user.keyboard(FIND);
  expect(bar()).toBeNull();
});

it("closes the bar with Escape in the box first, and stays there", async () => {
  const user = await draw({
    phase: "idle",
    queue: [queued("q1")],
    paused: "stopped",
  });
  await user.click(screen.getByRole("button", { name: "Edit: Message q1" }));
  expect(mainBox()).toHaveFocus();
  const { drafts } = useAgentStore.getState();
  await user.keyboard(FIND);
  await user.click(mainBox());
  expect(bar()).not.toBeNull();
  await user.keyboard("{Escape}");
  expect(bar()).toBeNull();
  expect(mainBox()).toHaveFocus();
  expect(screen.getByText("Editing the queued message")).toBeVisible();
  expect(useAgentStore.getState().drafts).toEqual(drafts);
  await user.keyboard("{Escape}");
  expect(screen.queryByText("Editing the queued message")).toBeNull();
});

it("closes an open list before the bar, and never the other half's bar", async () => {
  const user = await draw();
  await user.click(mainBox());
  await user.keyboard(FIND);
  await user.click(mainBox());
  await user.keyboard("/");
  expect(await screen.findByRole("listbox")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(bar()).not.toBeNull();
  await user.click(chatBox());
  await user.keyboard("{Escape}");
  expect(bar()).not.toBeNull();
  await user.click(mainBox());
  await user.keyboard("{Escape}");
  expect(bar()).toBeNull();
});

it("closes the bar from a box that takes nothing now", async () => {
  const user = await draw({ heldElsewhere: true });
  const box = within(
    document.querySelector("[data-agent-conversation]") as HTMLElement,
  ).getByRole("textbox", { name: "Message to the agent" });
  expect(box).toHaveAttribute("readonly");
  await user.click(box);
  await user.keyboard(FIND);
  await user.click(box);
  expect(bar()).not.toBeNull();
  await user.keyboard("{Escape}");
  expect(bar()).toBeNull();
});
