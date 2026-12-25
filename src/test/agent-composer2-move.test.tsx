// A session that only reads goes on to edit, and what the agent says about that first.
import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lastUsed } from "@/features/agent/composer/state";
import type { Capabilities } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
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
  writes,
} from "./fixtures/agent/composer-harness";
import {
  able,
  planSession,
  queued,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { attachment } from "./fixtures/agent/sessions";
import { fake } from "./fixtures/agent/store-harness";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const IMAGE = { ...attachment("shot"), mime: "image/png" };
const NO_IMAGES = able({ attachments: { images: false, files: true } });
const texts = () =>
  sent("sendToSession").map(([, prompt]) => (prompt as { text: string }).text);
const pickEdit = (user: UserEvent) =>
  pickIn(user, /^What the agent may do/, /^Edit/);
const nowEdits = () =>
  happens("a", { kind: "sessionPatched", patch: { access: "edit" } });
/** What each question about an agent is answered with; the next one waits. */
const agentsSay = (say: Capabilities | null) => {
  if (say) fake.answers.agentCapabilities = say;
  else delete fake.answers.agentCapabilities;
};

describe("“Start editing”", () => {
  it("is held until the session says that it edits", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await press(user, "Start editing");
    await answer("startEditingSession");
    expect(texts()).toEqual(["Go ahead with the plan."]);
    expect(button("Start editing")).toHaveAccessibleDescription(
      "The session is moving to Edit.",
    );
    await press(user, "Start editing");
    expect(sent("startEditingSession")).toHaveLength(1);
    await user.type(box(), "And this{Enter}");
    expect(notice()).toBe("The session is moving to Edit.");
    await nowEdits();
    expect(notice()).toBe("");
    await user.keyboard("{Enter}");
    expect(texts()).toEqual(["Go ahead with the plan.", "And this"]);
  });

  it("is free again when the move failed", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await press(user, "Start editing");
    await refuse("startEditingSession");
    expect(button("Start editing")).not.toHaveAttribute("aria-disabled");
    expect(texts()).toEqual([]);
  });

  it("goes past the box: a sentence that couldn't be sent waits above it", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await press(user, "Start editing");
    // A comment on the plan's files that joins while the folder is made.
    setDraft("a", { context: [{ type: "digest", title: "Late", body: "" }] });
    await answer("startEditingSession");
    expect(texts()).toEqual(["Go ahead with the plan."]);
    await refuse("sendToSession");
    expect(box()).toHaveValue("");
    expect(button("Send again: Go ahead with the plan.")).toBeVisible();
    expect(draftOf("a").context).toHaveLength(1);
  });

  it("says why nothing happens during a fork, on the bar and on Enter", async () => {
    const { user } = await drawComposer([planSession("a")]);
    act(() => useAgentStore.setState({ busy: { a: "fork" } }));
    expect(button("Start editing")).toHaveAccessibleDescription(
      "Wait until the last step is done.",
    );
    expect(button("Use another agent")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    setDraft("a", { start: { access: "edit" } });
    await user.type(box(), "Do it{Enter}");
    expect(notice()).toBe("Wait until the last step is done.");
    expect(writes()).toEqual([]);
    // A message at the level it has goes on.
    setDraft("a", { start: {} });
    await user.type(box(), "{Enter}");
    expect(texts()).toEqual(["Do it"]);
  });

  it("asks what the agent can do at Edit first, about the files too", async () => {
    agentsSay(null);
    const { user } = await drawComposer([planSession("a")]);
    expect(button("Start editing")).toHaveAccessibleDescription(
      "Checking what Claude can do here.",
    );
    setDraft("a", { attachments: [IMAGE] });
    await answer("agentCapabilities", NO_IMAGES);
    const start = button("Start editing and send");
    expect(start).toHaveAccessibleDescription("Claude can't read images here.");
    // At Plan it can.
    expect(button("Send")).not.toHaveAttribute("aria-disabled");
    await press(user, "Remove shot.png");
    expect(button("Start editing")).not.toHaveAttribute("aria-disabled");
  });

  it("says that the agent couldn't be asked, and asks again", async () => {
    agentsSay(null);
    const { user } = await drawComposer([planSession("a")]);
    await refuse("agentCapabilities");
    expect(button("Start editing")).toHaveAccessibleDescription(
      /couldn't be checked/,
    );
    await press(user, "Try again");
    await answer("agentCapabilities", able());
    expect(button("Start editing")).not.toHaveAttribute("aria-disabled");
  });

  it("goes at the nearest stricter permission, and says so before", async () => {
    agentsSay(able({ permissions: ["askAll", "full"] }));
    const { user } = await drawComposer([planSession("a")]);
    expect(
      screen.getByText(/goes on at the stricter “Asks before every change”/),
    ).toBeVisible();
    await press(user, "Start editing");
    expect(writes()).toEqual(["configureSession"]);
    expect(sent("configureSession")).toEqual([["a", { permission: "askAll" }]]);
    await answer("configureSession", { now: [], nextTurn: [] });
    expect(sent("startEditingSession")).toEqual([
      ["a", { mode: "worktree", from: "main" }, undefined],
    ]);
  });

  it("goes nowhere when the permission is refused", async () => {
    agentsSay(able({ permissions: ["askAll"] }));
    const { user } = await drawComposer([planSession("a")]);
    await user.type(box(), "Do it");
    await press(user, "Start editing and send");
    await refuse("configureSession");
    expect(sent("startEditingSession")).toEqual([]);
    expect(box()).toHaveValue("Do it");
    expect(button("Start editing and send")).not.toHaveAttribute(
      "aria-disabled",
    );
  });
});

