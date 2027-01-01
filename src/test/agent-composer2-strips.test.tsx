import "./fixtures/agent/composer-mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type {
  ContextBlock,
  RemovingBy,
  Snapshot,
} from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import {
  answer,
  box,
  button,
  drawComposer,
  happens,
  noButton,
  notice,
  pickIn,
  press,
  refuse,
  resetComposer,
  sent,
  show,
  showNew,
  unsent,
} from "./fixtures/agent/composer-harness";
import {
  able,
  approval,
  plan,
  planSession,
  queued,
  running,
  session,
  turn,
} from "./fixtures/agent/composer-sessions";
import { attachment, comment } from "./fixtures/agent/sessions";
import { fake } from "./fixtures/agent/store-harness";
import { REPO, worktree } from "./fixtures/agent/summaries";
import { holdExitAnimations } from "./hold-exit-animations";
import { unmockedCommands } from "./setup";

beforeEach(resetComposer);
afterAll(() => expect(unmockedCommands).toEqual([]));

const QUEUE = ["one", "two", "three"].map((id) => queued(id));
const busy = (change: Parameters<typeof session>[1] = {}) =>
  session("a", {
    phase: "running",
    turns: [running("t1")],
    queue: QUEUE,
    ...change,
  });
const rows = () =>
  within(screen.getByRole("list", { name: "Waiting to be sent" })).getAllByRole(
    "listitem",
  );
/** What each sign of a row shows, and what the pointer finds on it. */
const signs = (index: number) =>
  [
    ...rows()[index].querySelectorAll<HTMLElement>(
      '[data-row-control="along"] > span',
    ),
  ].map((one) => {
    expect(one.querySelector("svg")).not.toBeNull();
    return [one.textContent, one.title];
  });
const focused = () => document.activeElement as HTMLElement;
const ops = () => sent("changeQueue").map(([, op]) => op);
const queueIs = (...ids: string[]) =>
  happens("a", {
    kind: "queueChanged",
    queue: ids.map((id) => queued(id)),
  });

