import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LastTurn, SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { useSideChats } from "@/features/agent/store/side";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import type { PrAudit } from "@/lib/pulls/audit";
import {
  draw,
  drawList,
  drawn,
  drop,
  focusedRow,
  goTo,
  heading,
  resetList,
  row,
  rowIds,
  searchField,
  show,
  upsert,
} from "./fixtures/agent/list-harness";
import {
  callsOf,
  channelOf,
  fake,
  settle,
} from "./fixtures/agent/store-harness";
import {
  asking,
  DAY,
  HOUR,
  importedPlan,
  MINUTE,
  manySummaries,
  NO_WORKSPACE,
  NOW,
  OTHER_REPO,
  REPO,
  summary,
  working,
} from "./fixtures/agent/summaries";

const { audits, settings, numbers, renders } = vi.hoisted(() => ({
  /** The rows drawn since a test emptied it: each asks for its number once. */
  renders: [] as string[],
  audits: new Map<string, unknown>(),
  settings: { hotkeys: {} as Record<string, string> },
  numbers: {} as Record<string, number>,
}));
const searchStatus = () => screen.getAllByRole("status")[0];
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => {
  const state = { numbers, ensure: () => undefined };
  return {
    useAgentNumbers: Object.assign(
      (select: (s: typeof state) => unknown) => select(state),
      { getState: () => state },
    ),
    useAgentNumber: (id: string) => {
      renders.push(id);
      return numbers[id];
    },
  };
});
vi.mock("@/features/terminal/session-shells", () => ({}));
vi.mock("@/lib/pulls/audit", () => ({ usePrAuditByBranch: () => audits }));
vi.mock("@/features/pulls/useReconcileLocalPrs", () => ({
  useReconcileLocalPrs: () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSettings: () => ({ data: settings }),
}));

beforeEach(async () => {
  audits.clear();
  for (const id of Object.keys(numbers)) delete numbers[id];
  settings.hotkeys = {};
  await resetList();
});
afterEach(() => {
  vi.useRealTimers();
});

const active = () => useAgentStore.getState().activeId;
const focus = (id: string) => act(() => row(id).focus());
const tabStops = () => rowIds().filter((id) => row(id).tabIndex === 0);

const MIXED = [
  asking("ask"),
  working("work"),
  summary("ready"),
  summary("snoozed", { snoozedUntil: NOW + 2 * HOUR }),
  summary("kept", { kept: true }),
];

