// A row the user picks while another session is still on its way in.
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import {
  type StepScope,
  StepScopeContext,
} from "@/features/agent/conversation/context";
import { ItemRow } from "@/features/agent/conversation/items/ItemRow";
import { useAgentStore } from "@/features/agent/store";
import { openSession } from "@/features/agent/store/entry";
import { useSideChats } from "@/features/agent/store/side";
import {
  drawList,
  resetList,
  row,
  upsert,
} from "./fixtures/agent/list-harness";
import { emit, settle } from "./fixtures/agent/store-harness";
import { summary } from "./fixtures/agent/summaries";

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

const IMPORT = { stopped: false, failed: 0, unreadable: [] };

beforeEach(async () => {
  await resetList();
  emit({ kind: "import", running: true, ...IMPORT });
});

const STEP_SCOPE: StepScope = {
  sessionId: "a",
  folder: "",
  folders: [],
  canStopItem: false,
  rewindHold: null,
  forkHold: null,
  isCommitting: false,
};

/** The step of a conversation in which another agent was asked. */
const drawStep = (sessionId: string) =>
  render(
    <StepScopeContext value={STEP_SCOPE}>
      <ItemRow
        item={{
          type: "subagent",
          id: "s",
          name: "Reviewer",
          status: "running",
          sessionId,
        }}
        turnId="t1"
        access="edit"
        live={false}
        isNewest={false}
        steps={0}
      />
    </StepScopeContext>,
  );

it.each<[string, (user: UserEvent) => Promise<void> | void]>([
  ["a click", (user) => user.click(row("b"))],
  [
    "an arrow",
    async (user) => {
      act(() => row("a").focus());
      await user.keyboard("{ArrowDown}");
    },
  ],
  [
    "its first letters",
    async (user) => {
      act(() => row("a").focus());
      await user.keyboard("b");
    },
  ],
  [
    "Open in its menu",
    async (user) => {
      fireEvent.contextMenu(row("b"));
      await user.click(await screen.findByRole("menuitem", { name: "Open" }));
    },
  ],
])("stays when it was picked by %s", async (_, pick) => {
  const { user } = await drawList([
    summary("a", { title: "Alpha", pinned: true }),
    summary("b", { title: "Beta" }),
  ]);
  const opened = openSession("late");
  await act(settle);
  await pick(user);
  expect(useAgentStore.getState().activeId).toBe("b");
  await upsert(summary("late", { imported: true }));
  expect(await opened).toBe(false);
  expect(useAgentStore.getState().activeId).toBe("b");
});

it("stays when Open in a step brought up what another agent was asked", async () => {
  const { user } = await drawList([summary("a"), summary("b")]);
  act(() => useAgentStore.getState().setActive("a"));
  const opened = openSession("late");
  await act(settle);
  drawStep("b");
  await user.click(screen.getByRole("button", { name: "Open Reviewer" }));
  expect(useSideChats.getState().pickedAsked).toEqual({ a: "b" });
  await upsert(summary("late", { imported: true }));
  expect(await opened).toBe(false);
  expect(useAgentStore.getState().activeId).toBe("a");
});
