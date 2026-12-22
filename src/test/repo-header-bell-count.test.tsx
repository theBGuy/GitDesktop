import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActivityDock } from "@/features/activity/ActivityDock";
import { emitNotification } from "@/lib/notifications/emit";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { clearAllNotifications } from "@/lib/stores/notifications";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  pathIsDir: vi.fn(async () => false),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: vi.fn(async (path: string) => path),
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => {
  const store = {
    get: async () => undefined,
    set: async () => undefined,
    save: async () => undefined,
  };
  return {
    ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
    memoizedStoreLoader: () => async () => store,
  };
});

const FOLD = "@max-5xl/repo-header:hidden";

/** `count` tasks that finished, each in a folder of its own. */
function seedFinished(count: number) {
  const runs = Array.from(
    { length: count },
    (_, i): ActiveRun => ({
      task: {
        id: `t${i}`,
        name: `build ${i}`,
        description: "",
        interpreter: "bash",
        source: { kind: "inline", body: "echo hi" },
        args: "",
        argDocs: [],
        confirmBeforeRun: false,
        scope: "global",
        runConfirmedIn: [],
      },
      args: "",
      token: i + 1,
      status: "exited",
      code: 0,
      folder: `C:/repos/r${i}`,
      repoName: `r${i}`,
      startedAt: 0,
      seen: false,
    }),
  );
  act(() =>
    useTaskRunStore.setState({
      runs: Object.fromEntries(runs.map((r) => [taskFolderKey(r.folder), r])),
    }),
  );
}

const reset = () =>
  act(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    useTaskRunStore.setState(useTaskRunStore.getInitialState(), true);
    clearAllNotifications();
  });
beforeEach(() => {
  reset();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
});
afterEach(reset);
afterAll(() => expect(unmockedCommands).toEqual([]));

function mountBell() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ActivityDock />
    </QueryClientProvider>,
  );
  return screen.getByRole("button", { name: /^Activity & notifications/ });
}
const chip = () => document.querySelector("[data-finished-chip]");

it.each([
  [1, "1"],
  [120, "99+"],
])(
  "%i finished: the chip folds, the name and hover text keep the count",
  (count, shown) => {
    seedFinished(count);
    const bell = mountBell();
    expect(chip()).toHaveTextContent(shown);
    expect(chip()).toHaveClass(FOLD);
    expect(chip()).toHaveAttribute("aria-hidden", "true");
    expect(bell).toHaveAttribute(
      "title",
      expect.stringContaining(`${count} finished`),
    );
    expect(bell).toHaveAccessibleName(
      expect.stringContaining(`${count} finished`),
    );
  },
);

it("the unread count beside it never folds", async () => {
  await act(async () => {
    emitNotification({
      source: "actionRuns",
      outcome: "success",
      row: {
        kind: "ci-run",
        tone: "success",
        title: "CI passed",
        repoPath: "C:/repos/r0",
        repoName: "r0",
      },
    } as Parameters<typeof emitNotification>[0]);
    // emit delivers after its settings and override reads settle.
    await new Promise((r) => setTimeout(r, 0));
  });
  seedFinished(1);
  const unread = mountBell().querySelector("span.bg-primary");
  expect(unread).toHaveTextContent("1");
  expect(unread).not.toHaveClass(FOLD);
  expect(chip()).toHaveClass(FOLD);
});

it("no finished task: no chip", () => {
  mountBell();
  expect(chip()).toBe(null);
});