describe("rows", () => {
  it("stand in the order of their groups, this repository's only", async () => {
    await drawList([
      ...[...MIXED].reverse(),
      asking("elsewhere", { repoPath: OTHER_REPO }),
    ]);
    expect(drawn()).toEqual([
      "Needs you 1",
      "ask",
      "Working 1",
      "work",
      "Ready for you 1",
      "ready",
      "Snoozed 1",
      "snoozed",
      "Earlier 1",
      "kept",
    ]);
  });

  const SIDE: Partial<SessionSummary> = {
    title: "Why two loops?",
    workspace: NO_WORKSPACE,
    links: [{ type: "sideOf", sessionId: "a" }],
  };

  it("leave out a side chat, whose session carries a mark for it", async () => {
    await drawList([summary("a"), summary("b"), summary("chat", SIDE)]);
    expect(rowIds()).toEqual(["a", "b"]);
    expect(row("a")).not.toHaveTextContent("side chat");
    await upsert(summary("chat", { ...SIDE, unread: true }));
    expect(
      within(row("a")).getByTitle("A side chat has a new answer"),
    ).toHaveTextContent("A side chat has a new answer");
    await upsert(asking("chat", { ...SIDE, unread: true }));
    expect(within(row("a")).getByTitle("A side chat needs you")).toBeVisible();
    // Its own status and group stay as they were.
    expect(drawn()).toEqual(["Ready for you 2", "a", "b"]);
    expect(row("a")).not.toHaveTextContent("Unread");
    expect(row("b")).not.toHaveTextContent("side chat");
    await drop("a");
    expect(drawn()).toEqual(["Needs you 1", "chat", "Ready for you 1", "b"]);
  });

  it("stay out of the fold while a side chat has news", async () => {
    await drawList([
      summary("a", { kept: true }),
      summary("k", { kept: true }),
      summary("chat", SIDE),
    ]);
    act(() => void dispatchAction("agent-toggle-list-tab"));
    expect(drawn()).toEqual(["Earlier 2"]);
    await upsert(summary("chat", { ...SIDE, unread: true }));
    expect(drawn()).toEqual(["Earlier 2", "a"]);
    await upsert(asking("chat", SIDE));
    expect(drawn()).toEqual(["Earlier 2", "a"]);
    await upsert(summary("chat", SIDE));
    expect(drawn()).toEqual(["Earlier 2"]);
  });

  it("open a side chat that has a row of its own", async () => {
    const { user } = await drawList([
      summary("a"),
      summary("own", { ...SIDE, workspace: summary("own").workspace }),
      summary("orphan", {
        ...SIDE,
        links: [{ type: "sideOf", sessionId: "gone" }],
      }),
    ]);
    for (const id of ["own", "orphan"]) {
      await user.click(row(id));
      expect(active()).toBe(id);
    }
  });

  it("name the agent at work, and are found by it, until the next one takes over", async () => {
    const switched = asking("a", { agent: "codex", workingAgent: "claude" });
    const { user } = await drawList([switched]);
    expect(row("a")).toHaveTextContent("Claude · Wants to run a command");
    await user.type(searchField(), "claude");
    expect(rowIds()).toEqual(["a"]);
    await user.clear(searchField());
    await user.type(searchField(), "codex");
    expect(rowIds()).toEqual([]);
    await upsert({ ...switched, workingAgent: undefined });
    expect(row("a")).toHaveTextContent("Codex · ");
  });

  it("are found by what their side chats say", async () => {
    fake.answers.searchSessions = ["chat"];
    const { user } = await drawList([
      summary("a"),
      summary("b"),
      summary("chat", SIDE),
    ]);
    await user.type(searchField(), "two loops");
    expect(rowIds()).toEqual(["a"]);
    await user.clear(searchField());
    await user.type(searchField(), "only said inside");
    await vi.waitFor(() => expect(rowIds()).toEqual(["a"]));
  });

  describe("found by a conversation beside them", () => {
    const chat = summary("chat", { ...SIDE, title: "Which tax rule" });
    const asked = summary("k", {
      ...SIDE,
      agent: "codex",
      title: "Review the retry",
      links: [{ type: "sideOf", sessionId: "b", byAgent: true }],
    });

    it("say where, and lead there with the focus left in the list", async () => {
      const { user } = await drawList([
        summary("a"),
        summary("b"),
        chat,
        asked,
      ]);
      await user.type(searchField(), "re");
      expect(rowIds()).toEqual(["b"]);
      expect(row("b")).toHaveTextContent("In what it asked Codex · Claude");
      await user.clear(searchField());
      expect(row("b")).not.toHaveTextContent("In what");
      await user.type(searchField(), "tax");
      expect(row("a")).toHaveTextContent("In a side chat · Claude");
      await user.click(row("a"));
      expect(active()).toBe("a");
      expect(useSideChats.getState().picked).toEqual({ a: "chat" });
      expect(row("a")).toHaveFocus();
    });

    it("lead there by Open in their menu, too", async () => {
      const { user } = await drawList([summary("a"), summary("b"), chat]);
      await user.type(searchField(), "tax");
      fireEvent.contextMenu(row("a"));
      await user.click(await screen.findByRole("menuitem", { name: "Open" }));
      expect(active()).toBe("a");
      expect(useSideChats.getState()).toMatchObject({
        picked: { a: "chat" },
        landing: null,
      });
      await vi.waitFor(() => expect(row("a")).toHaveFocus());
    });

    it("lead there by the arrow keys, too, which never land elsewhere", async () => {
      fake.answers.searchSessions = ["chat", "k", "c"];
      const { user } = await drawList([
        summary("a"),
        summary("b"),
        summary("c"),
        chat,
        asked,
      ]);
      await user.type(searchField(), "only inside");
      await vi.waitFor(() => expect(rowIds()).toEqual(["a", "b", "c"]));
      focus("a");
      await user.keyboard("{ArrowDown}");
      expect(active()).toBe("b");
      expect(useSideChats.getState()).toMatchObject({
        pickedAsked: { b: "k" },
        wanted: { parentId: "b", tab: "subagents" },
        landing: null,
      });
      expect(row("b")).toHaveFocus();
      // This one was found itself.
      await user.keyboard("{ArrowDown}");
      expect(active()).toBe("c");
      expect(useSideChats.getState().wanted).toBeNull();
      expect(row("c")).not.toHaveTextContent("In ");
    });
  });

  it("name an agent they asked that waits, and since when", async () => {
    const waits = asking("k", {
      ...SIDE,
      agent: "codex",
      since: NOW - 3 * MINUTE,
      links: [{ type: "sideOf", sessionId: "a", byAgent: true }],
    });
    await drawList([
      summary("a", {
        last: { outcome: "done", endedAt: NOW - 5 * HOUR, access: "edit" },
      }),
      asking("b", { since: NOW - 10 * MINUTE }),
      waits,
    ]);
    expect(row("a")).toHaveTextContent("Claude · Codex needs you3m");
    expect(row("a").querySelector("time")?.dateTime).toBe(
      new Date(NOW - 3 * MINUTE).toISOString(),
    );
    expect(drawn()).toEqual(["Needs you 2", "a", "b"]);
  });

  const COUNTS = "+214 -96214 lines added, 96 lines deleted";
  const audit: PrAudit = { label: "#42", state: "merged" };
  const last = (
    outcome: LastTurn["outcome"],
    more: Partial<LastTurn> = {},
  ): Partial<SessionSummary> => ({
    last: { outcome, endedAt: NOW - HOUR, access: "edit", ...more },
  });
  it.each<[string, Partial<SessionSummary>, string]>([
    ["a command to allow", asking("a"), "Claude · Wants to run a commandnow"],
    [
      "a question",
      asking("a", { approvals: 0, questions: 1, agent: "codex" }),
      "Codex · Has a questionnow",
    ],
    ["work", working("a"), "Claude · Running tests2m"],
    ["a start", { phase: "starting", since: NOW }, "Claude · Startingnow"],
    ["a stop", { phase: "stopping", since: NOW }, "Claude · Stoppingnow"],
    [
      "a commit",
      { phase: "committing", since: NOW },
      "Claude · Saving the changesnow",
    ],
    [
      "another window's work",
      working("a", { heldElsewhere: true }),
      "Claude · Running in another window2m",
    ],
    ["changed files", {}, `Claude · 3 files${COUNTS}5m`],
    [
      "an imported plan",
      importedPlan("a", { unread: true }),
      "UnreadClaude · Plan ready",
    ],
    [
      "a report",
      last("done", { artifact: "report", access: "research" }),
      "Claude · Report ready1h",
    ],
    [
      "an answer",
      {
        changes: undefined,
        workspace: NO_WORKSPACE,
        ...last("done", { access: "plan" }),
      },
      "Claude · Answered1h",
    ],
    ["no changes", { changes: undefined }, "Claude · No changes5m"],
    ["a no", last("declined"), "Claude · Stopped after you said no1h"],
    ["a failure", last("failed"), "Claude · Failed1h"],
    // The counts stand beside the words that count files, nowhere else.
    ["a stopped turn", last("stopped"), "Claude · Stopped, edits kept1h"],
    ["an interrupted turn", last("interrupted"), "Claude · Interrupted1h"],
    ["an outcome from a newer build", last("unknown"), "Claude · Finished1h"],
    [
      "a waiting queue",
      { queued: 2, paused: "failed" },
      "Claude · Failed, 2 messages waiting5m",
    ],
    [
      "a usage limit",
      { queued: 1, paused: "limit" },
      "Claude · Hit a usage limit5m",
    ],
    [
      "nothing yet",
      { last: undefined, changes: undefined },
      "Claude · Nothing has run yet1h",
    ],
    ["a kept branch", { kept: true }, "Claude · Kept, PR #42 merged5m"],
    [
      "a timed snooze",
      { snoozedUntil: NOW + 2 * DAY },
      `Claude · 3 files${COUNTS}until Fri`,
    ],
    [
      "a side chat",
      {
        links: [{ type: "sideOf", sessionId: "b" }],
        ...last("done", { artifact: "report" }),
      },
      "Claude · Side chat · Report ready1h",
    ],
    [
      "one of several",
      { groupId: "g", ...last("failed") },
      "One of several agents on this taskClaude · Failed1h",
    ],
  ])("say what they are about: %s", async (_, change, words) => {
    audits.set("gd/session/a", audit);
    await drawList([summary("a", change)]);
    expect(row("a").textContent).toBe(`Session a${words}`);
  });

  it("carry the open session, the pin and the unread mark as words", async () => {
    await drawList([
      summary("a", { pinned: true, unread: true }),
      summary("b"),
    ]);
    act(() => useAgentStore.getState().setActive("b"));
    expect(row("a")).toHaveTextContent("PinnedUnread");
    expect(row("a")).not.toHaveAttribute("aria-current");
    expect(row("b")).toHaveAttribute("aria-current", "true");
  });

  it("tell their full date and number on the time", async () => {
    numbers.a = 12;
    await drawList([summary("a")]);
    const at = new Date(NOW - 5 * MINUTE).toLocaleString();
    expect(within(row("a")).getByText("5m")).toHaveAttribute(
      "title",
      `${at}, #12`,
    );
  });

  it("tell their number on the title when they have no time", async () => {
    numbers.a = 12;
    await drawList([importedPlan("a")]);
    expect(screen.getByText("Session a")).toHaveAttribute(
      "title",
      "Session a, #12",
    );
  });

  it("say that something still runs behind a finished turn, in their group", async () => {
    await drawList([summary("a", { background: true })]);
    expect(drawn()).toEqual(["Ready for you 1", "a"]);
    expect(row("a").textContent).toBe(
      "Session aClaude · Still running in the background5m",
    );
    expect(row("a").querySelector(".animate-spin")).toBeNull();
  });

  it("draw the counts of the open row in its own text color", async () => {
    await drawList([summary("a"), summary("b")]);
    act(() => useAgentStore.getState().setActive("a"));
    const counts = (id: string) =>
      within(row(id)).getByText("+214").parentElement;
    expect(counts("a")).toHaveClass("[&>span]:text-inherit");
    expect(counts("b")).not.toHaveClass("[&>span]:text-inherit");
  });

  it("say what is being done to the session", async () => {
    await drawList([summary("a")]);
    act(() => useAgentStore.setState({ busy: { a: "discard" } }));
    expect(row("a")).toHaveTextContent("Discarding");
    act(() => useAgentStore.setState({ busy: {} }));
    expect(row("a")).toHaveTextContent("3 files");
  });

  it("give up title and note before counts and time when narrow", async () => {
    const long = "Round every total once ".repeat(13).trim();
    await drawList([
      summary("long", { title: long }),
      summary("empty", { title: " " }),
    ]);
    const title = within(row("long")).getByText(long);
    expect(title).toHaveClass("truncate", "min-w-0");
    expect(title).toHaveAttribute("dir", "auto");
    const note = within(row("long")).getByText("Claude · 3 files");
    expect(note).toHaveClass("truncate", "min-w-0");
    expect(within(row("long")).getByText("5m")).toHaveClass("shrink-0");
    expect(row("empty")).toHaveTextContent("Untitled session");
  });

  it("leave the others alone when one changes", async () => {
    await drawList([summary("a"), summary("b"), working("c")]);
    const others = ["a", "b"].map(row);
    renders.length = 0;
    await upsert(working("c", { activity: "Writing" }));
    expect(row("c")).toHaveTextContent("Writing");
    expect(["a", "b"].map(row)).toEqual(others);
    expect(renders).toEqual(["c"]);
  });
});

