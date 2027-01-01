import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Capabilities, Item, Turn } from "@/features/agent/contract";
import { Timeline } from "@/features/agent/conversation/Timeline";
import { useAgentStore } from "@/features/agent/store";
import { useSideChats } from "@/features/agent/store/side";
import {
  drawPart,
  put,
  resetScreen,
  send,
} from "./fixtures/agent/session-harness";
import {
  approval,
  edit,
  KINDS,
  linesOf,
  PLAN,
  prompt,
  REPORT,
  read,
  run,
  running,
  STATUSES,
  type ToolItem,
  text,
  thought,
  tool,
  turn,
} from "./fixtures/agent/session-turns";
import { CAPABILITIES, expectedSnapshot } from "./fixtures/agent/sessions";
import { callsOf, settle } from "./fixtures/agent/store-harness";
import { NOW, summary } from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({}));

const onViewDiff = vi.fn();
const onOpenSubagents = vi.fn();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  resetScreen();
  onViewDiff.mockClear();
  onOpenSubagents.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

const drawTurns = (turns: Turn[], capabilities: Partial<Capabilities> = {}) => {
  put("s", {
    turns,
    phase: turns.at(-1)?.outcome ? "idle" : "running",
    capabilities: { ...CAPABILITIES, ...capabilities },
  });
  return drawPart(
    <Timeline
      sessionId="s"
      onViewDiff={onViewDiff}
      onOpenSubagents={onOpenSubagents}
    />,
  );
};
const drawItems = (items: Item[], change: Partial<Turn> = {}) =>
  drawTurns([turn("t1", items, change)]);

const upsert = (item: Item) =>
  send("s", { kind: "itemUpserted", turnId: "t1", item });
const output = () => screen.getByRole("group", { name: "Output" });
const rowOf = (words: string) => {
  const row = screen.getByText(words).closest("[data-timeline-row]");
  if (!row) throw new Error(`no row for ${words}`);
  return row as HTMLElement;
};

describe("who answered", () => {
  const lines = () =>
    screen
      .getAllByText("You")
      .map((one) =>
        [...(one.parentElement?.children ?? [])].map(
          (part) => part.textContent,
        ),
      );

  it("is said once a second agent worked here", () => {
    drawTurns([turn("t1"), turn("t2", [], { agent: "codex" })]);
    expect(lines().map((parts) => parts.join(" "))).toEqual([
      "You · Claude · 10 minutes ago",
      "You · Codex · 10 minutes ago",
    ]);
  });

  it("isn't while there is one, nor for a turn that was gone back past", () => {
    drawTurns([
      turn("t1"),
      turn("t2", [], { agent: "codex", hidden: true }),
      turn("t3"),
    ]);
    expect(lines()).toEqual([
      ["You", "10 minutes ago"],
      ["You", "10 minutes ago"],
    ]);
  });
});

