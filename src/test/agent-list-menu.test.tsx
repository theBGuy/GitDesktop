import {
  act,
  createEvent,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { useGoneFolders } from "@/features/agent/store/folders";
import {
  drawList,
  drop,
  focusedRow,
  goTo,
  resetList,
  row,
  rowIds,
  searchField,
  upsert,
} from "./fixtures/agent/list-harness";
import { callsOf, fake } from "./fixtures/agent/store-harness";
import {
  asking,
  DAY,
  HOUR,
  NO_WORKSPACE,
  NOW,
  OTHER_REPO,
  REPO,
  summary,
  working,
} from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
const git = vi.hoisted(() => ({ count: vi.fn(), files: vi.fn() }));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  gitBranchAheadCount: git.count,
  gitRangeFiles: git.files,
}));
vi.mock("@/features/agent/agentNumber", () => {
  const state = { numbers: {}, ensure: () => undefined };
  return {
    useAgentNumbers: Object.assign(
      (select: (s: typeof state) => unknown) => select(state),
      { getState: () => state },
    ),
    useAgentNumber: () => undefined,
  };
});
vi.mock("@/features/terminal/session-shells", () => ({
  endSessionShell: async () => undefined,
  releaseFolder: async () => ({
    forget: async () => undefined,
    done: () => undefined,
  }),
}));
vi.mock("@/lib/stores/worktree-removal", () => ({
  certainRemoveRefusal: async () => null,
}));
vi.mock("@/lib/pulls/audit", () => ({ usePrAuditByBranch: () => new Map() }));
vi.mock("@/features/pulls/useReconcileLocalPrs", () => ({
  useReconcileLocalPrs: () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSettings: () => ({ data: undefined }),
}));

beforeEach(async () => {
  git.count.mockResolvedValue(0);
  git.files.mockResolvedValue([{ path: "a" }]);
  await resetList();
});
afterEach(() => {
  vi.useRealTimers();
});

const focus = (id: string) => act(() => row(id).focus());
const menu = () => screen.getByRole("menu");
/** Every item, a held one with "held: " in front. */
const items = () =>
  within(menu())
    .getAllByRole("menuitem")
    .map(
      (one) =>
        `${one.hasAttribute("data-disabled") ? "held: " : ""}${one.textContent}`,
    );
async function openMenu(id: string, key = { key: "F10", shiftKey: true }) {
  focus(id);
  fireEvent.keyDown(row(id), key);
  await screen.findByRole("menu");
  // It takes the keys once it has the focus. Not `vi.waitFor`, which moves the clock.
  await waitFor(() =>
    expect(menu().contains(document.activeElement)).toBe(true),
  );
}
const pick = async (user: UserEvent, name: string | RegExp) =>
  user.click(await screen.findByRole("menuitem", { name }));
// While a submenu opens, Base UI lets no pointer through to it.
const pickSub = async (name: string) =>
  fireEvent.click(await screen.findByRole("menuitem", { name }));
const patches = () => callsOf("configureSession").map(({ args }) => args[1]);

const side = (change: Partial<SessionSummary> = {}) =>
  summary("side", {
    workspace: NO_WORKSPACE,
    links: [{ type: "sideOf", sessionId: "a" }],
    ...change,
  });

const CUT = { removingSince: NOW, removingBy: "keep" } as const;

it("puts a session that needs you for its goal aside", async () => {
  const goal = {
    state: "stopped" as const,
    why: "blocked" as const,
    turn: 2,
    maxTurns: 10,
    asks: true,
  };
  const { user } = await drawList([summary("a", { goal })]);
  await openMenu("a");
  expect(items()).toContain("Move to Earlier");
  await pick(user, "Move to Earlier");
  expect(patches()).toEqual([{ settledAt: expect.any(Number) }]);
});