describe("the keyboard", () => {
  it("walks over group borders and stops at both ends", async () => {
    const { user } = await drawList(MIXED);
    focus("ask");
    const walked: unknown[] = [];
    for (let i = 0; i < 5; i++) {
      await user.keyboard("{ArrowDown}");
      walked.push(focusedRow());
    }
    expect(walked).toEqual(["work", "ready", "snoozed", "kept", "kept"]);
    expect(active()).toBe("kept");
    for (let i = 0; i < 6; i++) await user.keyboard("{ArrowUp}");
    expect(focusedRow()).toBe("ask");
    expect(active()).toBe("ask");
  });

  it("has one tab stop: the open row, else the last one, else the first", async () => {
    await drawList(MIXED);
    expect(tabStops()).toEqual(["ask"]);
    focus("ready");
    expect(tabStops()).toEqual(["ready"]);
    act(() => useAgentStore.getState().setActive("work"));
    expect(tabStops()).toEqual(["work"]);
  });

  it("goes on from the focused row when another one is open", async () => {
    const { user } = await drawList(MIXED);
    act(() => useAgentStore.getState().setActive("ask"));
    focus("snoozed");
    await user.keyboard("{ArrowDown}");
    expect(focusedRow()).toBe("kept");
  });

  it("leaves chords to the app", async () => {
    const { user } = await drawList(MIXED);
    focus("ask");
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}{Control>}s{/Control}");
    expect(focusedRow()).toBe("ask");
    expect(active()).toBeNull();
  });

  it("goes to the row whose title was typed", async () => {
    const { user } = await drawList([
      summary("1", { title: "Add CSV export" }),
      summary("2", { title: "Add invoices" }),
      summary("3", { title: "Fix dates" }),
      summary("4", { title: "Fix paging" }),
    ]);
    focus("1");
    await user.keyboard("fixp");
    expect(focusedRow()).toBe("4");
    expect(active()).toBe("4");
    // A pause starts a new word, and the same letter again goes on to the next one.
    vi.setSystemTime(NOW + 800);
    await user.keyboard("a");
    expect(focusedRow()).toBe("1");
    await user.keyboard("a");
    expect(focusedRow()).toBe("2");
    await user.keyboard("z");
    expect(focusedRow()).toBe("2");
  });

  it("leaves a letter the user gave to an action to that action", async () => {
    settings.hotkeys = { "agent-plan": "w" };
    const { user } = await drawList([
      summary("a", { title: "One" }),
      summary("b", { title: "Work" }),
    ]);
    focus("a");
    await user.keyboard("w");
    expect(focusedRow()).toBe("a");
  });
});