describe("items", () => {
  /** Total over the union: a new kind of item fails to compile here. */
  const SHOWN: Record<Item["type"], { item: Item; look: () => void }> = {
    text: {
      item: text("text", "Hello **there**"),
      look: () => expect(screen.getByText("there").tagName).toBe("STRONG"),
    },
    reasoning: {
      item: thought("reasoning", "Cents **first**"),
      look: () => {
        const row = screen.getByRole("button", { name: /Thought/ });
        expect(row.getAttribute("aria-expanded")).toBe("false");
        fireEvent.click(row);
        screen.getByText("Cents first");
        // Open, its own words, never read as Markdown.
        screen.getByText("Cents **first**");
      },
    },
    tool: {
      item: tool("tool", "mcp", "linear/create_issue"),
      look: () => screen.getByText("linear/create_issue"),
    },
    tasks: {
      item: {
        type: "tasks",
        id: "tasks",
        entries: [
          { text: "Find it", status: "done" },
          { text: "Fix it", status: "doing" },
          { text: "Test it", status: "todo" },
        ],
      },
      look: () => {
        const box = within(screen.getByRole("region", { name: "Tasks" }));
        box.getByText("1 of 3 done");
        expect(
          box.getAllByRole("listitem").map((one) => one.textContent),
        ).toEqual(["DoneFind it", "In progressFix it", "To doTest it"]);
      },
    },
    plan: {
      item: PLAN,
      look: () => {
        const plan = screen.getByRole("region", { name: /^Keep drafts/ });
        within(plan).getByText("Write there first.");
      },
    },
    report: {
      item: REPORT,
      look: () => screen.getByRole("region", { name: /^Why login/ }),
    },
    steer: {
      item: {
        type: "steer",
        id: "steer",
        prompt: prompt("Use integers"),
        state: "returned",
      },
      look: () => {
        screen.getByText("Use integers");
        screen.getByText("· Not read, so it came back to you");
      },
    },
    subagent: {
      item: {
        type: "subagent",
        id: "subagent",
        name: "Explorer",
        status: "done",
        summary: "Two call sites.",
      },
      look: () => {
        const row = within(rowOf("Explorer"));
        row.getByText("Done");
        row.getByText("Two call sites.");
      },
    },
    answered: {
      item: {
        type: "answered",
        id: "answered",
        requestId: "q",
        summary: "Euro",
      },
      look: () => screen.getByText("Euro"),
    },
    note: {
      item: {
        type: "note",
        id: "note",
        code: "fresh",
        text: "Started <b>a new</b> one.",
      },
      look: () => {
        const note = screen.getByText("Started <b>a new</b> one.");
        expect(note.closest("[aria-live], [role=status]")).toBeNull();
      },
    },
  };

  it("say of a message that the user took back why it came back", () => {
    drawItems([
      {
        type: "steer",
        id: "steer",
        prompt: prompt("Only the totals"),
        state: "takenBack",
      },
    ]);
    screen.getByText("Only the totals");
    screen.getByText("· Flagged, so it came back to you");
  });

  it.each(Object.entries(SHOWN))("show %s", async (_, { item, look }) => {
    drawItems([item]);
    // A plan or a report shows once the user's folders were looked up.
    await act(async () => void (await settle()));
    look();
  });

  it("warn about guarded files, outside the steps that fold", () => {
    const paths = Array.from({ length: 5 }, (_, i) => `a/b${i}/package.json`);
    const words = `This turn changed files that can start programs on your computer: ${paths.join(", ")}.`;
    drawItems([
      read("r1"),
      read("r2"),
      { type: "note", id: "g", code: "guardedFiles", text: words },
      { type: "note", id: "n", code: "neverHeardOf", text: "Something else." },
    ]);
    expect(rowOf(words)).toHaveTextContent(/^Warning:/);
    expect(rowOf(words)).toBeVisible();
    expect(rowOf("Something else.")).not.toHaveTextContent("Warning:");
  });

  it.each(["unsavedNames", "guardedUnchecked", "hookFailed"])(
    "warn about %s too",
    (code) => {
      drawItems([{ type: "note", id: "w", code, text: "Look at this." }]);
      expect(rowOf("Look at this.")).toHaveTextContent(/^Warning:/);
    },
  );

  it("leave out one of a newer build, and show the rest", () => {
    const newer = { type: "hologram", id: "h" } as unknown as Item;
    drawItems([text("a", "Before"), newer, text("b", "After")]);
    screen.getByText("Before");
    screen.getByText("After");
    expect(
      document.querySelector('[data-timeline-row="h"]')?.childNodes,
    ).toHaveLength(0);
  });

  it("show the session both folds agree on", () => {
    put("s", expectedSnapshot);
    drawPart(
      <Timeline
        sessionId="s"
        onViewDiff={onViewDiff}
        onOpenSubagents={onOpenSubagents}
      />,
    );
    screen.getByText("Hello, wörld 🎉");
    screen.getByText("Back on");
    // Rewound past.
    expect(screen.queryByText("Try the other way")).toBeNull();
    // What came along is named; its text is not the user's words.
    screen.getByText("Which currency?");
    expect(screen.queryByText("All of them.")).toBeNull();
  });

  it("close a plan that another replaced, and name what a plan got wrong", async () => {
    const { user } = drawItems([
      { ...PLAN, id: "old", title: "Old plan", state: "superseded" } as Item,
      { ...PLAN, missingPaths: ["src/gone.ts"] } as Item,
    ]);
    const old = screen.getByRole("button", {
      name: "Old plan Replaced by a newer plan",
    });
    await user.click(old);
    screen.getByRole("region", { name: "Old plan" });
    screen.getByText("It names a file that isn't in the repository:");
    screen.getByText("src/gone.ts");
  });

  it("say that a plan is still being written", () => {
    drawItems([{ ...PLAN, state: "draft" } as Item]);
    screen.getByText("Still being written");
  });

  it("count a subagent's steps and lead to them, or to its conversation", async () => {
    const agent = (id: string, sessionId?: string): Item => ({
      type: "subagent",
      id,
      name: id,
      status: "running",
      sessionId,
    });
    const { user } = drawItems([
      agent("Explorer"),
      ...["a", "b", "c"].map((one) => read(one, { parentId: "Explorer" })),
      agent("Reviewer", "other"),
    ]);
    within(rowOf("Explorer")).getByText("3 steps");
    await user.click(
      screen.getByRole("button", { name: "View the steps of Explorer" }),
    );
    expect(onOpenSubagents).toHaveBeenCalledOnce();
    // No session is listed for it yet, so the tab is as far as it leads.
    await user.click(screen.getByRole("button", { name: "View Reviewer" }));
    expect(onOpenSubagents).toHaveBeenCalledTimes(2);
    act(() =>
      useAgentStore.setState((s) => ({
        summaries: { ...s.summaries, other: summary("other") },
      })),
    );
    await user.click(screen.getByRole("button", { name: "Open Reviewer" }));
    expect(onOpenSubagents).toHaveBeenCalledTimes(2);
    expect(Object.values(useSideChats.getState().pickedAsked)).toEqual([
      "other",
    ]);
  });

  it("link to files in an edit turn, not in research", () => {
    const words = text("a", "See `src/cart.ts`.");
    const { unmount } = drawItems([words]);
    expect(document.querySelector("[data-gd-file]")?.textContent).toBe(
      "src/cart.ts",
    );
    unmount();
    drawItems([words], { access: "research" });
    screen.getByText("src/cart.ts");
    expect(document.querySelector("[data-gd-file]")).toBeNull();
  });

  it("show hostile text as text", () => {
    const evil = "<img src=x onerror=alert(1)>";
    drawItems(
      [tool("x", "other", evil), run(evil), read(`${"deep/".repeat(400)}x.ts`)],
      { prompt: prompt(evil) },
    );
    expect(screen.getAllByText(evil)).toHaveLength(3);
    expect(document.querySelector("img")).toBeNull();
  });
});

