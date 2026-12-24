// When the sessions are watched: the first watch imports and continues older ones.
import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import {
  ensureWatching,
  reopenAgentSessions,
  useAgentStore,
} from "@/features/agent/store";
import { openNewSession } from "@/features/agent/store/entry";
import { queryClient } from "@/lib/query-client";
import { loadSettings } from "@/lib/settings/api";
import { useUiStore } from "@/lib/stores/ui";
import { draw as drawWith, show } from "./fixtures/agent/list-harness";
import {
  callsOf,
  emit,
  fake,
  readSettings,
  settle,
} from "./fixtures/agent/store-harness";
import { REPO, summary } from "./fixtures/agent/summaries";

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
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadSettings: vi.fn(),
}));

/** With the app's own client: the list and the watch share one read of the settings. */
const draw = () => drawWith({ client: queryClient });

/** The next settings read, answered when a test says so. */
function nextRead() {
  let resolve: (settings: never) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<never>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  vi.mocked(loadSettings).mockReturnValueOnce(promise);
  const flush = () =>
    act(async () => {
      await new Promise((done) => setTimeout(done, 0));
    });
  return {
    says: (hideAi: boolean) => (resolve({ hideAi } as never), flush()),
    fails: () => (reject(new Error("401: no such file")), flush()),
  };
}

// One page from its first moment on, so the order of these tests is the page's life.

it("never starts while AI is hidden, whoever asks", async () => {
  useUiStore.setState({ repoPath: REPO, repoTab: "agent", view: "repo" });
  readSettings({ hideAi: true });
  const { unmount } = draw();
  act(() => openNewSession(REPO));
  await act(settle);
  expect(fake.log).toEqual([]);
  unmount();
});

it("waits for the settings, and stays off when they say so", async () => {
  readSettings(null);
  const read = nextRead();
  const { unmount } = draw();
  await act(settle);
  expect(fake.log).toEqual([]);
  await read.says(true);
  expect(fake.log).toEqual([]);
  unmount();
});

it("stays off when they can't be read, says so, and reads them again", async () => {
  readSettings(null);
  const [read, retried] = [nextRead(), nextRead()];
  draw();
  await read.fails();
  // The app's reads are tried twice, and the list adds none of its own.
  await act(() =>
    vi.waitFor(() => expect(loadSettings).toHaveBeenCalledTimes(2), 3000),
  );
  await retried.fails();
  expect(loadSettings).toHaveBeenCalledTimes(2);
  expect(fake.log).toEqual([]);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Couldn't load your sessions.GitDesktop's settings couldn't be read.",
  );
  const again = nextRead();
  await userEvent.click(
    screen.getByRole("button", { name: "Retry loading sessions" }),
  );
  expect(fake.log).toEqual([]);
  await again.says(false);
  expect(fake.log).toEqual(["watch"]);
  await show([summary("a")]);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(useAgentStore.getState().listState).toBe("ready");
});

it("doesn't start again after an update when AI was hidden since", async () => {
  fake.log = [];
  fake.answers.reopenSessions = undefined;
  readSettings({ hideAi: true });
  await act(() => reopenAgentSessions());
  expect(fake.log).toEqual(["reopenSessions"]);
});

it("starts one watch when it began anew while the settings were read", async () => {
  fake.log = [];
  readSettings(null);
  const read = nextRead();
  void ensureWatching();
  await act(settle);
  void reopenAgentSessions();
  await act(settle);
  await read.says(false);
  expect(fake.log).toEqual(["reopenSessions", "watch"]);
  await show([]);
  await act(() => callsOf("watch").at(-1)?.resolve() ?? Promise.resolve());
});

/** The engine reads the settings itself, and refuses with its own words. */
const REFUSAL = {
  kind: "command",
  message: "GitDesktop's settings file can't be read.",
};

/** Starts anew, up to the engine's answer to the watch. */
async function startAnew() {
  void reopenAgentSessions();
  await act(settle);
  const watch = callsOf("watch").at(-1);
  if (!watch) throw new Error("nothing asked for a watch");
  return watch;
}

it.each([
  ["with sessions", [summary("a")], "Session a"],
  ["with none", [], "No sessions yet"],
])("shows the engine's refusal in the list, %s", async (_, list, sign) => {
  await act(async () => emit({ kind: "all", summaries: list }));
  const { unmount } = draw();
  expect(screen.getByText(sign)).toBeInTheDocument();
  const watch = await startAnew();
  await act(() => watch.reject(REFUSAL));
  expect(screen.getByRole("alert")).toHaveTextContent(
    `Couldn't load your sessions.${REFUSAL.message}`,
  );
  expect(screen.queryByText("No sessions yet")).toBeNull();
  const asked = callsOf("watch").length;
  await userEvent.click(
    screen.getByRole("button", { name: "Retry loading sessions" }),
  );
  expect(callsOf("watch")).toHaveLength(asked + 1);
  await act(async () => {
    emit({ kind: "all", summaries: list });
    await callsOf("watch").at(-1)?.resolve();
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(sign)).toBeInTheDocument();
  unmount();
});

it("keeps the list of a newer watch when an older one is refused", async () => {
  const older = await startAnew();
  const newer = await startAnew();
  await act(async () => {
    emit({ kind: "all", summaries: [summary("a")] });
    await newer.resolve();
    await older.reject(REFUSAL);
  });
  expect(useAgentStore.getState().listState).toBe("ready");
  await act(async () => emit({ kind: "removed", id: "a" }));
  expect(useAgentStore.getState().summaries).toEqual({});
});
