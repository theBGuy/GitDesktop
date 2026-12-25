import { act, cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Item, SubagentStatus } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import {
  draw,
  put,
  putTurns,
  resetPanel,
} from "./fixtures/agent/panel-harness";
import {
  runningTurn,
  session,
  step,
  subagent,
  turn,
} from "./fixtures/agent/panel-sessions";
import { CAPABILITIES } from "./fixtures/agent/sessions";

vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  ...(await import("./fixtures/agent/panel-fakes")).git,
}));

beforeEach(() => resetPanel());
afterEach(cleanup);

const open = (id = "s") => draw(id, { tab: "subagents" });
const pane = () => screen.getByRole("group", { name: "Subagents" });
const rows = () =>
  within(pane())
    .getAllByRole("button")
    .filter((one) => one.hasAttribute("aria-expanded"));
const steps = () =>
  screen.queryAllByTestId("step").map((one) => one.textContent);

describe("with no subagents", () => {
  it.each([
    [
      "an agent that can use them",
      CAPABILITIES,
      "No subagents yet. When the agent hands work to another agent, you can follow it here.",
    ],
    [
      "an agent that can't",
      { ...CAPABILITIES, subagents: false },
      "This agent doesn't report its subagents.",
    ],
    [
      "an agent with its own words for it",
      {
        ...CAPABILITIES,
        subagents: false,
        notes: [{ feature: "subagents", text: "It keeps them to itself." }],
      },
      "It keeps them to itself.",
    ],
  ])("says so for %s", (_, capabilities, text) => {
    put(session("s", [turn("t1")], {}, { capabilities }));
    open();
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});

it("lists the newest turn first, without the ones a rewind hid", () => {
  put(
    session("s", [
      turn("t1", { items: [subagent("a"), subagent("b")] }),
      turn("t2", { hidden: true, items: [subagent("gone")] }),
      turn("t3", { items: [subagent("c")] }),
    ]),
  );
  open();
  expect(screen.getAllByRole("heading").map((one) => one.textContent)).toEqual([
    "Turn 2",
    "Turn 1",
  ]);
  expect(rows().map((row) => row.textContent)).toEqual([
    expect.stringContaining("Agent c"),
    expect.stringContaining("Agent a"),
    expect.stringContaining("Agent b"),
  ]);
});

it("draws exactly the steps that ran under it, a later turn's included", async () => {
  put(
    session("s", [
      turn("t1", {
        items: [
          subagent("a"),
          step("s1", "a"),
          step("mine"),
          step("s2", "b"),
          { ...step("asks", "a"), shownElsewhere: true } as Item,
        ],
      }),
      turn("t2", { items: [step("s3", "a")] }),
      turn("t3", { hidden: true, items: [step("s4", "a")] }),
    ]),
  );
  const { user } = open();
  expect(rows()[0]).toHaveTextContent("2 steps");
  expect(steps()).toEqual([]);
  await user.click(rows()[0]);
  expect(steps()).toEqual(["s1 in t1", "s3 in t2"]);
});

it("opens a running one by itself, until the user says otherwise", async () => {
  const running = (id: string) =>
    runningTurn("t1", {
      items: [subagent("a", { status: "running" }), step(id, "a")],
    });
  put(session("s", [running("s1")], { phase: "running" }));
  const { user } = open();
  expect(steps()).toEqual(["s1 in t1"]);
  // The tab says how many run.
  expect(
    screen.getByRole("tab", { name: /Subagents.*1 running/ }),
  ).toBeInTheDocument();
  await user.click(rows()[0]);
  putTurns("s", [running("s2")]);
  expect(steps()).toEqual([]);
});

it("shows its whole report, and says when it has no steps", async () => {
  const summary = "First line.\nSecond line.";
  put(session("s", [turn("t1", { items: [subagent("a", { summary })] })]));
  const { user } = open();
  await user.click(rows()[0]);
  expect(
    screen.getByText(
      (_, one) => one?.tagName === "P" && one.textContent === summary,
    ),
  ).toBeInTheDocument();
  expect(screen.getByText("It didn't report its steps.")).toBeInTheDocument();
});

it("has a word for every status", () => {
  const words: Record<SubagentStatus, string> = {
    running: "Running",
    done: "Done",
    failed: "Failed",
    stopped: "Stopped",
    unknown: "Finished",
  };
  const all = Object.keys(words) as SubagentStatus[];
  put(
    session("s", [
      turn("t1", { items: all.map((status) => subagent(status, { status })) }),
    ]),
  );
  open();
  for (const [at, status] of all.entries())
    expect(rows()[at]).toHaveTextContent(words[status]);
});

it("walks with arrow keys, one tab stop for the list", async () => {
  put(
    session("s", [
      turn("t1", { items: ["a", "b", "c"].map((id) => subagent(id)) }),
    ]),
  );
  const { user } = open();
  expect(rows().map((row) => row.tabIndex)).toEqual([0, -1, -1]);
  rows()[0].focus();
  await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  expect(rows()[2]).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(rows()[2]).toHaveAttribute("aria-expanded", "true");
});

it("says when the session couldn't be opened", () => {
  useAgentStore.setState({
    summaries: { s: session("s", []).summary },
    openErrors: {},
  });
  open();
  expect(screen.getByText("Opening the session…")).toBeInTheDocument();
  act(() => useAgentStore.setState({ openErrors: { s: new Error("x") } }));
  expect(
    screen.getByText("This session couldn't be opened."),
  ).toBeInTheDocument();
});