describe("the permission a plan is edited at", () => {
  const NOTES = [
    { feature: "full", text: "Not even this folder is a limit." },
    { feature: "rules", text: "Rules of yours can let a command run." },
    { feature: "mcp", text: "Tools run without asking." },
  ];
  const bar = () => screen.getByRole("group", { name: "The plan is ready" });

  it("stands on the bar with every note of the agent about it", async () => {
    agentsSay(able({ notes: NOTES }));
    await drawComposer([planSession("a", { record: { permission: "full" } })]);
    expect(bar()).toHaveTextContent(
      "Permission: Never asks. It can reach everything on this computer and never asks.",
    );
    for (const { text } of NOTES)
      expect(within(bar()).getByText(text)).toBeVisible();
  });

  it("is the one that was picked for the move", async () => {
    agentsSay(able({ permissions: ["full"], notes: NOTES }));
    const { user } = await drawComposer([planSession("a")]);
    expect(bar()).not.toHaveTextContent("Permission:");
    await press(user, "Use “Never asks”");
    expect(bar()).toHaveTextContent("Permission: Never asks.");
  });

  it("of another agent is named with its notes before anything starts", async () => {
    const { user } = await drawComposer([planSession("a")]);
    agentsSay(able({ notes: NOTES }));
    await pickIn(user, "Use another agent", "Codex");
    expect(writes()).toEqual([]);
    expect(
      within(bar()).getByText(
        "With Codex, this session edits at “Asks to go further”.",
      ),
    ).toBeVisible();
    expect(within(bar()).getByText(NOTES[1].text)).toBeVisible();
    // A level it won't run at.
    expect(within(bar()).queryByText(NOTES[0].text)).toBeNull();
    await press(user, "Start editing with Codex");
    expect(writes()).toEqual(["startEditingSession"]);
  });

  it("of another agent is named when the bar shows a stricter one", async () => {
    agentsSay(able({ permissions: ["askAll"] }));
    const { user } = await drawComposer([planSession("a")]);
    expect(bar()).toHaveTextContent("Permission: Asks before every change.");
    agentsSay(able());
    await pickIn(user, "Use another agent", "Codex");
    expect(writes()).toEqual([]);
    expect(within(bar()).getByText(/^With Codex, this session/)).toBeVisible();
  });

  it("counts as it is when the other agent answers", async () => {
    const { user } = await drawComposer([
      planSession("a", { record: { permission: "auto" } }),
    ]);
    agentsSay(null);
    await pickIn(user, "Use another agent", "Codex");
    await happens("a", {
      kind: "sessionPatched",
      patch: { permission: "askAll" },
    });
    await answer("agentCapabilities", able({ permissions: ["auto"] }));
    expect(
      within(bar()).getByText(/nothing as strict as “Asks before every/),
    ).toBeVisible();
    expect(writes()).toEqual([]);
  });

  it("a double click starts once", async () => {
    const { user } = await drawComposer([planSession("a")]);
    fireEvent.click(button("Start editing"), { detail: 2 });
    expect(writes()).toEqual([]);
    await user.dblClick(button("Start editing"));
    expect(writes()).toEqual(["startEditingSession"]);
  });
});