describe("prompts", () => {
  it("say who sent them, when, and in which style", () => {
    drawTurns([
      turn("a", [], {
        access: "research",
        researchStyle: "deep",
        prompt: prompt("Look into it"),
      }),
      turn("b", [], { trigger: "agent", prompt: prompt("Not the user's") }),
      turn("c", [], { startedAt: undefined, endedAt: undefined }),
    ]);
    const [a, b, c] = screen.getAllByRole("group", { name: /./ });
    within(a).getByText("You");
    within(a).getByText("Deep research");
    within(a).getByText("10 minutes ago");
    within(b).getByText("Started by the agent");
    expect(within(b).queryByText("Not the user's")).toBeNull();
    within(c).getByText("Imported");
  });

  it("name what went along", () => {
    drawTurns([
      turn("a", [], {
        prompt: prompt("Fix these", {
          attachments: [
            { id: "1", name: "cart.png", mime: "image/png", bytes: 2048 },
          ],
          comments: [
            {
              path: "src/deep/cart.ts",
              side: "new",
              line: 10,
              excerpt: "",
              text: "Round here",
            },
          ],
        }),
      }),
    ]);
    const chips = within(screen.getByRole("list", { name: "Sent along" }))
      .getAllByRole("listitem")
      .map((one) => one.textContent);
    expect(chips).toEqual(["cart.png2.0 KB", "Comment on cart.ts:10"]);
  });
});

