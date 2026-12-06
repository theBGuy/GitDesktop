import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoveRepoDialog } from "@/features/repository/RepoDialogs";
import { deleteRepoFolder } from "@/lib/git/api";
import type { RecentRepo } from "@/lib/settings/api";
import { pty } from "./pty-boundary";
import {
  expectStartsAgain,
  expectStillRunningWithStop,
  liveRun,
  resetReleaseStack,
  startTask,
} from "./real-release-stack";
import { unmockedCommands } from "./setup";

// The registry, task store and agent-shell module are real; the PTY and the
// folder move are the seams.
vi.mock("@/lib/pty", async () => (await import("./pty-boundary")).pty);
vi.mock("@xterm/xterm", async () => ({
  Terminal: (await import("./pty-boundary")).FakeTerminal,
}));
vi.mock("@xterm/addon-fit", async () => ({
  FitAddon: (await import("./pty-boundary")).FakeFit,
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      cmd === "pty_close_all" ? Promise.resolve() : actual.invoke(cmd, args),
    ),
  };
});
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  deleteRepoFolder: vi.fn(),
}));
// The recents write is a settings round-trip this file doesn't exercise.
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useRemoveRecentRepo: () => ({ mutateAsync: async () => undefined }),
}));
vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}));

const ROOT = "C:/repos";
const REPO = "C:/repos/demo";

const recent: RecentRepo = {
  path: REPO,
  name: "demo",
  lastOpenedAt: "2026-12-01T00:00:00Z",
};

/** What the store held for the folder's run when the move to the trash ran. */
let atTrash: string[] = [];

beforeEach(() => {
  unmockedCommands.length = 0;
  atTrash = [];
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(deleteRepoFolder).mockReset();
  vi.mocked(deleteRepoFolder).mockImplementation(async () => {
    const run = liveRun(REPO);
    atTrash.push(run ? run.status : "none");
  });
});

afterEach(async () => {
  cleanup();
  await resetReleaseStack(ROOT);
  expect(unmockedCommands).toEqual([]);
});

async function trashRepo(onClose: () => void) {
  const user = userEvent.setup();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <RemoveRepoDialog repo={recent} onClose={onClose} />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("checkbox"));
  await user.click(screen.getByRole("button", { name: "Remove" }));
}

describe("Remove repository + move to the trash over the real task store", () => {
  it("a stop that fails moves nothing, keeps the run with its Stop, and says why", async () => {
    const run = await startTask("build", REPO);
    pty.closeFails = true;
    const onClose = vi.fn();
    await trashRepo(onClose);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain(
      "Couldn't stop “build”",
    );
    expect(deleteRepoFolder).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await expectStillRunningWithStop(run);
  });

  it("a stop that succeeds trashes, then forgets the run, and lifts the hold", async () => {
    await startTask("build", REPO);
    const onClose = vi.fn();
    await trashRepo(onClose);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(atTrash).toEqual(["exited"]);
    expect(liveRun(REPO)).toBeNull();
    await expectStartsAgain(REPO);
  });
});