describe("a repository without a commit", () => {
  const WHY = "Make a first commit before an agent works in its own worktree.";
  const places = () => sent("startEditingSession").map(([, place]) => place);

  it("holds the plan's bar, except for the current checkout", async () => {
    const { user } = await drawComposer([planSession("a")], { unborn: true });
    const bar = screen.getByRole("group", { name: "The plan is ready" });
    expect(bar).toHaveTextContent(WHY);
    expect(bar).not.toHaveTextContent("on a new branch");
    for (const name of ["Start editing", "Use another agent"])
      expect(button(name)).toHaveAccessibleDescription(WHY);
    await press(user, "Start editing");
    await user.click(button("Where to edit"));
    const worktree = await screen.findByRole("menuitem", {
      name: "In a new worktree",
    });
    expect(worktree).toHaveAttribute("aria-disabled", "true");
    expect(worktree).toHaveAccessibleDescription(WHY);
    fireEvent.click(worktree);
    expect(writes()).toEqual([]);
    await user.click(
      screen.getByRole("menuitem", { name: "In my current checkout" }),
    );
    await act(flush);
    expect(places()).toEqual([{ mode: "checkout" }]);
  });

  it("holds the move to Edit until the current checkout is picked", async () => {
    const { user } = await drawComposer([planSession("a")], { unborn: true });
    await pickEdit(user);
    await user.type(box(), "Do it");
    expect(button("Start editing and send")).toHaveAccessibleDescription(WHY);
    await user.keyboard("{Enter}");
    expect(notice()).toContain(WHY);
    expect(writes()).toEqual([]);
    await pickIn(user, /^Where it edits/, /Current checkout/);
    await press(user, "Start editing and send");
    expect(places()).toEqual([{ mode: "checkout" }]);
  });
});