describe("steps", () => {
  const every = Object.keys(KINDS).flatMap((kind) =>
    Object.keys(STATUSES).map((status) => [kind, status] as const),
  );

  it.each(every)("say what a %s step that is %s did", (kind, status) => {
    const kinds = kind as ToolItem["tool"];
    drawItems([
      tool("x", kinds, "target.ts", { status: status as ToolItem["status"] }),
    ]);
    const row = rowOf("target.ts");
    expect(row.textContent?.replace("target.ts", "")).toMatch(/^[A-Z][a-z]+/);
    const isPlain = ["running", "done", "unknown"].includes(status);
    expect(/Failed|Declined|Stopped/.test(row.textContent ?? "")).toBe(
      !isPlain,
    );
  });

  it("stand alone when they run or went wrong", () => {
    const odd = ["running", "failed", "declined", "stopped"] as const;
    drawItems([
      read("a"),
      read("b"),
      ...odd.map((status) => read(status, { status })),
    ]);
    screen.getByRole("button", { name: "Read a and 1 more" });
    for (const status of odd) rowOf(status);
  });

  it("open a group to its members, and an edit to its diff", async () => {
    const { user } = drawItems([
      read("src/a.ts"),
      read("src/b.ts"),
      text("x", "Now the edits."),
      edit("C:/worktrees/s/src/cart.ts", 6, 1),
    ]);
    const group = screen.getByRole("button", { name: /src\/a\.ts and 1 more/ });
    expect(screen.queryAllByText("src/b.ts")).toHaveLength(0);
    await user.click(group);
    expect(screen.queryAllByText("src/b.ts")).not.toHaveLength(0);
    screen.getByText("6 lines added, 1 line deleted");
    await user.click(
      screen.getByRole("button", { name: "View diff of src/cart.ts" }),
    );
    expect(onViewDiff).toHaveBeenCalledWith({
      path: "C:/worktrees/s/src/cart.ts",
      turnId: "t1",
    });
  });

  it("list the files of one edit, each with its own diff", async () => {
    const files = ["src/a.ts", "src/b.ts"].map((path) => ({
      path,
      change: "edit" as const,
      additions: 2,
      deletions: 0,
    }));
    const { user } = drawItems([tool("e", "edit", undefined, { files })]);
    await user.click(screen.getByRole("button", { name: "Edited 2 files" }));
    await user.click(
      screen.getByRole("button", { name: "View diff of src/b.ts" }),
    );
    expect(onViewDiff).toHaveBeenCalledWith({ path: "src/b.ts", turnId: "t1" });
  });

  it("offer no diff of an edit that changed nothing", () => {
    drawItems([
      edit("a.ts", 0, 0, { status: "failed" }),
      edit("b.ts", 0, 0, { status: "declined" }),
    ]);
    expect(screen.queryByRole("button", { name: /View diff/ })).toBeNull();
  });

  it("open a long command to the whole of it", async () => {
    const long = `node -e "${"x".repeat(90)}"\necho done`;
    const { user } = drawItems([run(long)]);
    await user.click(screen.getByRole("button", { name: /Ran/ }));
    expect(document.querySelector("pre")?.textContent).toBe(long);
  });
});

