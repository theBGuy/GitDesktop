import { expect, vi } from "vitest";
import { disposeTerminalSessionsUnder } from "@/features/terminal/sessions";
import type { TaskDef } from "@/lib/scripts/types";
import {
  type ActiveRun,
  runForFolder,
  taskPtyId,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { pty } from "./pty-boundary";

// Helpers for the folder-release route tests, which run each delete or move
// over the real registry, task store and agent-shell module, with only the
// PTY (`./pty-boundary`) and the git/filesystem calls mocked.

let seq = 0;

function inlineTask(name: string): TaskDef {
  seq++;
  return {
    id: `route${seq}`,
    name,
    description: "",
    interpreter: "bash",
    source: { kind: "inline", body: "echo hi" },
    args: "",
    argDocs: [],
    confirmBeforeRun: false,
    scope: "global",
    runConfirmedIn: [],
  };
}

/** The run the store holds for `folder`, if any. */
export const liveRun = (folder: string) =>
  runForFolder(useTaskRunStore.getState(), folder);

/** How many closes the PTY seam saw for `run`'s session. */
export const closesOf = (run: ActiveRun) =>
  pty.ptyClose.mock.calls.filter(([id]) => id === taskPtyId(run)).length;

/** Starts task `name` in `folder` through the store's confirmed-run path and
 *  waits until its record landed and its open reached the PTY seam. A run still
 *  running there turns the confirm into a re-ask, so the wait fails. */
export async function startTask(
  name: string,
  folder: string,
): Promise<ActiveRun> {
  const task = inlineTask(name);
  useTaskRunStore.setState({
    pending: {
      task,
      reason: "confirm",
      firstRun: false,
      folder,
      repoName: "demo",
    },
  });
  useTaskRunStore.getState().confirmPending("");
  await vi.waitFor(() => expect(liveRun(folder)?.task.id).toBe(task.id));
  const run = liveRun(folder);
  if (run?.task.id !== task.id)
    throw new Error(`“${name}” did not start in ${folder}`);
  await vi.waitFor(() =>
    expect(pty.ptyOpen.mock.calls.some(([id]) => id === taskPtyId(run))).toBe(
      true,
    ),
  );
  return run;
}

/** `run` still runs after a refused delete, with a usable Stop: not stopping,
 *  and a Stop press sends a fresh close for its session. */
export async function expectStillRunningWithStop(run: ActiveRun) {
  const cur = liveRun(run.folder);
  expect(cur?.token).toBe(run.token);
  expect(cur?.status).toBe("running");
  expect(cur?.stopping).toBe(false);
  const before = closesOf(run);
  pty.closeFails = false;
  await useTaskRunStore.getState().stop(run.folder, run.token);
  expect(closesOf(run)).toBe(before + 1);
}

/** A start under `folder` is no longer held: a new task starts there. */
export async function expectStartsAgain(folder: string) {
  const run = await startTask("after", folder);
  expect(liveRun(folder)?.token).toBe(run.token);
}

/** Closes every session left under `root`, empties the task store and clears
 *  the seam's calls, so no test's sessions reach the next one's release. */
export async function resetReleaseStack(root: string) {
  pty.closeFails = false;
  pty.failingCloses.clear();
  await disposeTerminalSessionsUnder(root);
  useTaskRunStore.setState(useTaskRunStore.getInitialState(), true);
  pty.ptyOpen.mockClear();
  pty.ptyClose.mockClear();
}