describe("“Use another agent”", () => {
  const pickCodex = (user: UserEvent) =>
    pickIn(user, "Use another agent", "Codex");
  const moves = () => sent("startEditingSession").map(([, , who]) => who);

  it("goes on at once when nothing is lost", async () => {
    const { user } = await drawComposer([planSession("a")]);
    agentsSay(null);
    await pickCodex(user);
    expect(screen.getByText("Checking what Codex can do here.")).toBeVisible();
    expect(writes()).toEqual([]);
    await answer("agentCapabilities", able());
    expect(moves()).toEqual(["codex"]);
  });

  it("sends it no file that it can't read", async () => {
    const { user } = await drawComposer([planSession("a")]);
    setDraft("a", { text: "See this", attachments: [IMAGE] });
    agentsSay(NO_IMAGES);
    await pickCodex(user);
    expect(screen.getByText("Codex can't read images here.")).toBeVisible();
    expect(writes()).toEqual([]);
    expect(box()).toHaveValue("See this");
  });

  it("asks before it goes on at another permission, and checks the files again", async () => {
    const { user } = await drawComposer([planSession("a")]);
    agentsSay({ ...NO_IMAGES, permissions: ["full"] });
    await pickCodex(user);
    expect(screen.getByText(/nothing as strict as “Asks to go/)).toBeVisible();
    expect(writes()).toEqual([]);
    setDraft("a", { attachments: [IMAGE] });
    await press(user, "Start editing with Codex and send. Use “Never asks”");
    expect(writes()).toEqual([]);
    expect(screen.getByText("Codex can't read images here.")).toBeVisible();
    setDraft("a", { attachments: [] });
    await pickCodex(user);
    await press(user, "Start editing with Codex. Use “Never asks”");
    expect(sent("configureSession")).toEqual([
      ["a", { agent: "codex", permission: "full" }],
    ]);
    await answer("configureSession", { now: [], nextTurn: [] });
    expect(moves()).toEqual(["codex"]);
  });

  it("remembers what the one before was set to, whatever goes along", async () => {
    const { user } = await drawComposer([
      planSession("a", { record: { model: "haiku", effort: "max" } }),
    ]);
    agentsSay(able({ permissions: ["full"] }));
    await pickCodex(user);
    await press(user, "Start editing with Codex. Use “Never asks”");
    // The record names the new one before the answer comes.
    await happens("a", {
      kind: "sessionPatched",
      patch: { agent: "codex", model: "gpt-x", effort: "medium" },
    });
    await answer("configureSession", { now: ["agent"], nextTurn: [] });
    const session = useAgentStore.getState().open.a;
    expect(lastUsed(session, "claude")).toEqual({
      model: "haiku",
      effort: "max",
    });
  });

  it("asks again when something was typed while the agent was asked", async () => {
    const { user } = await drawComposer([planSession("a")]);
    agentsSay(null);
    await pickCodex(user);
    await user.type(box(), "Only the");
    await answer("agentCapabilities", able());
    expect(writes()).toEqual([]);
    await user.type(box(), " first step");
    await press(user, "Start editing with Codex and send");
    await answer("startEditingSession");
    expect(texts()).toEqual(["Only the first step"]);
  });

  it("starts nothing once the user went elsewhere", async () => {
    const { user } = await drawComposer([planSession("a"), session("b")]);
    agentsSay(null);
    await pickCodex(user);
    await show(session("b"));
    await answer("agentCapabilities", able());
    expect(writes()).toEqual([]);
    await show(planSession("a"));
    expect(notice()).toMatch(/^Codex didn't start editing/);
  });
});

describe("a level that is picked", () => {
  const paused = () =>
    planSession("a", { queue: [queued("one")], paused: "failed" });
  const HOLD =
    "Edit is picked for your next message. Send that first, or pick Plan again.";

  it("holds everything else that would run at the old one", async () => {
    const { user } = await drawComposer([paused()]);
    await pickEdit(user);
    for (const name of ["Resume queue", "Send now: Message one"])
      expect(button(name)).toHaveAccessibleDescription(HOLD);
    await pickIn(user, /^What the agent may do/, /^Plan/);
    expect(button("Resume queue")).not.toHaveAttribute("aria-disabled");
  });

  it("holds Continue, which would go on at the old one", async () => {
    const { user } = await drawComposer([
      planSession("a", {
        turns: [turn("t1", { access: "plan", outcome: "interrupted" })],
      }),
    ]);
    expect(button("Continue")).not.toHaveAttribute("aria-disabled");
    await pickEdit(user);
    expect(button("Continue")).toHaveAccessibleDescription(HOLD);
    await press(user, "Continue");
    expect(writes()).toEqual([]);
  });

  it("holds the box, its menu included, when a turn runs meanwhile", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await pickEdit(user);
    await happens(
      "a",
      { kind: "turnStarted", turn: { ...running("t2"), access: "plan" } },
      { kind: "phaseChanged", phase: "running" },
    );
    const why = /^Edit can only start when the agent has finished/;
    expect(button("Steer")).toHaveAccessibleDescription(why);
    await user.type(box(), "Do it{Control>}{Enter}{/Control}");
    expect(notice()).toMatch(why);
    await user.click(button("Other ways to send"));
    expect(
      await screen.findByRole("menuitem", { name: /^Queue for the next turn/ }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(writes()).toEqual([]);
  });

  it("holds the level, the place, the agent and the permission during the move", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await user.type(box(), "Do it");
    await pickEdit(user);
    await press(user, "Start editing and send");
    for (const name of [
      /^What the agent may do/,
      /^Where it edits/,
      /^Branch it starts from/,
      /^Agent and model/,
      /^Permission/,
    ])
      expect(screen.getByLabelText(name)).toHaveAccessibleDescription(
        /moving to Edit/,
      );
    await user.click(button(/^What the agent may do/));
    expect(screen.queryByRole("menu")).toBeNull();
    await refuse("startEditingSession");
    expect(button(/^What the agent may do/)).not.toHaveAttribute(
      "aria-disabled",
    );
  });

  it("shows a permission the agent offers there, and goes with it", async () => {
    agentsSay(able({ permissions: ["askAll", "full"] }));
    const { user } = await drawComposer([planSession("a")]);
    await user.type(box(), "Do it");
    await pickEdit(user);
    expect(button("Permission: Asks always")).toBeVisible();
    expect(screen.getByText(/at the stricter “Asks before/)).toBeVisible();
    await press(user, "Start editing and send");
    expect(sent("configureSession")).toEqual([["a", { permission: "askAll" }]]);
  });

  it.each(["the bar", "the box"])(
    "picks nothing looser by itself: from %s",
    async (from) => {
      agentsSay(able({ permissions: ["full"] }));
      const { user } = await drawComposer([planSession("a")]);
      await user.type(box(), "Do it");
      if (from === "the box") {
        await pickEdit(user);
        expect(button("Permission: Pick a permission")).toBeVisible();
      }
      const start = "Start editing and send";
      expect(button(start)).toHaveAccessibleDescription(
        /^Claude offers nothing as strict as “Asks to go further” here/,
      );
      await press(user, start);
      if (from === "the box") await user.type(box(), "{Enter}");
      expect(writes()).toEqual([]);
      await press(user, "Use “Never asks”");
      await press(user, start);
      expect(sent("configureSession")).toEqual([["a", { permission: "full" }]]);
    },
  );

  it("changes the permission with the move, not before", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await user.type(box(), "Do it");
    await pickEdit(user);
    await pickIn(user, /^Permission/, /^Never asks/);
    expect(button("Permission: Never asks")).toBeVisible();
    expect(writes()).toEqual([]);
    await user.type(box(), "{Enter}");
    expect(sent("configureSession")).toEqual([["a", { permission: "full" }]]);
    await answer("configureSession", { now: [], nextTurn: [] });
    await answer("startEditingSession");
    expect(draftOf("a")).toBeUndefined();
  });

  it("waits for what the agent says about files there", async () => {
    agentsSay(null);
    const { user } = await drawComposer([
      planSession("a", { turns: [turn("t1", { access: "plan" })] }),
    ]);
    setDraft("a", { text: "See this", attachments: [IMAGE] });
    await pickEdit(user);
    await user.type(box(), "{Enter}");
    expect(notice()).toBe("Checking what Claude can do here.");
    await answer("agentCapabilities", NO_IMAGES);
    await user.type(box(), "{Enter}");
    expect(notice()).toBe("Claude can't read images here.");
    expect(writes()).toEqual([]);
  });
});