describe("the queue", () => {
  it("shows the messages in order", async () => {
    await drawComposer([busy()]);
    expect(rows().map((one) => one.getAttribute("aria-label"))).toEqual([
      "1: Message one",
      "2: Message two",
      "3: Message three",
    ]);
    expect(rows()[0]).toHaveTextContent("Next:");
    expect(rows()[1]).not.toHaveTextContent("Next:");
  });

  it("sends one now, or takes it off", async () => {
    const { user } = await drawComposer([busy()]);
    await press(user, "Send now: Message two");
    await press(user, "Remove: Message three");
    expect(ops()).toEqual([
      { op: "sendNow", id: "two" },
      { op: "remove", id: "three" },
    ]);
  });

  it("moves one with Alt and the arrows", async () => {
    const { user } = await drawComposer([busy()]);
    act(() => rows()[0].focus());
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(ops()).toEqual([{ op: "move", id: "one", beforeId: "three" }]);
    await queueIs("two", "one", "three");
    expect(rows()[1]).toHaveFocus();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(ops().at(-1)).toEqual({
      op: "move",
      id: "one",
      beforeId: undefined,
    });
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(ops().at(-1)).toEqual({ op: "move", id: "one", beforeId: "two" });
    await queueIs("one", "two", "three");
    const { length } = ops();
    await user.keyboard("{Alt>}{ArrowUp}{/Alt}");
    expect(ops()).toHaveLength(length);
  });

  it("scrolls to a row that moves with focus, and to no other", async () => {
    const { user } = await drawComposer([busy()]);
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    onTestFinished(() => scrolled.mockRestore());
    await queueIs("two", "one", "three");
    expect(scrolled).not.toHaveBeenCalled();
    act(() => button("Edit: Message one").focus());
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    await queueIs("two", "three", "one");
    expect(scrolled.mock.contexts).toEqual([rows()[2]]);
    expect(button("Edit: Message one")).toHaveFocus();
  });

  it("walks the rows with the arrows alone", async () => {
    const { user } = await drawComposer([busy()]);
    act(() => rows()[0].focus());
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}");
    expect(rows()[1]).toHaveFocus();
    expect(ops()).toEqual([]);
  });

  it("keeps focus on the same button of the next row", async () => {
    const { user } = await drawComposer([busy()]);
    await press(user, "Remove: Message two");
    await queueIs("one", "three");
    expect(button("Remove: Message three")).toHaveFocus();
    await press(user, "Remove: Message three");
    await queueIs("one");
    expect(box()).toHaveFocus();
  });

  it("goes to the box when the only message goes", async () => {
    const { user } = await drawComposer([busy({ queue: [QUEUE[0]] })]);
    await press(user, "Remove: Message one");
    await queueIs();
    expect(box()).toHaveFocus();
  });

  it("leaves focus alone when another row goes", async () => {
    const { user } = await drawComposer([busy()]);
    await user.click(button("Remove: Message one"));
    // By way of the page: the list hears of a focus that left, not of where it went.
    await user.click(document.body);
    await user.click(button("Attach files"));
    await queueIs("two", "three");
    expect(button("Attach files")).toHaveFocus();
  });

  it.each(["", " \n"])(
    "names a message without text by what goes along: %j",
    async (text) => {
      const bare = queued("one", text);
      bare.prompt.attachments = [attachment("shot")];
      await drawComposer([busy({ queue: [bare] })]);
      expect(rows()[0]).toHaveTextContent("shot.png");
      expect(rows()[0]).toHaveAccessibleName("1: shot.png");
      expect(signs(0)).toEqual([]);
    },
  );

  const ISSUE: ContextBlock = {
    type: "issue",
    title: "Totals are off by a cent",
    body: "",
    ref: "#41",
  };

  it("counts what goes along with a message that has text", async () => {
    const [one, two, three] = ["one", "two", "three"].map((id) => queued(id));
    one.prompt.attachments = [attachment("shot")];
    two.prompt.attachments = [attachment("shot"), attachment("plan")];
    await drawComposer([busy({ queue: [one, two, three] })]);
    expect([0, 1, 2].map(signs)).toEqual([
      [["1", "shot.png"]],
      [["2", "shot.png\nplan.png"]],
      [],
    ]);
    expect(button("1 file: Message one")).toBeVisible();
    expect(button("2 files: Message two")).toBeVisible();
    expect(rows().map((row) => row.getAttribute("aria-label"))).toEqual([
      "1: Message one. 1 file",
      "2: Message two. 2 files",
      "3: Message three",
    ]);
    expect(button("Edit: Message two")).toBeVisible();
  });

  it("counts each kind by itself", async () => {
    const full = queued("one");
    full.prompt.attachments = [{ ...attachment("a"), name: "a \nb  c.png" }];
    full.prompt.comments = [
      { ...comment(12), text: "Rename this\n\nand add a test" },
      comment(40),
    ];
    full.prompt.context = [
      ISSUE,
      { type: "quote", title: "Claude", body: "It rounds down." },
    ];
    await drawComposer([busy({ queue: [full] })]);
    expect(signs(0)).toEqual([
      ["1", "a  b  c.png"],
      [
        "2",
        "src/cart.ts:12 Rename this and add a test\nsrc/cart.ts:40 Look at line 40",
      ],
      ["2", "#41 Totals are off by a cent\nClaude"],
    ]);
    expect(rows()[0]).toHaveAccessibleName(
      "1: Message one. 1 file, 2 comments, 2 references",
    );
  });

  const along = () => screen.queryByRole("dialog", { name: /^\d+ file/ });
  const withFile = (id: string) => {
    const one = queued(id);
    one.prompt.attachments = [attachment("shot"), attachment("plan")];
    one.prompt.comments = [comment(12)];
    return one;
  };

  it("lists what goes along, by the keys alone", async () => {
    const { user } = await drawComposer([
      busy({ queue: [withFile("one"), QUEUE[1]] }),
    ]);
    act(() => rows()[0].focus());
    await user.keyboard("{ArrowRight}");
    const signsOfOne = button("2 files, 1 comment: Message one");
    expect(signsOfOne).toHaveFocus();
    await user.keyboard("{Enter}");
    const list = along();
    expect(list).toHaveAccessibleName("2 files, 1 comment");
    expect(
      within(list as HTMLElement)
        .getAllByRole("listitem")
        .map((one) => one.textContent),
    ).toEqual(["shot.png", "plan.png", "src/cart.ts:12 Look at line 12"]);
    await waitFor(() => expect(list).toContainElement(focused()));
    // The arrows scroll it: nothing takes them, and the message stays where it is.
    for (const altKey of [false, true])
      expect(fireEvent.keyDown(focused(), { key: "ArrowDown", altKey })).toBe(
        true,
      );
    expect(list).toContainElement(focused());
    expect(ops()).toEqual([]);
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    // While it fades out, the next key is the list's already.
    expect(list).toBeInTheDocument();
    expect(signsOfOne).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    await act(async () => exit.release());
    await waitFor(() => expect(list).not.toBeInTheDocument());
    expect(button("Send now: Message one")).toHaveFocus();
  });

  it.each([
    ["the signs of the next message", withFile("two"), "2 files, 1 comment"],
    ["the next message, which has none", QUEUE[1], null],
  ])(
    "goes to %s when the one it lists is sent",
    async (_, next, signsOfNext) => {
      const { user } = await drawComposer([
        busy({ queue: [withFile("one"), next] }),
      ]);
      await press(user, "2 files, 1 comment: Message one");
      await waitFor(() => expect(along()).toContainElement(focused()));
      await happens("a", { kind: "queueChanged", queue: [next] });
      await waitFor(() => expect(along()).toBeNull());
      expect(
        signsOfNext ? button(`${signsOfNext}: Message two`) : rows()[0],
      ).toHaveFocus();
    },
  );

  it("says why it waits, and goes on", async () => {
    const { user } = await drawComposer([
      busy({ phase: "idle", turns: [turn("t1")], paused: "limit" }),
    ]);
    expect(
      screen.getByText("The queue waits because the agent hit a usage limit."),
    ).toBeVisible();
    await press(user, "Resume queue");
    expect(ops()).toEqual([{ op: "resume" }]);
  });

  it("says when it goes on while a stopped turn ends", async () => {
    await drawComposer([busy({ phase: "stopping" })]);
    expect(
      screen.getByText("Sends when the stopped turn has ended."),
    ).toBeVisible();
  });
});

