import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LastTurn, SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import {
  type GroupKey,
  groupOf,
  groupsFor,
} from "@/features/agent/store/groups";
import { isSideChat } from "@/features/agent/store/side";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import {
  drawList,
  drawn,
  focusedRow,
  heading,
  resetList,
  row,
  searchField,
  upsert,
} from "./fixtures/agent/list-harness";
import { callsOf } from "./fixtures/agent/store-harness";
import {
  asking,
  DAY,
  HOUR,
  MINUTE,
  NO_WORKSPACE,
  NOW,
  REPO,
  summary,
  working,
  worktree,
} from "./fixtures/agent/summaries";

const settings = vi.hoisted(() => ({
  setDays: (_: number | undefined): void => undefined,
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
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
vi.mock("@/features/terminal/session-shells", () => ({}));
vi.mock("@/lib/pulls/audit", () => ({ usePrAuditByBranch: () => new Map() }));
vi.mock("@/features/pulls/useReconcileLocalPrs", () => ({
  useReconcileLocalPrs: () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => {
  const { create } = await import("zustand");
  const useSettings = create<{ data: object | undefined }>(() => ({
    data: undefined,
  }));
  settings.setDays = (agentTidyAfterDays) =>
    useSettings.setState({
      data:
        agentTidyAfterDays === undefined
          ? undefined
          : { hotkeys: {}, agentTidyAfterDays },
    });
  return {
    ...(await importOriginal<object>()),
    useSettings: () => useSettings(),
  };
});

const LIMIT = 7;
const last = (
  age: number,
  change: Partial<LastTurn> = {},
): { last: LastTurn } => ({
  last: { outcome: "done", endedAt: NOW - age, access: "edit", ...change },
});
const OLD = last(LIMIT * DAY + 1);
const old = (id: string, change: Partial<SessionSummary> = {}) =>
  summary(id, { ...OLD, ...change });
const SIDE = {
  workspace: NO_WORKSPACE,
  links: [{ type: "sideOf", sessionId: "gone" }],
} satisfies Partial<SessionSummary>;

describe("which session moves", () => {
  it.each<[string, SessionSummary, GroupKey]>([
    ["done, over the limit", old("s"), "earlier"],
    ["exactly at the limit", summary("s", last(LIMIT * DAY)), "ready"],
    ["under the limit", summary("s", last(LIMIT * DAY - 1)), "ready"],
    ["failed", summary("s", last(8 * DAY, { outcome: "failed" })), "earlier"],
    [
      "declined",
      summary("s", last(8 * DAY, { outcome: "declined" })),
      "earlier",
    ],
    ["without a worktree", old("s", { workspace: NO_WORKSPACE }), "earlier"],
    ["unread", old("s", { unread: true }), "ready"],
    ["pinned", old("s", { pinned: true }), "ready"],
    ["a paused queue", old("s", { queued: 1, paused: "failed" }), "ready"],
    [
      "interrupted, no end time",
      summary("s", { last: { outcome: "interrupted", access: "edit" } }),
      "ready",
    ],
    [
      "interrupted, with an end time",
      summary("s", last(8 * DAY, { outcome: "interrupted" })),
      "ready",
    ],
    ["work of an older version", old("s", { imported: true }), "ready"],
    ["a side chat of a session that is gone", old("s", SIDE), "ready"],
    [
      "a side chat with a worktree of its own",
      old("s", { ...SIDE, workspace: worktree("s") }),
      "earlier",
    ],
    [
      "a fork without a folder",
      old("s", {
        workspace: NO_WORKSPACE,
        links: [{ type: "forkOf", sessionId: "gone" }],
      }),
      "earlier",
    ],
    ["taken out of Earlier", old("s", { settledAt: 0 }), "ready"],
    [
      "taken out, no end time",
      summary("s", { settledAt: 0, last: { outcome: "done", access: "edit" } }),
      "ready",
    ],
    [
      "a turn since it was put away",
      old("s", { settledAt: NOW - 30 * DAY }),
      "earlier",
    ],
    [
      "a snooze that is over since a day",
      old("s", { snoozedUntil: NOW - DAY }),
      "ready",
    ],
    [
      "a snooze that is over for longer than the limit",
      old("s", { snoozedUntil: NOW - LIMIT * DAY - 1 }),
      "earlier",
    ],
    [
      "a snooze that was over before the turn ended",
      old("s", { snoozedUntil: NOW - 99 * DAY }),
      "earlier",
    ],
    [
      "a removal that stopped half way",
      old("s", { removingSince: NOW - 8 * DAY, removingBy: "keep" }),
      "ready",
    ],
    ["work in the background", old("s", { background: true }), "ready"],
    ["at work", old("s", { phase: "running" }), "working"],
    ["asking", old("s", { questions: 1 }), "needsYou"],
    ["snoozed", old("s", { snoozedUntil: NOW + HOUR }), "snoozed"],
  ])("%s", (_, session, group) => {
    expect(groupOf(session, NOW, LIMIT)).toBe(group);
  });

  it("moves none with Never, or for a caller that has no setting", () => {
    const ancient = summary("s", last(4000 * DAY));
    expect(groupOf(ancient, NOW, 0)).toBe("ready");
    expect(groupOf(ancient, NOW)).toBe("ready");
  });

  it("goes by the days that are set", () => {
    const session = summary("s", last(2 * DAY));
    expect(groupOf(session, NOW, 1)).toBe("earlier");
    expect(groupOf(session, NOW, 3)).toBe("ready");
  });

  it("changes nothing in the session", () => {
    const session = Object.freeze(old("s"));
    const [group] = groupsFor({ s: session }, REPO, NOW, () => LIMIT);
    expect(group).toMatchObject({ key: "earlier" });
    expect(group.rows[0]).toBe(session);
  });

  it("tells a side chat by its link and its missing folder", () => {
    expect(isSideChat(summary("s", SIDE))).toBe(true);
    expect(isSideChat(summary("s", { workspace: NO_WORKSPACE }))).toBe(false);
    expect(isSideChat(summary("s", { links: SIDE.links }))).toBe(false);
  });
});

describe("the list", () => {
  /** The list's clock, held still: jsdom's animation frames need the other intervals. */
  let onTick: (() => void)[] = [];
  beforeEach(async () => {
    await resetList();
    onTick = [];
    const real = globalThis.setInterval;
    const spy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation((run: () => void, ms?: number) => {
        if (ms !== 30_000) return real(run, ms);
        onTick.push(run);
        return real(() => undefined, HOUR);
      });
    settings.setDays(LIMIT);
    return () => {
      spy.mockRestore();
      vi.useRealTimers();
    };
  });
  const tick = (ms: number) =>
    act(async () => {
      vi.setSystemTime(Date.now() + ms);
      for (const run of onTick) run();
    });
  const setDays = (days: number | undefined) =>
    act(async () => settings.setDays(days));
  const select = (id: string) =>
    act(async () => useAgentStore.getState().setActive(id));
  const focus = (id: string) => act(async () => row(id).focus());
  const due = (id: string, change: Partial<SessionSummary> = {}) =>
    summary(id, { ...last(LIMIT * DAY - MINUTE), ...change });
  const patches = () => callsOf("configureSession").map(({ args }) => args[1]);
  async function openMenu(id: string) {
    await focus(id);
    fireEvent.keyDown(row(id), { key: "F10", shiftKey: true });
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(menu.contains(document.activeElement)).toBe(true),
    );
  }
  const offers = (name: string) =>
    screen.queryByRole("menuitem", { name }) !== null;
  const KEPT = summary("kept", { kept: true, ...last(9 * DAY) });
  const NEW = summary("new");
  const BEFORE = ["Ready for you 2", "new", "a", "Earlier 1", "kept"];
  const AFTER = ["Ready for you 1", "new", "Earlier 2", "a", "kept"];

  it("lets the open session be until another one is selected", async () => {
    const { user } = await drawList([due("a"), KEPT, NEW]);
    await select("a");
    await focus("a");
    await tick(2 * MINUTE);
    expect(drawn()).toEqual(BEFORE);
    await openMenu("a");
    expect(offers("Move to Earlier")).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(focusedRow()).toBe("a"));
    await tick(DAY);
    await select("a");
    expect(drawn()).toEqual(BEFORE);
    await select("new");
    expect(drawn()).toEqual(AFTER);
  });

  it("offers the palette's move for the open session past its limit", async () => {
    await drawList([due("a")]);
    await select("a");
    await tick(2 * MINUTE);
    await act(async () => void dispatchAction("agent-settle-session"));
    expect(patches()).toEqual([{ settledAt: Date.now() }]);
    expect(drawn()).toEqual(["Earlier 1", "a"]);
  });

  it("leaves one that had moved where it is when it is opened, until it runs again", async () => {
    await drawList([old("a"), KEPT, NEW]);
    expect(drawn()).toEqual(AFTER);
    await select("a");
    await tick(MINUTE);
    expect(drawn()).toEqual(AFTER);
    const again = summary("a", { last: { ...OLD.last, endedAt: Date.now() } });
    await upsert(again);
    expect(drawn()).toContain("Ready for you 2");
    await tick(LIMIT * DAY + 1);
    expect(drawn()).toEqual([
      "Ready for you 1",
      "a",
      "Earlier 2",
      "new",
      "kept",
    ]);
  });

  it("keeps old unread sessions in place as they are read one by one", async () => {
    const unread = (id: string) => old(id, { unread: true });
    const { user } = await drawList(["a", "b", "c"].map(unread));
    await focus("a");
    await select("a");
    await upsert(old("a"));
    expect(drawn()).toEqual(["Ready for you 3", "a", "b", "c"]);
    await user.keyboard("{ArrowDown}");
    expect(focusedRow()).toBe("b");
    await upsert(old("b"));
    expect(drawn()).toEqual(["Ready for you 2", "b", "c", "Earlier 1", "a"]);
    await user.keyboard("{ArrowDown}");
    expect(focusedRow()).toBe("c");
  });

  it("moves an old session that its menu marks as read, unless it is open", async () => {
    const { user } = await drawList([old("a", { unread: true }), NEW]);
    await openMenu("a");
    await user.click(screen.getByRole("menuitem", { name: "Mark as read" }));
    expect(drawn()).toEqual(["Ready for you 1", "new", "Earlier 1", "a"]);
    await waitFor(() => expect(focusedRow()).toBe("a"));
  });

  it("counts the age from the end of a snooze that the user stops", async () => {
    const snoozed = old("a", { snoozedUntil: NOW + HOUR });
    const { user } = await drawList([snoozed, NEW]);
    expect(drawn()).toEqual(["Ready for you 1", "new", "Snoozed 1", "a"]);
    // Between two ticks, so the list's time is behind.
    vi.setSystemTime(NOW + 20_000);
    await openMenu("a");
    await user.click(screen.getByRole("menuitem", { name: "Stop snoozing" }));
    expect(patches()).toEqual([{ snoozedUntil: NOW }]);
    expect(drawn()).toEqual(["Ready for you 2", "new", "a"]);
  });

  it("moves the focused session when its limit passes, and the focus stays on it", async () => {
    const { user } = await drawList([due("a"), KEPT, NEW]);
    await select("new");
    await focus("a");
    const [element, { activeId, open, openErrors }] = [
      row("a"),
      useAgentStore.getState(),
    ];
    await tick(MINUTE);
    expect(drawn()).toEqual(BEFORE);
    await tick(MINUTE);
    expect(drawn()).toEqual(AFTER);
    expect(row("a")).toBe(element);
    expect(element).toHaveFocus();
    expect(useAgentStore.getState().activeId).toBe(activeId);
    expect(useAgentStore.getState().open).toBe(open);
    expect(useAgentStore.getState().openErrors).toBe(openErrors);
    expect(patches()).toEqual([]);

    await user.keyboard("{ArrowUp}");
    expect(focusedRow()).toBe("new");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(focusedRow()).toBe("kept");
  });

  it("waits with the fold until the focus leaves the row", async () => {
    const { user } = await drawList([due("a"), KEPT, NEW]);
    await user.click(heading(/Earlier/));
    await focus("a");
    await tick(2 * MINUTE);
    expect(drawn()).toEqual(["Ready for you 1", "new", "Earlier 2", "a"]);
    expect(focusedRow()).toBe("a");
    await user.click(searchField());
    expect(drawn()).toEqual(["Ready for you 1", "new", "Earlier 2"]);
    expect(searchField()).toHaveFocus();
  });

  it("folds the row when the focus goes nowhere", async () => {
    const { user } = await drawList([due("a"), KEPT, NEW]);
    await user.click(heading(/Earlier/));
    await focus("a");
    await tick(2 * MINUTE);
    expect(row("a")).toHaveFocus();
    await act(async () => row("a").blur());
    expect(drawn()).toEqual(["Ready for you 1", "new", "Earlier 2"]);
  });

  it("keeps the row and every item while its menu is open, and gives the focus back", async () => {
    const { user } = await drawList([due("a"), NEW, KEPT]);
    await user.click(heading(/Earlier/));
    await openMenu("a");
    const item = screen.getByRole("menuitem", { name: "Move to Earlier" });
    await user.hover(item);
    await waitFor(() => expect(item).toHaveFocus());
    await tick(2 * MINUTE);
    expect(item).toHaveFocus();
    expect(item).toHaveTextContent("Move to Earlier");
    expect(offers("Move out of Earlier")).toBe(false);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(focusedRow()).toBe("a"));
    expect(drawn()).toEqual(["Ready for you 1", "new", "Earlier 2", "a"]);
  });

  it("folds a row the user put away, though it had the focus", async () => {
    const { user } = await drawList([summary("a"), NEW, KEPT]);
    await user.click(heading(/Earlier/));
    await focus("a");
    await upsert(summary("a", { settledAt: NOW }));
    expect(drawn()).toEqual(["Ready for you 1", "new", "Earlier 2"]);
    expect(focusedRow()).toBe("new");
  });

  it("offers the way out, which brings it back for good", async () => {
    const { user } = await drawList([old("a"), NEW]);
    expect(drawn()).toEqual(["Ready for you 1", "new", "Earlier 1", "a"]);
    await select("a");
    act(() => void dispatchAction("agent-settle-session"));
    expect(patches()).toEqual([]);
    await openMenu("a");
    expect(offers("Move to Earlier")).toBe(false);
    await user.click(
      screen.getByRole("menuitem", { name: "Move out of Earlier" }),
    );
    expect(patches()).toEqual([{ settledAt: 0 }]);
    expect(drawn()).toEqual(["Ready for you 2", "new", "a"]);
    await tick(DAY);
    expect(drawn()).toEqual(["Ready for you 2", "new", "a"]);
    await act(async () => void dispatchAction("agent-settle-session"));
    expect(patches()).toHaveLength(2);
    expect(drawn()).toEqual(["Ready for you 1", "new", "Earlier 1", "a"]);
  });

  it("comes back with a request, the next turn and unread news", async () => {
    await drawList([old("a")]);
    expect(drawn()).toEqual(["Earlier 1", "a"]);
    await upsert(asking("a", OLD));
    expect(drawn()).toEqual(["Needs you 1", "a"]);
    await upsert(working("a", OLD));
    expect(drawn()).toEqual(["Working 1", "a"]);
    await upsert(summary("a"));
    expect(drawn()).toEqual(["Ready for you 1", "a"]);
    await upsert(old("a", { unread: true }));
    expect(drawn()).toEqual(["Ready for you 1", "a"]);
  });

  it("follows the setting, back to Never too, and waits until it is read", async () => {
    settings.setDays(undefined);
    await drawList([old("a")]);
    const ready = ["Ready for you 1", "a"];
    expect(drawn()).toEqual(ready);
    await setDays(7);
    expect(drawn()).toEqual(["Earlier 1", "a"]);
    await setDays(14);
    expect(drawn()).toEqual(ready);
    await setDays(1);
    expect(drawn()).toEqual(["Earlier 1", "a"]);
    await setDays(0);
    expect(drawn()).toEqual(ready);
    expect(patches()).toEqual([]);
  });
});