describe("what the menu offers", () => {
  const ELSEWHERE = "(open in another window)";
  it.each<[string, SessionSummary[], string[]]>([
    [
      "ready with changes",
      [summary("a")],
      [
        "Open",
        "Keep",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "Discard…",
      ],
    ],
    [
      "at work",
      [working("a", { unread: true, pinned: true })],
      [
        "Open",
        "Stop",
        "held: Keep (still working)",
        "Unpin",
        "Snooze",
        "Mark as read",
        "held: Discard… (still working)",
      ],
    ],
    [
      "stopping",
      [working("a", { phase: "stopping" })],
      [
        "Open",
        "held: Keep (still working)",
        "Pin",
        "Snooze",
        "Mark as unread",
        "held: Discard… (still working)",
      ],
    ],
    [
      "done, with a command still running",
      [summary("a", { background: true })],
      [
        "Open",
        "held: Keep (something it started is still running)",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "held: Discard… (something it started is still running)",
      ],
    ],
    [
      "beside a side chat that works",
      [summary("a"), side({ phase: "running" })],
      [
        "Open",
        "held: Keep (a side chat is still working)",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "held: Discard… (a side chat is still working)",
      ],
    ],
    [
      "kept, beside a side chat that works",
      [summary("a", { kept: true }), side({ phase: "running" })],
      ["Open", "Resume", "Pin", "held: Delete… (a side chat is still working)"],
    ],
    [
      "beside a side chat that another window holds",
      [summary("a", CUT), side({ heldElsewhere: true })],
      [
        "Open",
        "held: Keep (a side chat is in use in another window)",
        "Resume",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "held: Discard… (a side chat is in use in another window)",
      ],
    ],
    [
      "without a worktree, beside a side chat that works",
      [
        summary("a", { changes: undefined, workspace: NO_WORKSPACE }),
        side({ phase: "running" }),
      ],
      [
        "Open",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "held: Discard… (a side chat is still working)",
      ],
    ],
    [
      "without changes or a worktree",
      [summary("a", { changes: undefined, workspace: NO_WORKSPACE })],
      [
        "Open",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "Discard…",
      ],
    ],
    [
      "without changes",
      [summary("a", { changes: undefined })],
      [
        "Open",
        "held: Keep (no changes yet)",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "Discard…",
      ],
    ],
    [
      "snoozed",
      [summary("a", { snoozedUntil: NOW + HOUR })],
      ["Open", "Keep", "Pin", "Stop snoozing", "Mark as unread", "Discard…"],
    ],
    [
      "settled",
      [summary("a", { settledAt: NOW })],
      [
        "Open",
        "Keep",
        "Pin",
        "Snooze",
        "Move out of Earlier",
        "Mark as unread",
        "Discard…",
      ],
    ],
    [
      "settled, and in Earlier anyway",
      [
        summary("a", {
          settledAt: NOW,
          changes: undefined,
          last: { outcome: "stopped", endedAt: NOW - HOUR, access: "edit" },
        }),
      ],
      [
        "Open",
        "held: Keep (no changes yet)",
        "Pin",
        "Snooze",
        "Mark as unread",
        "Discard…",
      ],
    ],
    [
      "kept",
      [summary("a", { kept: true })],
      ["Open", "Resume", "Pin", "Delete…"],
    ],
    [
      "kept, in another window",
      [summary("a", { kept: true, heldElsewhere: true })],
      [
        "Open",
        `held: Resume ${ELSEWHERE}`,
        `held: Pin ${ELSEWHERE}`,
        `held: Delete… ${ELSEWHERE}`,
      ],
    ],
    [
      "cut off while it was kept, without changes",
      [summary("a", { ...CUT, changes: undefined })],
      [
        "Open",
        "Keep",
        "Resume",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "Discard…",
      ],
    ],
    [
      "cut off, beside a side chat that works",
      [summary("a", CUT), side({ phase: "running" })],
      [
        "Open",
        "held: Keep (a side chat is still working)",
        "Resume",
        "Pin",
        "Snooze",
        "Move to Earlier",
        "Mark as unread",
        "held: Discard… (a side chat is still working)",
      ],
    ],
    [
      "at work in another window",
      [working("a", { heldElsewhere: true })],
      [
        "Open",
        `held: Stop ${ELSEWHERE}`,
        `held: Keep ${ELSEWHERE}`,
        `held: Pin ${ELSEWHERE}`,
        `held: Snooze ${ELSEWHERE}`,
        `held: Mark as unread ${ELSEWHERE}`,
        `held: Discard… ${ELSEWHERE}`,
      ],
    ],
  ])("%s", async (_, sessions, offered) => {
    await drawList(sessions);
    await openMenu("a");
    expect(items()).toEqual(offered);
  });

  it("holds all of them while the engine is still at it", async () => {
    await drawList([summary("a", { ...CUT, phase: "committing" })]);
    await openMenu("a");
    expect(items()).toEqual(
      expect.arrayContaining([
        "held: Keep (keeping)",
        "held: Resume (keeping)",
        "held: Discard… (keeping)",
      ]),
    );
  });

  it("offers Resume once the folder was found missing", async () => {
    await drawList([summary("a")]);
    act(() => useGoneFolders.setState({ paths: new Set(["C:/worktrees/a"]) }));
    await openMenu("a");
    expect(items().slice(0, 3)).toEqual(["Open", "Keep", "Resume"]);
    act(() => useGoneFolders.setState({ paths: new Set() }));
    await waitFor(() => expect(items()).not.toContain("Resume"));
  });

  it("builds a cut-off session's folder again", async () => {
    const { user } = await drawList([summary("a", CUT)]);
    await openMenu("a");
    await pick(user, "Resume");
    await vi.waitFor(() =>
      expect(callsOf("resumeSession").map(({ args }) => args)).toEqual([["a"]]),
    );
    // It clears what is left first, so nothing "stopped" meanwhile.
    act(() => useAgentStore.setState({ busy: {} }));
  });

  it("holds what a running action holds, by its name", async () => {
    await drawList([summary("a")]);
    act(() => useAgentStore.setState({ busy: { a: "keep" } }));
    await openMenu("a");
    expect(items()).toEqual([
      "Open",
      "held: Keep (keeping)",
      "Pin",
      "Snooze",
      "Move to Earlier",
      "Mark as unread",
      "held: Discard… (keeping)",
    ]);
    act(() => useAgentStore.setState({ busy: {} }));
  });
});

