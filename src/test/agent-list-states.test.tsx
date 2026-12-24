import { act, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { useNeedsYou } from "@/features/agent/list/NeedsYouBadge";
import { useAgentWatch } from "@/features/agent/store/app-watch";
import { hasLiveHandler } from "@/lib/hotkeys/handler-registry";
import { useUiStore } from "@/lib/stores/ui";
import {
  draw,
  rowIds,
  searchField,
  show,
  upsert,
} from "./fixtures/agent/list-harness";
import {
  callsOf,
  emit,
  fake,
  readSettings,
} from "./fixtures/agent/store-harness";
import { asking, OTHER_REPO, REPO, summary } from "./fixtures/agent/summaries";

const { settings } = vi.hoisted(() => ({
  settings: { data: undefined as { hideAi: boolean } | undefined },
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
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSettings: () => settings,
}));

// One page from its first moment on, so the order of these tests is the page's life.

it("starts with the app once the settings show the AI features, and once", () => {
  readSettings({ hideAi: true });
  settings.data = { hideAi: true };
  const { rerender } = renderHook(() => useAgentWatch());
  expect(fake.log).toEqual([]);
  readSettings({ hideAi: false });
  settings.data = { hideAi: false };
  rerender();
  rerender();
  expect(fake.log).toEqual(["watch"]);
  useUiStore.setState({ repoPath: REPO, repoTab: "agent", view: "repo" });
});

it("loads, fails with a reason, and loads again", async () => {
  draw();
  expect(screen.getByText("Loading sessions…")).toBeInTheDocument();
  expect(screen.queryByText("No sessions yet")).toBeNull();
  await act(() => callsOf("watch")[0].reject(new Error("The folder is gone")));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Couldn't load your sessions.The folder is gone",
  );
  expect(screen.queryByText("No sessions yet")).toBeNull();
  await userEvent.click(
    screen.getByRole("button", { name: "Retry loading sessions" }),
  );
  expect(searchField()).toHaveFocus();
  expect(callsOf("watch")).toHaveLength(2);
  // Rows that came before the attempt failed stay, under the failure.
  act(() => emit({ kind: "upserted", summary: summary("early") }));
  await act(() => callsOf("watch")[1].reject());
  expect(rowIds()).toEqual(["early"]);
  expect(screen.getByRole("alert")).toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: "Retry loading sessions" }),
  );
  expect(rowIds()).toEqual(["early"]);
  await act(() => callsOf("watch")[2].resolve());
  await show([summary("elsewhere", { repoPath: OTHER_REPO })]);
  expect(screen.getByText("No sessions yet")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: "New" })).toHaveLength(2);
});

it("takes its hotkeys along when the tab goes, as it does when AI is hidden", () => {
  const { unmount } = draw();
  expect(hasLiveHandler("agent-new-session")).toBe(true);
  unmount();
  expect(hasLiveHandler("agent-new-session")).toBe(false);
});

it("counts how many need the user, and nobody while AI is hidden", async () => {
  const { result, rerender } = renderHook(() => useNeedsYou(REPO));
  expect(result.current).toBe(0);
  await upsert(asking("a"));
  expect(result.current).toBe(1);
  await upsert(asking("b"));
  await upsert(asking("c", { repoPath: OTHER_REPO }));
  await upsert(asking("d", { snoozedUntil: Date.now() + 9_999_999 }));
  expect(result.current).toBe(2);
  settings.data = { hideAi: true };
  rerender();
  expect(result.current).toBe(0);
  settings.data = undefined;
  rerender();
  expect(result.current).toBe(0);
});