describe("focus", () => {
  it("stays on the same element when its row moves to another group", async () => {
    await drawList([working("a"), summary("b"), summary("c")]);
    focus("a");
    const before = row("a");
    const endedAt = NOW - 9 * MINUTE;
    await upsert(
      summary("a", { last: { outcome: "done", endedAt, access: "edit" } }),
    );
    expect(drawn()).toEqual(["Ready for you 3", "b", "c", "a"]);
    expect(row("a")).toBe(before);
    expect(before).toHaveFocus();
  });

  it("lands on the row in the place of one that went away, without opening it", async () => {
    await drawList([summary("a"), summary("b"), summary("c")]);
    focus("b");
    await drop("b");
    expect(focusedRow()).toBe("c");
    await drop("c");
    expect(focusedRow()).toBe("a");
    expect(active()).toBeNull();
    expect(fake.log).toEqual([]);
    await drop("a");
    expect(searchField()).toHaveFocus();
  });

  it("is left alone when it was somewhere else", async () => {
    const { user } = await drawList([summary("a"), summary("b")]);
    focus("a");
    await user.click(searchField());
    await drop("a");
    expect(searchField()).toHaveFocus();
    focus("b");
    await act(async () => row("b").blur());
    await drop("b");
    expect(document.body).toHaveFocus();
  });

  it("lands on another repository's open row, else on its first", async () => {
    const there = ["x", "y", "z"].map((id) =>
      summary(id, { repoPath: OTHER_REPO }),
    );
    await drawList([summary("a"), summary("b"), ...there]);
    act(() => useAgentStore.getState().setActive("z"));
    focus("b");
    await goTo(OTHER_REPO);
    expect(focusedRow()).toBe("z");
    focus("y");
    await goTo(REPO);
    expect(focusedRow()).toBe("a");
  });

  it("lands when folding takes its row, and the open and pinned rows stay", async () => {
    await drawList([
      summary("top"),
      summary("k1", { kept: true }),
      summary("k2", { kept: true, pinned: true }),
      summary("k3", { kept: true }),
    ]);
    act(() => useAgentStore.getState().setActive("k3"));
    focus("k1");
    act(() => void dispatchAction("agent-toggle-list-tab"));
    expect(drawn()).toEqual([
      "Ready for you 1",
      "top",
      "Earlier 3",
      "k2",
      "k3",
    ]);
    expect(heading(/Earlier/)).toHaveAttribute("aria-expanded", "false");
    expect(focusedRow()).toBe("k3");
  });
});