describe("the ways to keep", () => {
  const keeps = () => items().filter((one) => one.includes("Keep"));

  it("are the header's own, for a session that was never opened", async () => {
    git.count.mockResolvedValue(3);
    const arm = { groupId: "g" };
    const { user } = await drawList([summary("a", arm), summary("b", arm)]);
    await openMenu("a");
    await waitFor(() =>
      expect(keeps()).toEqual([
        "Keep as one commit",
        "Keep all 3 commits",
        "Keep and discard 1 other",
      ]),
    );
    expect(git.count).toHaveBeenCalledWith(
      REPO,
      "aaa111",
      "refs/heads/gd/session/a",
    );
    await pick(user, "Keep and discard 1 other");
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Its 3 commits become one. Deletes the worktree",
    );
  });

  it.each([
    ["Keep as one commit", true],
    ["Keep all 3 commits", false],
  ])("%s does what it says", async (name, squash) => {
    git.count.mockResolvedValue(3);
    const { user } = await drawList([summary("a")]);
    await openMenu("a");
    await pick(user, name);
    await waitFor(() =>
      expect(callsOf("keepSession").map(({ args }) => args)).toEqual([
        ["a", squash, { names: [], key: "" }],
      ]),
    );
  });

  it("wait for git's count", async () => {
    let answer: (count: number) => void = () => undefined;
    git.count.mockReturnValue(
      new Promise<number>((resolve) => {
        answer = resolve;
      }),
    );
    await drawList([summary("a")]);
    await openMenu("a");
    expect(keeps()).toEqual(["held: Keep"]);
    await act(async () => answer(2));
    await waitFor(() => expect(keeps()).toHaveLength(2));
  });

  it("are one that keeps all commits where the turns undo each other", async () => {
    git.count.mockResolvedValue(2);
    git.files.mockResolvedValue([]);
    await drawList([summary("a", { changes: undefined })]);
    await openMenu("a");
    await waitFor(() => expect(keeps()).toEqual(["Keep"]));
  });

  it("are none without a commit or a change", async () => {
    await drawList([summary("a", { changes: undefined })]);
    await openMenu("a");
    await waitFor(() =>
      expect(keeps()).toEqual(["held: Keep (no changes yet)"]),
    );
  });
});

