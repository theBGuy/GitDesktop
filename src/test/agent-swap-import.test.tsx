// The list while sessions of older versions come over, and what it says about them after.
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importProblem } from "@/features/agent/list/ImportLine";
import { useAgentStore } from "@/features/agent/store";
import type { ImportState } from "@/features/agent/store/types";
import {
  draw,
  drawList,
  drawn,
  focusedRow,
  resetList,
  row,
  rowIds,
  show,
  upsert,
} from "./fixtures/agent/list-harness";
import { emit, settle } from "./fixtures/agent/store-harness";
import {
  importedPlan,
  NO_WORKSPACE,
  NOW,
  summary,
  working,
} from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => {
  const state = { numbers: { old: 41 }, ensure: () => undefined };
  return {
    useAgentNumbers: Object.assign(
      (select: (s: typeof state) => unknown) => select(state),
      { getState: () => state },
    ),
    useAgentNumber: (id: keyof typeof state.numbers) => state.numbers[id],
  };
});
vi.mock("@/features/terminal/session-shells", () => ({}));
vi.mock("@/lib/pulls/audit", () => ({ usePrAuditByBranch: () => new Map() }));
vi.mock("@/features/pulls/useReconcileLocalPrs", () => ({
  useReconcileLocalPrs: () => undefined,
}));

const ENDED: ImportState = {
  running: false,
  stopped: false,
  failed: 0,
  unreadable: [],
};
const word = (state: Partial<ImportState> = {}) =>
  act(async () => {
    emit({ kind: "import", ...ENDED, ...state });
    await settle();
  });
const RUNNING = "Bringing over older sessions…";