describe("editing a queued message", () => {
  async function edit(change = {}) {
    const drawn = await drawComposer([busy(change)]);
    await drawn.user.type(box(), "Mine");
    await press(drawn.user, "Edit: Message two");
    return drawn;
  }

  it("puts it in the box and saves it", async () => {
    const { user } = await edit();
    expect(box()).toHaveValue("Message two");
    expect(box()).toHaveFocus();
    expect(unsent()).toEqual(["Mine"]);
    expect(screen.getByText("Editing the queued message")).toBeVisible();
    expect(rows()[1]).toHaveTextContent("In the box");
    await user.type(box(), "!{Enter}");
    expect(ops()).toEqual([
      {
        op: "edit",
        id: "two",
        prompt: {
          text: "Message two!",
          attachments: [],
          comments: [],
          context: [],
        },
        draftId: expect.any(String),
      },
    ]);
    await answer("changeQueue");
    expect(box()).toHaveValue("");
    expect(unsent()).toEqual(["Mine"]);
  });

  it.each(["Escape", "Cancel"])("%s drops the change", async (way) => {
    const { user } = await edit();
    await user.type(box(), "!");
    if (way === "Escape") await user.keyboard("{Escape}");
    else await press(user, "Cancel");
    expect(box()).toHaveValue("");
    expect(unsent()).toEqual(["Mine"]);
    expect(rows()[1]).not.toHaveTextContent("Edit not saved");
    expect(ops()).toEqual([]);
  });

  it("stays in the box when it can't be saved", async () => {
    const { user } = await edit();
    await user.type(box(), "!{Enter}");
    await refuse("changeQueue");
    expect(box()).toHaveValue("Message two!");
  });

  it.each(["{Enter}", "{Escape}", "Close"])(
    "goes above the box with %s when the message was sent meanwhile",
    async (way) => {
      const { user } = await edit();
      await user.type(box(), "!");
      await queueIs("three");
      expect(box()).toHaveValue("Message two!");
      expect(screen.getByText(/^This message left the queue/)).toBeVisible();
      if (way.startsWith("{")) await user.keyboard(way);
      else await press(user, way);
      expect(box()).toHaveValue("");
      expect(unsent()).toEqual(["Mine", "Message two!"]);
      expect(notice()).toMatch(/sent before you saved this change/);
      expect(sent("sendToSession")).toEqual([]);
      expect(ops()).toEqual([]);
    },
  );

  const withShot = (id: string) => {
    const one = queued(id);
    one.prompt.attachments = [attachment("shot")];
    return one;
  };
  /** Message two in the box, its only file taken off and not saved yet. */
  async function takeFileOff() {
    const drawn = await edit({
      queue: [withShot("one"), withShot("two"), withShot("three")],
    });
    await press(drawn.user, "Remove shot.png");
    return drawn;
  }

  it("shows what goes along with one that is edited until that is saved", async () => {
    const { user } = await takeFileOff();
    expect(rows()[1]).toHaveTextContent("In the box");
    expect(signs(1)).toEqual([["1", "shot.png"]]);
    await press(user, "Edit: Message three");
    // Sent now, it would still go with the file.
    expect(signs(1)).toEqual([["1", "shot.png"]]);
    expect(
      within(rows()[1]).getByRole("img", { name: "Edit not saved" }),
    ).toBeVisible();
    await press(user, "Edit: Message two");
    await user.type(box(), "{Enter}");
    expect(ops()).toMatchObject([
      { op: "edit", id: "two", prompt: { attachments: [] } },
    ]);
    await answer("changeQueue");
    expect(button("Edit: Message two")).toBeVisible();
    expect(rows()[1]).not.toHaveTextContent("Edit not saved");
    await queueIs("one", "two", "three");
    expect(signs(1)).toEqual([]);
  });

  it.each([
    ["its signs", false, ["one", "two", "three"]],
    ["their list", true, ["one", "two", "three"]],
    ["their list while it moves", true, ["three", "two", "one"]],
  ])(
    "gives a message the focus from %s when its last file goes",
    async (_, isOpen, order) => {
      const { user } = await takeFileOff();
      const list = () => screen.queryByRole("dialog", { name: "1 file" });
      const openList = async (of: string) => {
        act(() => button(`1 file: Message ${of}`).focus());
        await user.keyboard("{Enter}");
        await waitFor(() => expect(list()).toContainElement(focused()));
      };
      // Base UI remembers what opened this one.
      await openList("one");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(list()).toBeNull());
      await user.type(box(), "{Enter}");
      if (isOpen) await openList("two");
      else act(() => button("1 file: Message two").focus());
      await answer("changeQueue");
      const queue = order.map((id) =>
        id === "two" ? queued(id) : withShot(id),
      );
      await happens("a", { kind: "queueChanged", queue });
      await waitFor(() => expect(list()).toBeNull());
      expect(rows()[1]).toHaveFocus();
      // When it leaves too, the next message gets the focus itself, not its signs.
      const next = rows()[2];
      await happens("a", {
        kind: "queueChanged",
        queue: queue.filter(({ id }) => id !== "two"),
      });
      expect(next).toHaveFocus();
    },
  );

  it("keeps the change when another one is edited", async () => {
    const { user } = await edit();
    await user.type(box(), "!");
    await press(user, "Edit: Message three");
    expect(box()).toHaveValue("Message three");
    expect(rows()[1]).toHaveTextContent("Edit not saved");
    expect(rows()[0]).not.toHaveTextContent("Edit not saved");
    await press(user, "Edit: Message two");
    expect(box()).toHaveValue("Message two!");
    // It was only looked at.
    expect(rows()[2]).not.toHaveTextContent("Edit not saved");
  });

  it("is still in the box after a visit to another session", async () => {
    const drawn = await drawComposer([busy(), session("b")]);
    await press(drawn.user, "Edit: Message two");
    await drawn.user.type(box(), "!");
    await show(session("b"));
    expect(box()).toHaveValue("");
    await show(busy());
    expect(box()).toHaveValue("Message two!");
    await drawn.user.type(box(), "{Enter}");
    expect(ops()).toMatchObject([
      { op: "edit", id: "two", prompt: { text: "Message two!" } },
    ]);
  });

  it("gives back a change left behind when its message is sent", async () => {
    const { user } = await edit();
    await user.type(box(), "!");
    await press(user, "Edit: Message three");
    await queueIs("one", "three");
    expect(box()).toHaveValue("Message three");
    expect(unsent()).toEqual(["Mine", "Message two!"]);
  });

  it("drops the change with a message that is removed", async () => {
    const { user } = await edit();
    await user.type(box(), "!");
    await press(user, "Edit: Message three");
    await press(user, "Remove: Message two");
    await answer("changeQueue");
    await queueIs("one", "three");
    expect(unsent()).toEqual(["Mine"]);
  });

  it("takes no change while it is saved", async () => {
    const { user } = await edit();
    await user.type(box(), "!{Enter}");
    await user.type(box(), "?{Escape}");
    await press(user, "Edit: Message three");
    expect(box()).toHaveValue("Message two!");
    expect(notice()).toMatch(/The message is being saved.$/);
    await answer("changeQueue");
    expect(box()).toHaveValue("");
    expect(ops()).toHaveLength(1);
  });

  it("saves though a request closed meanwhile", async () => {
    const { user } = await edit({ phase: "waiting", requests: [approval()] });
    await happens("a", {
      kind: "requestClosed",
      requestId: "ask-1",
      by: "agent",
    });
    await user.type(box(), "!{Enter}");
    expect(ops()).toHaveLength(1);
  });

  it("gives nothing back of an unchanged one that was sent", async () => {
    const { user } = await edit();
    await queueIs("three");
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("");
    expect(unsent()).toEqual(["Mine"]);
  });

  it("comes before a request: Enter saves", async () => {
    const { user } = await edit({ phase: "waiting", requests: [approval()] });
    await user.type(box(), "{Enter}");
    expect(sent("replyToRequest")).toEqual([]);
    expect(ops()).toHaveLength(1);
  });
});