describe("a step that waits for an answer", () => {
  const ASKS = "Waits for your answer";
  const ask = (at: number, itemId: string) =>
    send("s", {
      kind: "requestOpened",
      request: approval("q", { at, itemId }),
    });

  it("says so in place of its status, and its time stands still", async () => {
    const step = run("npm test", {
      status: "running",
      startedAt: NOW - 65_000,
      stoppable: true,
    });
    drawTurns([running("t1", [step])]);
    expect(rowOf("npm test")).toHaveTextContent(/^Running/);
    screen.getByText("No output yet.");
    await ask(NOW - 60_000, step.id);
    const row = rowOf("npm test");
    expect(row).toHaveTextContent(new RegExp(`^Run ${ASKS} npm test5s$`));
    expect(screen.queryByText("No output yet.")).toBeNull();
    await send("s", { kind: "requestClosed", requestId: "q", by: "user" });
    expect(rowOf("npm test")).toHaveTextContent(/^Running/);
    expect(screen.queryByText(ASKS)).toBeNull();
  });

  it("names no time where all of it was the wait", async () => {
    const step = run("npm test", {
      status: "running",
      startedAt: NOW - 60_000,
    });
    drawTurns([running("t1", [step])]);
    await ask(NOW - 59_900, step.id);
    expect(rowOf("npm test")).toHaveTextContent(
      new RegExp(`${ASKS} npm test$`),
    );
  });

  it("goes on from there once the engine has left the wait out", async () => {
    const step = run("npm test", {
      status: "running",
      startedAt: NOW - 65_000,
    });
    drawTurns([running("t1", [step])]);
    await ask(NOW - 60_000, step.id);
    // It waited for 60 s, so the start moves up by them.
    const item = { ...step, startedAt: NOW - 5000 } as Item;
    await send(
      "s",
      { kind: "requestClosed", requestId: "q", by: "user" },
      { kind: "itemUpserted", turnId: "t1", item },
    );
    expect(rowOf("npm test")).toHaveTextContent(/^Running npm test5s/);
  });

  it("offers no diff of an edit that isn't made", async () => {
    const step = edit("src/a.ts", 1, 1, { status: "running" });
    drawTurns([running("t1", [step, edit("src/b.ts")])]);
    await ask(NOW, step.id);
    expect(rowOf(ASKS)).toHaveTextContent(/^Edit/);
    expect(
      screen
        .getAllByRole("button", { name: /^View diff/ })
        .map((one) => one.getAttribute("aria-label")),
    ).toEqual(["View diff of src/b.ts"]);
  });
});

it("draws no text whose words became the plan's card", async () => {
  drawTurns([turn("t1", [text("a", ""), PLAN, text("b", "And a question.")])]);
  await act(async () => void (await settle()));
  expect(
    [...document.querySelectorAll<HTMLElement>("[data-timeline-row]")].map(
      (one) => one.dataset.timelineRow,
    ),
  ).toEqual([PLAN.id, "b"]);
});

describe("a goal's answer", () => {
  const goal = prompt("Go on", {
    context: [{ type: "goal", title: "Goal", body: "All tests pass" }],
  });
  const under = (words: string, change: Partial<Turn> = {}) =>
    drawTurns([turn("t1", [text("a", words)], { prompt: goal, ...change })]);

  it("leaves out the line that is for GitDesktop", () => {
    under("Two tests are left.\n\n**GOAL NOT MET:** two tests fail");
    screen.getByText("Two tests are left.");
    expect(screen.queryByText(/GOAL/)).toBeNull();
  });

  it("isn't there when it was only that line", () => {
    under("GOAL MET", { trigger: "goal", prompt: prompt("Go on") });
    expect(document.querySelector("[data-timeline-row]")).toBeNull();
  });

  it("stays whole in a turn without a goal", () => {
    under("GOAL MET", { prompt: prompt("What does the line say?") });
    screen.getByText("GOAL MET");
  });
});

it("shows git's reason for changes that weren't saved, and no code of the engine's", () => {
  const none = (id: string, reason: "noChanges" | "refused", detail: string) =>
    turn(id, [], {
      outcome: "failed",
      error: `Error ${id}`,
      checkpoint: { type: "none", reason, detail },
    });
  drawTurns([
    none("t1", "noChanges", "neverAsked"),
    none("t2", "refused", "hook: no"),
  ]);
  screen.getByText("Error t1");
  screen.getByText("hook: no");
  expect(screen.queryByText(/neverAsked/)).toBeNull();
});

