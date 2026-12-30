import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMoveUserWorktree } from "@/lib/git/queries";
import { moveUserWorktree } from "@/lib/git/worktree";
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
// git move are the seams.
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
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
  moveUserWorktree: vi.fn(),
}));

const ROOT = "C:/repos";
const REPO = "C:/repos/demo";
const FROM = "C:/repos/wt-feat";
const TO = "C:/repos/wt-renamed";

/** What the store held for the worktree's run when git was asked to move it. */
let atMove: string[] = [];

beforeEach(() => {
  unmockedCommands.length = 0;
  atMove = [];
  vi.mocked(moveUserWorktree).mockReset();
  vi.mocked(moveUserWorktree).mockImplementation(async () => {
    const run = liveRun(FROM);
    atMove.push(run ? run.status : "none");
  });
});

afterEach(async () => {
  await resetReleaseStack(ROOT);
  expect(unmockedCommands).toEqual([]);
});

function moveWorktree() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useMoveUserWorktree(REPO), { wrapper });
  return result.current.mutateAsync({ from: FROM, to: TO });
}

describe("the worktree move (rename) over the real task store", () => {
  it("a stop that fails moves nothing, keeps the run with its Stop, and says why", async () => {
    const run = await startTask("build", FROM);
    pty.closeFails = true;
    await expect(moveWorktree()).rejects.toThrow("Couldn't stop “build”");
    expect(moveUserWorktree).not.toHaveBeenCalled();
    await expectStillRunningWithStop(run);
  });

  it("a stop that succeeds moves, then forgets the run, and lifts the hold", async () => {
    await startTask("build", FROM);
    await moveWorktree();
    expect(atMove).toEqual(["exited"]);
    expect(liveRun(FROM)).toBeNull();
    await expectStartsAgain(FROM);
  });
});