describe("a plan that is ready", () => {
  it("goes on in a new worktree from the current branch", async () => {
    const { user } = await drawComposer([planSession("a")]);
    expect(screen.getByText("Happy with it?")).toBeVisible();
    expect(
      screen.getByText("Claude keeps this conversation and starts editing."),
    ).toBeVisible();
    expect(screen.getByText("On a new branch from main.")).toBeVisible();
    await press(user, "Start editing");
    expect(sent("startEditingSession")).toEqual([
      ["a", { mode: "worktree", from: "main" }, undefined],
    ]);
    await answer("startEditingSession");
    expect(box()).toHaveFocus();
  });

  const messages = () =>
    sent("sendToSession").map(
      ([, prompt]) => (prompt as { text: string }).text,
    );

  it("says to go ahead once it can, and not when it can't", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await press(user, "Start editing");
    expect(messages()).toEqual([]);
    await refuse("startEditingSession");
    expect(messages()).toEqual([]);
    expect(box()).toHaveValue("");
    await press(user, "Start editing");
    await answer("startEditingSession");
    expect(messages()).toEqual(["Go ahead with the plan."]);
  });

  it("sends what is in the box instead", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await user.type(box(), "Only the first step");
    await press(user, "Start editing and send");
    await refuse("startEditingSession");
    expect(box()).toHaveValue("Only the first step");
    await press(user, "Start editing and send");
    await answer("startEditingSession");
    expect(messages()).toEqual(["Only the first step"]);
  });

  it("leaves focus in another field of the page", async () => {
    const { user } = await drawComposer([planSession("a")]);
    const field = document.body.appendChild(document.createElement("input"));
    await press(user, "Start editing");
    await user.click(field);
    await answer("startEditingSession");
    expect(field).toHaveFocus();
    field.remove();
  });

  it("says of the agent's notes only those on what it does unasked", async () => {
    fake.answers.agentCapabilities = able({
      notes: [
        "editFreely",
        "approvals",
        "somethingNew",
        "askAll",
        "auto",
        "rewind",
        "fork",
        "cost",
        "limits",
        "toolOutput",
        "offline",
        "firstCommand",
        "background",
      ].map((feature) => ({ feature, text: `About ${feature}.` })),
    });
    await drawComposer([planSession("a")]);
    const bar = screen.getByRole("group", { name: "The plan is ready" });
    const said = within(bar)
      .getAllByText(/^About /)
      .map((one) => one.textContent);
    expect(said).toEqual([
      "About editFreely.",
      "About approvals.",
      "About somethingNew.",
    ]);
  });

  it("says why it waits, on each of its buttons", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await press(user, "Start editing");
    for (const name of ["Start editing", "Where to edit", "Use another agent"])
      expect(button(name)).toHaveAccessibleDescription(/moving to Edit/);
    expect(button("Start editing")).toHaveFocus();
  });

  it("goes on with another agent, or in the checkout", async () => {
    const { user } = await drawComposer([planSession("a")]);
    await pickIn(user, "Use another agent", "Codex");
    await press(user, "Start editing with Codex");
    await refuse("startEditingSession");
    await pickIn(user, "Where to edit", "In my current checkout");
    expect(sent("startEditingSession").map(([, ...rest]) => rest)).toEqual([
      [{ mode: "worktree", from: "main" }, "codex"],
      [{ mode: "checkout" }, undefined],
    ]);
  });

  it("leaves focus alone in another session", async () => {
    const other = session("b");
    const { user } = await drawComposer([planSession("a"), other]);
    await press(user, "Start editing");
    await show(other);
    act(() => button("Attach files").focus());
    await answer("startEditingSession");
    expect(button("Attach files")).toHaveFocus();
  });

  it.each<[string, Snapshot]>([
    ["a session that edits", planSession("a", { record: { access: "edit" } })],
    ["a running one", planSession("a", { phase: "running" })],
    [
      "one with a request",
      planSession("a", { requests: [approval({ takesFeedback: false })] }),
    ],
    [
      "a draft",
      planSession("a", {
        turns: [turn("t1", { access: "plan", items: [plan("draft")] })],
      }),
    ],
    [
      "a plan that isn't in the newest turn",
      planSession("a", {
        turns: [
          turn("t1", { access: "plan", items: [plan("ready")] }),
          turn("t2", { access: "plan" }),
        ],
      }),
    ],
  ])("isn't offered for %s", async (_, open) => {
    await drawComposer([open]);
    expect(noButton("Start editing")).toBe(true);
  });

  describe("in a session that has its own folder", () => {
    const placed = (mode: "worktree" | "checkout") =>
      planSession("a", {
        record: {
          workspace:
            mode === "worktree"
              ? worktree("a")
              : { mode, path: REPO, branch: "", base: "b" },
        },
      });

    it.each([
      ["worktree", "In this session's worktree, on gd/session/a."],
      ["checkout", "In your current checkout."],
    ] as const)("goes on there: %s", async (mode, words) => {
      const { user } = await drawComposer([placed(mode)]);
      expect(screen.getByText(words)).toBeVisible();
      expect(noButton("Where to edit")).toBe(true);
      await press(user, "Start editing");
      expect(sent("startEditingSession")).toEqual([
        ["a", { mode: "none" }, undefined],
      ]);
      await answer("startEditingSession");
      expect(messages()).toEqual(["Go ahead with the plan."]);
    });

    it("goes on there with another agent too", async () => {
      const { user } = await drawComposer([placed("worktree")]);
      await pickIn(user, "Use another agent", "Codex");
      expect(sent("startEditingSession")).toEqual([]);
      await press(user, "Start editing with Codex");
      expect(sent("startEditingSession")).toEqual([
        ["a", { mode: "none" }, "codex"],
      ]);
    });
  });

  it("is offered again once a later turn was gone back past", async () => {
    await drawComposer([
      planSession("a", {
        turns: [
          turn("t1", { access: "plan", items: [plan("ready")] }),
          turn("t2", { access: "plan", hidden: true }),
        ],
      }),
    ]);
    expect(button("Start editing")).toBeVisible();
  });
});