beforeEach(async () => {
  await resetList();
  useAgentStore.setState({ importState: null });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("while older sessions come over", () => {
  it("says so, and never that there are none", async () => {
    draw();
    await show([]);
    await word({ running: true });
    expect(screen.getByText(RUNNING)).toBeInTheDocument();
    expect(screen.queryByText("No sessions yet")).toBeNull();
    expect(screen.getByText("Loading sessions…")).toBeInTheDocument();
    await upsert(summary("first", { imported: true }));
    expect(rowIds()).toEqual(["first"]);
    expect(screen.getByText(RUNNING)).toBeInTheDocument();
    await word();
    expect(screen.queryByText(RUNNING)).toBeNull();
  });

  it("says that there are none once nothing came", async () => {
    draw();
    await show([]);
    await word({ running: true });
    await word();
    expect(screen.getByText("No sessions yet")).toBeInTheDocument();
  });

  /** jsdom lays nothing out: every row is 40 px tall, and so is every heading when
   *  `headings` count, in the order they are drawn. */
  function layOut({ headings = false } = {}) {
    const all = () => (headings ? drawn() : rowIds());
    const top = vi
      .spyOn(HTMLElement.prototype, "offsetTop", "get")
      .mockImplementation(function (this: HTMLElement) {
        const id = this.dataset.row;
        return id === undefined ? 0 : all().indexOf(id) * 40;
      });
    const height = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockReturnValue(40);
    return () => {
      top.mockRestore();
      height.mockRestore();
    };
  }
  const ago = (minutes: number) => ({
    last: {
      outcome: "done" as const,
      access: "edit" as const,
      endedAt: NOW - minutes * 60_000,
    },
  });
  const list = () => screen.getByRole("group", { name: "Sessions" });

  it.each(["the focus", "a scroll"])(
    "leaves the row that has %s where it is",
    async (what) => {
      await drawList([summary("a", ago(1)), summary("b", ago(9))]);
      const undo = layOut();
      await word({ running: true });
      if (what === "the focus") act(() => row("b").focus());
      else list().scrollTop = 45;
      const from = list().scrollTop;
      await upsert(summary("between", ago(5)));
      expect(rowIds()).toEqual(["a", "between", "b"]);
      expect(list().scrollTop).toBe(from + 40);
      if (what === "the focus") expect(focusedRow()).toBe("b");
      // Afterwards the list is the browser's again.
      await word();
      await upsert(summary("later", ago(3)));
      expect(list().scrollTop).toBe(from + 40);
      undo();
    },
  );

  const point = (at: Element, pointerType = "mouse") =>
    fireEvent.pointerOver(at, { pointerType });

  it("leaves the row under the pointer where it is, at the top too", async () => {
    await drawList([summary("a", ago(1)), summary("b", ago(9))]);
    const undo = layOut();
    await word({ running: true });
    point(row("b"));
    await upsert(summary("between", ago(5)));
    expect(list().scrollTop).toBe(40);
    // The one with the focus comes first.
    act(() => row("a").focus());
    await upsert(summary("next", ago(6)));
    expect(rowIds()).toEqual(["a", "between", "next", "b"]);
    expect(list().scrollTop).toBe(40);
    undo();
  });

  it("leaves it there when only a heading above it goes", async () => {
    await drawList([working("a"), summary("b", ago(9))]);
    const undo = layOut({ headings: true });
    await word({ running: true });
    expect(drawn()).toEqual(["Working 1", "a", "Ready for you 1", "b"]);
    point(row("b"));
    list().scrollTop = 60;
    await upsert(summary("a", ago(1)));
    expect(drawn()).toEqual(["Ready for you 2", "a", "b"]);
    expect(list().scrollTop).toBe(20);
    undo();
  });

  it.each(["left the list", "was a finger"])(
    "holds no row for a pointer that %s",
    async (what) => {
      await drawList([summary("a", ago(1)), summary("b", ago(9))]);
      const undo = layOut();
      await word({ running: true });
      point(row("b"), what === "was a finger" ? "touch" : "mouse");
      if (what === "left the list") fireEvent.pointerLeave(list());
      await upsert(summary("between", ago(5)));
      expect(list().scrollTop).toBe(0);
      undo();
    },
  );

  it("lets a list at its top grow", async () => {
    await drawList([summary("b", ago(9))]);
    const undo = layOut();
    await word({ running: true });
    await upsert(summary("a", ago(1)));
    expect(list().scrollTop).toBe(0);
    undo();
  });
});

describe("what didn't come over", () => {
  const AGAIN = "GitDesktop tries again at the next start.";
  it.each<[string | null, Partial<ImportState>]>([
    [null, {}],
    [`1 older session couldn't be brought over. ${AGAIN}`, { failed: 1 }],
    [`7 older sessions couldn't be brought over. ${AGAIN}`, { failed: 7 }],
    [`Older sessions couldn't be brought over. ${AGAIN}`, { stopped: true }],
    [`Older plans couldn't be read. ${AGAIN}`, { unreadable: ["plan"] }],
    [
      `Older agent sessions and research couldn't be read. 2 older sessions couldn't be brought over. ${AGAIN}`,
      { unreadable: ["delegate", "research"], failed: 2 },
    ],
  ])("%s", (words, state) => {
    expect(importProblem({ ...ENDED, ...state })).toBe(words);
  });

  it("stands under the list, also on a page that watched late", async () => {
    draw();
    await show([]);
    await word({ failed: 2 });
    expect(
      screen.getByText(/^2 older sessions couldn't be brought over/),
    ).toBeInTheDocument();
  });
});

describe("the sessions of the three old kinds", () => {
  it("each has a row, a number to find it by, and opens", async () => {
    const { user } = await drawList([]);
    await word({ running: true });
    await upsert(summary("old", { imported: true, title: "Old task" }));
    await upsert(importedPlan("plan", { title: "Old plan" }));
    await upsert(
      importedPlan("report", {
        title: "Old research",
        access: "research",
        workspace: NO_WORKSPACE,
        last: { outcome: "done", access: "research", artifact: "report" },
      }),
    );
    await word();
    expect(rowIds().toSorted()).toEqual(["old", "plan", "report"]);
    await user.click(row("plan"));
    expect(useAgentStore.getState().activeId).toBe("plan");
    await user.type(
      screen.getByRole("textbox", { name: "Search sessions" }),
      "#41",
    );
    expect(rowIds()).toEqual(["old"]);
  });
});