describe("a command's output", () => {
  const long = { text: linesOf(500), droppedBytes: 0 };

  it("shows its end while it runs, and all of it when asked", async () => {
    const going = run("pnpm test", { status: "running", output: long });
    const { user } = drawTurns([running("t1", [going])]);
    expect(output().textContent?.split("\n")).toHaveLength(200);
    screen.getByText("Showing the last 200 lines.");
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
    await upsert({ ...going, status: "done" } as Item);
    await user.click(screen.getByRole("button", { name: "Show all" }));
    expect(output().textContent?.split("\n")).toHaveLength(500);
    expect(document.activeElement).toBe(output());
  });

  it("says what wasn't kept, and shows no codes", () => {
    const esc = String.fromCharCode(27);
    drawItems([
      run("x", {
        output: { text: `${esc}[32mgreen${esc}[0m`, droppedBytes: 1_048_576 },
      }),
    ]);
    screen.getByText("1.0 MB of output wasn't kept.");
    expect(output().textContent).toBe("green");
  });

  it("is open for the newest turn and a failure, else closed", () => {
    const done = { output: { text: "ok", droppedBytes: 0 }, exitCode: 0 };
    drawTurns([
      turn("t0", [
        run("old", done),
        run("broken", { ...done, status: "failed", exitCode: 1 }),
      ]),
      turn("t1", [run("new", done)]),
    ]);
    const isOpen = (name: string) =>
      screen
        .getByRole("button", { name: new RegExp(name) })
        .getAttribute("aria-expanded");
    expect(["old", "broken", "new"].map(isOpen)).toEqual([
      "false",
      "true",
      "true",
    ]);
    within(rowOf("broken")).getByText("exit 1");
  });

  it("stays as the reader left it", async () => {
    const going = run("x", { status: "running" });
    const { user } = drawTurns([running("t1", [going])]);
    expect(output().textContent).toBe("No output yet.");
    await user.click(screen.getByRole("button", { name: /Running/ }));
    await upsert({
      ...going,
      output: { text: "more", droppedBytes: 0 },
    } as Item);
    expect(screen.queryByRole("group", { name: "Output" })).toBeNull();
  });

  it("keeps its own bottom in view until the reader scrolls up", async () => {
    const going = run("x", { status: "running" });
    drawTurns([running("t1", [going])]);
    const box = output();
    vi.spyOn(box, "scrollHeight", "get").mockReturnValue(500);
    vi.spyOn(box, "clientHeight", "get").mockReturnValue(100);
    const more = (words: string) =>
      send("s", {
        kind: "itemDelta",
        turnId: "t1",
        itemId: going.id,
        field: "output",
        text: words,
      });
    await more("one\n");
    expect(box.scrollTop).toBe(500);
    act(() => {
      box.scrollTop = 40;
      fireEvent.scroll(box);
    });
    await more("two\n");
    expect(box.scrollTop).toBe(40);
  });

  it("offers Stop only for what can be stopped", async () => {
    const stoppable = { status: "running", stoppable: true } as const;
    const stop = () =>
      screen.queryByRole("button", { name: "Stop this command" });
    const cases: [Partial<ToolItem>, Partial<Capabilities>, boolean][] = [
      [stoppable, {}, true],
      [{ ...stoppable, stoppable: false }, {}, false],
      [{ ...stoppable, status: "done" }, {}, false],
      [stoppable, { stopItem: false }, false],
    ];
    for (const [change, capabilities, isThere] of cases) {
      const { unmount } = drawTurns(
        [running("t1", [run("x", change)])],
        capabilities,
      );
      expect(stop() !== null).toBe(isThere);
      unmount();
    }
    const { user } = drawTurns([running("t1", [run("x", stoppable)])]);
    await user.click(stop() as HTMLElement);
    expect(callsOf("stopSessionItem").map(({ args }) => args)).toEqual([
      ["s", "run-x"],
    ]);
  });

  it("says why a command can't be stopped on its own", () => {
    const note = "Codex can only stop the whole turn.";
    drawTurns(
      [running("t1", [run("x", { status: "running", stoppable: true })])],
      { stopItem: false, notes: [{ feature: "stopItem", text: note }] },
    );
    screen.getByText(note);
  });
});