it("folds from the heading, and a search looks past the fold", async () => {
  const { user } = await drawList([summary("a"), summary("k", { kept: true })]);
  await user.click(heading(/Earlier/));
  expect(drawn()).toEqual(["Ready for you 1", "a", "Earlier 1"]);
  await user.type(searchField(), "k");
  expect(drawn()).toEqual(["Earlier 1", "k"]);
  // It would show nothing during a search, so the shortcut doesn't flip it unseen.
  act(() => void dispatchAction("agent-toggle-list-tab"));
  await user.clear(searchField());
  expect(rowIds()).toEqual(["a"]);
});

describe("search", () => {
  const FOUND = "searchSessions";
  const waitForAsk = (count: number) =>
    vi.waitFor(() => expect(callsOf(FOUND)).toHaveLength(count));
  const answer = (index: number, ids: string[]) =>
    act(async () => {
      await callsOf(FOUND)[index].resolve(ids);
      // The query tells its readers a task later.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

  it("finds what the list knows before anything answers", async () => {
    numbers.three = 12;
    const { user } = await drawList([
      summary("one", { title: "Round totals" }),
      summary("two", {
        agent: "codex",
        links: [{ type: "issue", ref: "#7", title: "Totals drift" }],
      }),
      summary("three", { title: "Dates" }),
    ]);
    const lookFor = async (text: string) => {
      await user.clear(searchField());
      await user.type(searchField(), text);
      return rowIds();
    };
    expect(await lookFor("totals")).toEqual(["one", "two"]);
    expect(await lookFor("totals CODEX")).toEqual(["two"]);
    expect(await lookFor("#7")).toEqual(["two"]);
    expect(await lookFor("#12")).toEqual(["three"]);
    expect(await lookFor("session/three")).toEqual(["three"]);
  });

  it("adds what the conversations hold, for the text in the field only", async () => {
    const { user } = await drawList([
      summary("title", { title: "Cart total" }),
      summary("inside"),
      summary("other"),
    ]);
    await user.type(searchField(), "cart");
    expect(rowIds()).toEqual(["title"]);
    expect(searchStatus()).toHaveTextContent("Searching the conversations…");
    await waitForAsk(1);
    expect(callsOf(FOUND)[0].args).toEqual(["cart"]);
    await user.type(searchField(), "s");
    await answer(0, ["other"]);
    expect(rowIds()).toEqual([]);
    expect(screen.queryByText(/Nothing matches/)).toBeNull();
    await waitForAsk(2);
    expect(callsOf(FOUND)[1].args).toEqual(["carts"]);
    await answer(1, ["inside", "in-another-repository"]);
    await vi.waitFor(() => expect(rowIds()).toEqual(["inside"]));
    expect(searchStatus()).toBeEmptyDOMElement();
  });

  it("says that nothing matches only after an answer", async () => {
    const { user } = await drawList([summary("a")]);
    await user.type(searchField(), "zebra");
    await waitForAsk(1);
    expect(screen.queryByText(/Nothing matches/)).toBeNull();
    await answer(0, []);
    // In the live region, so it is said.
    expect(searchStatus()).toHaveTextContent("Nothing matches your search.");
  });

  it("keeps the title matches when it fails, and asks again", async () => {
    const { user } = await drawList([
      summary("a", { title: "Zebra" }),
      summary("b"),
    ]);
    await user.type(searchField(), "zebra");
    await waitForAsk(1);
    await act(() => callsOf(FOUND)[0].reject());
    await screen.findByText("Couldn't search the conversations.");
    expect(rowIds()).toEqual(["a"]);
    await user.click(screen.getByRole("button", { name: "Retry search" }));
    // The button is gone with the failure.
    await vi.waitFor(() => expect(searchField()).toHaveFocus());
    await waitForAsk(2);
    await answer(1, ["b"]);
    await vi.waitFor(() => expect(rowIds()).toEqual(["a", "b"]));
  });
});

it("shows the composer from New, and the hotkeys choose what it starts", async () => {
  const { user } = await drawList([summary("a")]);
  await user.click(row("a"));
  expect(active()).toBe("a");
  await user.click(screen.getByRole("button", { name: "New" }));
  expect(active()).toBeNull();
  const start = () => useAgentStore.getState().drafts[`new:${REPO}`]?.start;
  act(() => void dispatchAction("agent-plan"));
  expect(start()).toEqual({ access: "plan" });
  act(() => void dispatchAction("agent-research"));
  expect(start()).toEqual({ access: "research" });
  act(() => void dispatchAction("focus-filter"));
  expect(searchField()).toHaveFocus();
});

it("opens one session once under StrictMode", async () => {
  draw({ strict: true });
  await show([summary("a")]);
  fireEvent.click(row("a"));
  await act(async () => {
    await settle();
    await channelOf("a").open();
  });
  expect(fake.log).toEqual(["open a"]);
});

describe("many sessions", () => {
  it("draws every odd one of the fixtures", async () => {
    await drawList(manySummaries());
    // The side chat is shown by its session.
    const own = manySummaries().filter(
      ({ id, repoPath }) => repoPath === REPO && id !== "side",
    );
    expect(rowIds().toSorted()).toEqual(own.map(({ id }) => id).toSorted());
  });

  it("draws 2,000 rows, and changes one without drawing the rest", async () => {
    const many = Array.from({ length: 2000 }, (_, index) =>
      summary(`s${index}`, {
        kept: index % 3 === 0,
        last: {
          outcome: "done",
          endedAt: NOW - index * MINUTE,
          access: "edit",
        },
      }),
    );
    draw();
    const start = performance.now();
    await show(many);
    const first = performance.now() - start;
    expect(rowIds()).toHaveLength(2000);
    const again = performance.now();
    await upsert(working("s1"));
    const change = performance.now() - again;
    console.info(
      `2,000 rows: first ${first.toFixed(0)} ms, one change ${change.toFixed(0)} ms`,
    );
    // Compared with itself, since jsdom on a busy machine has no fixed speed.
    expect(change).toBeLessThan(first / 3);
  }, 30_000);
});