it("shows how much of the conversation the agent has room for", async () => {
  await drawComposer([
    session("a", { meter: { context: { used: 76_000, window: 200_000 } } }),
    session("b"),
  ]);
  expect(
    screen.getByText(
      "38% of the agent's memory for this conversation is used.",
    ),
  ).toBeInTheDocument();
  await show(session("b"));
  expect(screen.queryByText(/of the agent's memory/)).toBeNull();
});

describe("a folder that is only partly there", () => {
  const cut = (removingBy?: RemovingBy) =>
    session("a", { record: { removingSince: 1, removingBy } });

  it.each<[RemovingBy | undefined, string]>([
    ["keep", "Keep stopped half way. Choose Keep again to finish."],
    [
      "discard",
      "Discard stopped half way. Keep saves the committed work on the branch and deletes the rest.",
    ],
    ["resume", "Resume stopped half way. Choose Resume again to finish."],
    [
      "halfGone",
      "This session's folder is only partly there. Choose Resume to restore it.",
    ],
    [
      "unknown",
      "This session's folder is only partly there. Choose Keep, Resume or Discard.",
    ],
    [
      undefined,
      "This session's folder is only partly there. Choose Keep, Resume or Discard.",
    ],
  ])("locks the box and says why (%s)", async (by, why) => {
    const { user } = await drawComposer([cut(by)]);
    expect(screen.getByText(why)).toBeVisible();
    expect(box()).toHaveAttribute("readonly");
    expect(box()).toHaveAccessibleDescription(why);
    expect(noButton("Send")).toBe(true);
    await user.type(box(), "Go on{Enter}");
    expect(sent("sendToSession")).toEqual([]);
  });

  it("says that it runs, not that it stopped, while the engine is at it", async () => {
    await drawComposer([session("a")]);
    const WHY = /^Keep stopped half way/;
    const RUNS = "This session is being kept.";
    const mark = (removingSince: number | undefined, busy: boolean) =>
      act(() =>
        useAgentStore.setState((s) => ({
          busy: (busy ? { a: "keep" } : {}) as typeof s.busy,
          summaries: {
            a: { ...s.summaries.a, removingSince, removingBy: "keep" },
          },
        })),
      );
    const says = (text: string | RegExp | null) => {
      for (const one of [WHY, RUNS])
        if (one === text) expect(screen.getByText(one)).toBeVisible();
        else expect(screen.queryByText(one)).toBeNull();
      if (text !== null) expect(box()).toHaveAttribute("readonly");
    };
    mark(1, true);
    says(RUNS);
    mark(1, false);
    says(WHY);
    mark(2, true);
    says(RUNS);
    // Left and shown again meanwhile.
    await showNew();
    await show(session("a"));
    says(RUNS);
    // The page that asked for it is gone, as after a reload.
    mark(2, false);
    act(() =>
      useAgentStore.setState((s) => ({
        summaries: { a: { ...s.summaries.a, phase: "committing" } },
      })),
    );
    says(RUNS);
    mark(undefined, false);
    says(null);
  });
});

describe("after a restart", () => {
  const open = () =>
    busy({
      phase: "idle",
      turns: [turn("t1", { outcome: "interrupted" })],
      paused: "restart",
    });

  it("offers to continue beside the paused queue", async () => {
    const { user } = await drawComposer([open()]);
    expect(
      screen.getByText("The queue waits because GitDesktop restarted."),
    ).toBeVisible();
    await press(user, "Continue");
    expect(sent("continueSession")).toEqual([["a"]]);
  });

  it("moves focus to the box when the strip it was on goes", async () => {
    const { user } = await drawComposer([
      busy({ paused: "failed", capabilities: able() }),
    ]);
    await press(user, "Resume queue");
    await happens("a", { kind: "queueChanged", queue: QUEUE });
    expect(noButton("Resume queue")).toBe(true);
    expect(box()).toHaveFocus();
  });
});