describe("the menu from the keyboard", () => {
  it("opens on the focused row, walks, picks and gives focus back", async () => {
    const { user } = await drawList([summary("a"), summary("b")]);
    await openMenu("b", { key: "ContextMenu", shiftKey: false });
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Pin" })).toHaveFocus();
    // The list under it doesn't follow the menu's arrows.
    expect(useAgentStore.getState().activeId).toBeNull();
    await user.keyboard("{Enter}");
    expect(patches()).toEqual([{ pinned: true }]);
    await vi.waitFor(() => expect(focusedRow()).toBe("b"));
    expect(rowIds()).toEqual(["b", "a"]);
  });

  it("closes on Escape without doing anything", async () => {
    const { user } = await drawList([summary("a")]);
    await openMenu("a");
    await user.keyboard("{Escape}");
    await vi.waitFor(() => expect(focusedRow()).toBe("a"));
    expect(fake.calls).toEqual([]);
  });

  it("isn't there for a heading", async () => {
    await drawList([summary("a", { kept: true })]);
    fireEvent.contextMenu(screen.getByRole("heading", { name: /Earlier/ }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("goes away with its session, and focus lands on the next row", async () => {
    await drawList([summary("a"), summary("b")]);
    await openMenu("a");
    await drop("a");
    await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await vi.waitFor(() => expect(focusedRow()).toBe("b"));
    // The session coming back is no reason to open it.
    await upsert(summary("a"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("goes away with its repository", async () => {
    await drawList([summary("a"), summary("x", { repoPath: OTHER_REPO })]);
    await openMenu("a");
    await goTo(OTHER_REPO);
    await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await vi.waitFor(() => expect(focusedRow()).toBe("x"));
  });

  it("keeps the system's own menu away after the Menu key", async () => {
    await drawList([summary("a")]);
    const field = searchField();
    const native = () => {
      const event = createEvent.contextMenu(field);
      fireEvent(field, event);
      return event.defaultPrevented;
    };
    expect(native()).toBe(false);
    focus("a");
    fireEvent.keyDown(row("a"), { key: "ContextMenu" });
    expect(native()).toBe(true);
  });

  it("doesn't press the row with an Enter that is still held", async () => {
    await drawList([summary("a")]);
    focus("a");
    // False = prevented, which cancels the button's click. A fresh one presses it.
    const enter = (repeat: boolean) =>
      fireEvent.keyDown(row("a"), { key: "Enter", repeat });
    expect(enter(true)).toBe(false);
    expect(enter(false)).toBe(true);
  });

  it("opens for the row a finger rests on, and for no heading", async () => {
    await drawList([summary("a"), summary("b", { pinned: true })]);
    await openMenu("b");
    fireEvent.keyDown(menu(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const touch = { touches: [{ clientX: 1, clientY: 1 }] };
    // Longer than Base UI's long press.
    const rest = () =>
      act(() => new Promise<void>((resolve) => setTimeout(resolve, 600)));
    fireEvent.touchStart(screen.getByRole("heading"), touch);
    await rest();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.touchStart(row("a"), touch);
    await rest();
    expect(items()).toContain("Pin");
    expect(items()).not.toContain("Unpin");
  });

  it("follows its session while it is open", async () => {
    await drawList([working("a")]);
    await openMenu("a");
    await upsert(summary("a"));
    expect(items()).toContain("Discard…");
    expect(items()).not.toContain("Stop");
  });
});

describe("a press", () => {
  const press = async (sessions: SessionSummary[], name: string | RegExp) => {
    const { user } = await drawList(sessions);
    await openMenu("a");
    await pick(user, name);
    return user;
  };

  it("does nothing on a held item", async () => {
    await press([working("a")], /^Discard…/);
    expect(fake.calls).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each<[string, SessionSummary, string, string]>([
    ["Stop", working("a"), "Stop", "stopSession"],
    ["Keep", summary("a"), "Keep", "keepSession"],
    ["Resume", summary("a", { kept: true }), "Resume", "resumeSession"],
  ])("runs %s", async (_, session, name, command) => {
    await press([session], name);
    await vi.waitFor(() => expect(callsOf(command)).toHaveLength(1));
  });

  it("asks before Keep deletes what git ignores, with the focus in the prompt", async () => {
    fake.ignored = async () => ({ names: ["draft.local"], more: 0 });
    const user = await press([summary("a")], "Keep");
    const prompt = await screen.findByRole("dialog");
    expect(prompt).toHaveTextContent("Keep “Session a” and delete this file?");
    await vi.waitFor(() =>
      expect(prompt.contains(document.activeElement)).toBe(true),
    );
    await user.click(within(prompt).getByRole("button", { name: "Cancel" }));
    expect(callsOf("keepSession")).toEqual([]);
  });

  it.each<[string, SessionSummary, string, object]>([
    ["Unpin", summary("a", { pinned: true }), "Unpin", { pinned: false }],
    [
      "Stop snoozing",
      summary("a", { snoozedUntil: 0 }),
      "Stop snoozing",
      { snoozedUntil: NOW },
    ],
    ["Move to Earlier", summary("a"), "Move to Earlier", { settledAt: NOW }],
    [
      "Move out of Earlier",
      summary("a", { settledAt: NOW }),
      "Move out of Earlier",
      { settledAt: 0 },
    ],
    ["Mark as unread", summary("a"), "Mark as unread", { seenSeq: 0 }],
    [
      "Mark as read",
      summary("a", { unread: true }),
      "Mark as read",
      { seenSeq: Number.MAX_SAFE_INTEGER },
    ],
  ])("sends %s", async (_, session, name, patch) => {
    await press([session], name);
    expect(patches()).toEqual([patch]);
  });

  // NOW is a Wednesday at 15:00.
  const morning = (days: number) => new Date(2026, 2, 11 + days, 9).getTime();
  it.each([
    ["For 1 hour", NOW + HOUR],
    ["Until tomorrow", morning(1)],
    ["Until Monday", morning(5)],
    ["Until it needs you", 0],
  ])("snoozes: %s", async (name, snoozedUntil) => {
    await press([summary("a")], "Snooze");
    await pickSub(name);
    expect(patches()).toEqual([{ snoozedUntil }]);
  });

  it("offers no Monday on a Sunday, a week's one on a Monday, and no wait for what it asks now", async () => {
    vi.setSystemTime(NOW + 4 * DAY);
    await press([asking("a")], "Snooze");
    await screen.findByRole("menuitem", { name: "Until tomorrow" });
    expect(screen.queryByRole("menuitem", { name: "Until Monday" })).toBeNull();
    await pickSub("Until it needs you (it needs you now)");
    expect(patches()).toEqual([]);
  });

  it("counts an agent it asked, which waits, as a request of its own", async () => {
    const waits = asking("k", {
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "a", byAgent: true }],
    });
    await drawList([summary("a"), waits]);
    await openMenu("a");
    expect(items()).toContain("Snooze");
    expect(items().join()).not.toContain("Move to Earlier");
    await pickSub("Snooze");
    await pickSub("Until it needs you (it needs you now)");
    expect(patches()).toEqual([]);
  });

  it("offers to snooze again one that such an agent woke", async () => {
    const waits = asking("k", {
      workspace: NO_WORKSPACE,
      links: [{ type: "sideOf", sessionId: "a", byAgent: true }],
    });
    await drawList([summary("a", { snoozedUntil: 0 }), waits]);
    await openMenu("a");
    expect(items()).toContain("Snooze");
    expect(items()).not.toContain("Stop snoozing");
  });

  it("asks before Discard once the menu is gone, with focus in the prompt", async () => {
    const user = await press([summary("a"), summary("b")], "Discard…");
    await vi.waitFor(() => expect(callsOf("sessionHasWork")).toHaveLength(1));
    expect(screen.queryByRole("menu")).toBeNull();
    await act(() => callsOf("sessionHasWork")[0].resolve(true));
    const prompt = await screen.findByRole("dialog", {
      name: "Discard “Session a”?",
    });
    await vi.waitFor(() =>
      expect(prompt.contains(document.activeElement)).toBe(true),
    );
    await user.click(within(prompt).getByRole("button", { name: "Discard" }));
    await vi.waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    // The session can go while the prompt still fades out with the focus in it.
    await drop("a");
    await vi.waitFor(() => expect(focusedRow()).toBe("b"));
    expect(useAgentStore.getState().activeId).toBeNull();
  });

  it("lands focus after a prompt that stayed open long after its session went", async () => {
    const user = await press([summary("a"), summary("b")], "Discard…");
    await vi.waitFor(() => expect(callsOf("sessionHasWork")).toHaveLength(1));
    await act(() => callsOf("sessionHasWork")[0].resolve(true));
    const prompt = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(prompt.contains(document.activeElement)).toBe(true),
    );
    await drop("a");
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 700)));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(focusedRow()).toBe("b"));
  });

  it("asks before Delete", async () => {
    await press([summary("a", { kept: true })], "Delete…");
    await screen.findByText(/Its branch stays/);
    expect(callsOf("removeSession")).toEqual([]);
  });
});