describe("an agent or a level the connection hasn't answered for", () => {
  it("is asked before a file goes to it", async () => {
    agentsSay(null);
    // The last turn was Claude's.
    const { user } = await drawComposer([
      session("a", { record: { agent: "codex" } }),
    ]);
    setDraft("a", { text: "See this", attachments: [IMAGE] });
    expect(button("Send")).toHaveAccessibleDescription(
      "Checking what Codex can do here.",
    );
    await answer("agentCapabilities", NO_IMAGES);
    expect(button("Send")).toHaveAccessibleDescription(
      "Codex can't read images here.",
    );
    await user.type(box(), "{Enter}");
    expect(writes()).toEqual([]);
  });
});

describe("a file while a turn runs and another agent comes next", () => {
  const next = (capabilities: Capabilities) =>
    session("a", {
      phase: "running",
      turns: [running("t1")],
      capabilities,
      record: { agent: "codex" },
    });
  const see = { text: "See this", attachments: [IMAGE] };

  it("is queued only when the next one reads it", async () => {
    agentsSay(NO_IMAGES);
    const { user } = await drawComposer([next(able({ steer: false }))]);
    setDraft("a", see);
    expect(button("Queue")).toHaveAccessibleDescription(
      "Codex can't read images here.",
    );
    await user.type(box(), "{Enter}");
    expect(writes()).toEqual([]);
  });

  it("is held for the next, and steers the one that runs from the menu", async () => {
    agentsSay(NO_IMAGES);
    const { user } = await drawComposer([next(able())]);
    setDraft("a", see);
    expect(button("Attach files")).not.toHaveAttribute("aria-disabled");
    for (const keys of ["{Enter}", "{Control>}{Enter}{/Control}"]) {
      await user.type(box(), keys);
      expect(box()).toHaveAccessibleDescription(
        "Codex can't read images here.",
      );
      expect(writes()).toEqual([]);
    }
    await pickIn(user, "Other ways to send", "Steer Claude now");
    expect(sent("sendToSession")[0][2]).toBe("steer");
  });

  it("is queued for one that reads it though the running one doesn't", async () => {
    agentsSay(able());
    const { user } = await drawComposer([next(NO_IMAGES)]);
    setDraft("a", see);
    await user.click(button("Other ways to send"));
    expect(
      await screen.findByRole("menuitem", {
        name: "Steer Claude now (Claude can't read images here.)",
      }),
    ).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await user.type(box(), "{Enter}");
    expect(sent("sendToSession")[0][2]).toBe("queue");
  });
});

describe("two agents picked one after the other", () => {
  const pickAgent = async (user: UserEvent, name: string | RegExp) => {
    await user.click(await screen.findByRole("combobox", { name: "Agent" }));
    await user.click(await screen.findByRole("option", { name }));
    await vi.waitFor(() => expect(screen.queryByRole("option")).toBeNull());
    await act(flush);
  };
  const asks = () =>
    fake.calls.filter((one) => one.name === "agentCapabilities");

  it("is held for one that can't read a file of a message in the queue", async () => {
    const waiting = queued("one");
    waiting.prompt.attachments = [IMAGE];
    const { user } = await drawComposer([
      session("a", { queue: [waiting], paused: "failed" }),
    ]);
    agentsSay(NO_IMAGES);
    await user.click(button(/^Agent and model/));
    await pickAgent(user, "Codex");
    expect(
      screen.getByText(/^Codex can't read images here. A message in the queue/),
    ).toBeVisible();
    expect(writes()).toEqual([]);
    await happens("a", { kind: "queueChanged", queue: [queued("two")] });
    await pickAgent(user, "Codex");
    expect(sent("configureSession")).toEqual([["a", { agent: "codex" }]]);
  });

  it("the later one counts, whichever answers first", async () => {
    const { user } = await drawComposer([session("a")]);
    agentsSay(null);
    await user.click(button(/^Agent and model/));
    await pickAgent(user, "Codex");
    await pickAgent(user, /Copilot/);
    const [codex, copilot] = asks();
    await act(async () => {
      await copilot.resolve(able());
      await codex.resolve(able());
      await flush();
    });
    expect(sent("configureSession")).toEqual([["a", { agent: "copilot" }]]);
  });

  it("says that nothing changed when nobody waited for the question", async () => {
    const { user } = await drawComposer([
      session("a", { record: { permission: "auto" } }),
    ]);
    agentsSay(null);
    await user.click(button(/^Agent and model/));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(/Checking/)).toBeNull();
    await pickAgent(user, "Codex");
    await user.keyboard("{Escape}");
    await answer("agentCapabilities", able({ permissions: ["askAll"] }));
    expect(notice()).toMatch(
      /^Nothing changed yet, so the agent wasn't changed. Codex doesn't offer/,
    );
    expect(noButton("Switch to Codex")).toBe(true);
    expect(writes()).toEqual([]);
  });
});
