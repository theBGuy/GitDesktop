import { create } from "zustand";
import type { AgentSession } from "@/features/sessions/store";
import { stopTestContainer } from "@/lib/ai/sandbox";
import {
  type ActiveRun,
  forgetTaskRuns,
  forgetTaskRunsUnder,
  releaseTaskRunsUnder,
  type TaskRelease,
  taskPtyId,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { errorMessage } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";
import {
  closeLeftoverTerminals,
  disposeTerminalSession,
  disposeTerminalSessionsUnder,
  holdFolderStarts,
  isPathUnderFolder,
  refuseHeldStart,
  startTerminalSession,
  stopTerminalSession,
  terminalSessionsUnder,
} from "./sessions";

/**
 * Agent session shells, kept outside React for as long as their session lives:
 * the launch, the dock's open flag and the process survive a session switch, a
 * tab hide, a takeover and a repository switch. A shell starts only from the
 * launch, restart and toggle actions below, never from a mount.
 */

type ShellSession = Pick<AgentSession, "id" | "worktreePath" | "isolation">;

/** What the dock renders: container ports and the token in the PTY id. */
export type TerminalLaunch = { ports: string[]; token: number };

export interface SessionShell {
  launch: TerminalLaunch;
  /** The dock's visibility. */
  open: boolean;
  /** The session's worktree when the shell launched: the folder releases match on. */
  cwd: string;
}

/** Keyed by session id. */
export const useSessionShellsStore = create<{
  shells: Record<string, SessionShell>;
}>()(() => ({ shells: {} }));

// Never reset: a relaunch must not reuse a PTY id the registry may still be
// tearing down, and an id the registry remembers is never started again.
let nextToken = 0;

// Sessions whose next commit with the dock open should take focus. Set only by
// a gesture, so a mount, a re-key or an `<Activity>` show finds nothing.
const focusMarks = new Set<string>();

export function shellPtyId(sessionId: string, token: number): string {
  return `${sessionId}:${token}`;
}

function shellOf(sessionId: string): SessionShell | undefined {
  return useSessionShellsStore.getState().shells[sessionId];
}

function putShell(sessionId: string, shell: SessionShell) {
  useSessionShellsStore.setState((s) => ({
    shells: { ...s.shells, [sessionId]: shell },
  }));
}

function dropShells(sessionIds: string[]) {
  for (const id of sessionIds) focusMarks.delete(id);
  useSessionShellsStore.setState((s) => {
    const shells = { ...s.shells };
    for (const id of sessionIds) delete shells[id];
    return { shells };
  });
}

/** What a refusal or a failed stop calls a shell. */
const SHELL_LABEL = "the terminal";

/** Starts a fresh shell for `session` and returns the launch naming it, or
 *  null when the registry refused the start (a held folder). */
function startShell(
  session: ShellSession,
  ports: string[],
): TerminalLaunch | null {
  const token = nextToken++;
  const started = startTerminalSession(shellPtyId(session.id, token), {
    kind: session.isolation === "container" ? "container" : "host",
    cwd: session.worktreePath,
    ports,
  });
  return started ? { ports, token } : null;
}

/** One shell per session: a launch over an existing record only opens its dock. */
export function launchSessionShell(
  session: ShellSession,
  ports: string[],
): void {
  if (shellOf(session.id)) {
    setSessionShellOpen(session.id, true);
    return;
  }
  if (refuseHeldStart(session.worktreePath, SHELL_LABEL, "open")) return;
  // The record lands in the same step as the start, so a second press finds
  // it and only opens the dock.
  const launch = startShell(session, ports);
  if (!launch) return;
  putShell(session.id, { launch, open: true, cwd: session.worktreePath });
  focusMarks.add(session.id);
}

/** The old shell's close is not awaited: the new token names a different PTY,
 *  so the two never share an id. A refused start keeps the old shell. */
export function restartSessionShell(session: ShellSession): void {
  const shell = shellOf(session.id);
  if (!shell || refuseHeldStart(session.worktreePath, SHELL_LABEL, "open"))
    return;
  const launch = startShell(session, shell.launch.ports);
  if (!launch) return;
  void disposeTerminalSession(shellPtyId(session.id, shell.launch.token));
  putShell(session.id, { ...shell, launch, cwd: session.worktreePath });
  focusMarks.add(session.id);
}

/** Container Stop: the container stops whether or not the session has a shell record. */
export function stopSessionShell(session: ShellSession): void {
  stopTestContainer(session.worktreePath).catch(toastError);
  const shell = shellOf(session.id);
  if (!shell) return;
  dropShells([session.id]);
  void disposeTerminalSession(shellPtyId(session.id, shell.launch.token));
}

/** A container session without a record is left alone: its first launch goes
 *  through the port popover (useSessionTerminal), which picks its ports. */
export function toggleSessionShell(session: ShellSession): void {
  const shell = shellOf(session.id);
  if (shell) setSessionShellOpen(session.id, !shell.open);
  else if (session.isolation !== "container") launchSessionShell(session, []);
}

/** Only a closed-to-open change asks for focus, so opening an open dock never
 *  takes focus back. */
export function setSessionShellOpen(sessionId: string, open: boolean): void {
  const shell = shellOf(sessionId);
  if (!shell || shell.open === open) return;
  if (open) focusMarks.add(sessionId);
  else focusMarks.delete(sessionId);
  putShell(sessionId, { ...shell, open });
}

/** One-shot: only the first read after a gesture answers true. */
export function consumeShellFocusRequest(sessionId: string): boolean {
  return focusMarks.delete(sessionId);
}

/** The record goes before the first await, so the dock stops rendering a shell
 *  that is closing; resolves once its process is gone. A failed close gives the
 *  record back (unless a newer shell took its place) and rejects. No folder
 *  write follows it: a Keep or Discard stops the shell through its release. */
export async function endSessionShell(sessionId: string): Promise<void> {
  const shell = shellOf(sessionId);
  if (!shell) return;
  dropShells([sessionId]);
  const id = shellPtyId(sessionId, shell.launch.token);
  const result = await stopTerminalSession(id);
  if (!result.ok) {
    if (!shellOf(sessionId)) putShell(sessionId, shell);
    throw stopFailure([SHELL_LABEL], result.error);
  }
  await disposeTerminalSession(id);
}

/** `Couldn't stop “build”, the terminal: <the first failure's text>`. */
function stopFailure(names: string[], error: unknown): Error {
  const unique = [...new Set(names)];
  return new Error(
    `Couldn't stop ${unique.join(", ")}: ${errorMessage(error)}`,
  );
}

/** Of the running tasks `runs`, those a delete or move of `folder` would stop. */
export function runningTasksUnder(
  runs: ActiveRun[],
  folder: string,
): ActiveRun[] {
  return runs.filter((run) => isPathUnderFolder(run.folder, folder));
}

/** Must match the folder useOpenSubmoduleAsRepo opens a submodule under, since
 *  the submodule's task runs are keyed by that folder. */
export function submoduleFolder(repoPath: string, subPath: string): string {
  return `${repoPath.replace(/[/\\]+$/, "")}/${subPath}`;
}

function shellsUnder(folder: string): [string, SessionShell][] {
  return Object.entries(useSessionShellsStore.getState().shells).filter(
    ([, shell]) => isPathUnderFolder(shell.cwd, folder),
  );
}

function dropShellsUnder(folder: string) {
  const dropped = shellsUnder(folder);
  if (dropped.length > 0) dropShells(dropped.map(([id]) => id));
}

/** A release or hold of one folder, held by the delete or move it precedes:
 *  `const r = certain ? await holdFolder(f) : await releaseFolder(f);
 *  try { <write>; await r.forget(); } finally { r.done(); }`. */
export interface FolderRelease {
  /** Called only after the write succeeded: forgets what was under the folder
   *  (task runs, exited ones included, shell records and every terminal
   *  session); a release's forget skips a run or shell started since. Never
   *  rejects. */
  forget(): Promise<void>;
  /** Lifts the start hold, whatever the write did. Idempotent. */
  done(): void;
}

/** `Couldn't stop terminals left running from before the app reloaded: <error>`. */
function leftoverFailure(error: unknown): Error {
  return new Error(
    `Couldn't stop terminals left running from before the app reloaded: ${errorMessage(error)}`,
  );
}

/** Called before a delete or move of `folder`: once the page-load close has
 *  succeeded, STOPS every process under it, whatever its status (task runs,
 *  agent shells, and any other session the registry remembers there, such as
 *  one a failed dispose left), and resolves once every close succeeded, with
 *  starts there held from the call until the handle's `done`. It never drops a
 *  record or disposes a terminal, so a write that then fails still shows them
 *  stopped. A failed page-load close or any failed close lifts the hold and
 *  rejects, naming what kept running (what did stop stays stopped); the caller
 *  must leave the folder alone. */
export async function releaseFolder(folder: string): Promise<FolderRelease> {
  const lift = holdFolderStarts(folder);
  try {
    const leftovers = await closeLeftoverTerminals();
    if (!leftovers.ok) throw leftoverFailure(leftovers.error);
    const shells = shellsUnder(folder);
    const taskIds = new Set(
      Object.values(useTaskRunStore.getState().runs)
        .filter((run) => isPathUnderFolder(run.folder, folder))
        .map(taskPtyId),
    );
    // Task sessions stop through the task store, which keeps their records'
    // stopping and exited state; every other session is stopped here.
    const ids = [
      ...new Set([
        ...shells.map(([id, shell]) => shellPtyId(id, shell.launch.token)),
        ...terminalSessionsUnder(folder),
      ]),
    ];
    const others = ids.filter((id) => !taskIds.has(id));
    const [tasks, results] = await Promise.all([
      releaseTaskRunsUnder(folder),
      Promise.all(others.map((id) => stopTerminalSession(id))),
    ]);
    const failures = [
      ...tasks.failed.map(({ run, error }) => ({
        name: `“${run.task.name}”`,
        error,
      })),
      ...results.flatMap((result) =>
        result.ok ? [] : [{ name: SHELL_LABEL, error: result.error }],
      ),
    ];
    if (failures.length > 0) {
      throw stopFailure(
        failures.map((f) => f.name),
        failures[0].error,
      );
    }
    return {
      forget: () => forgetReleased(tasks.runs, shells, ids),
      done: lift,
    };
  } catch (error) {
    lift();
    throw error;
  }
}

/** A shell record goes only while it still names the launch the release
 *  stopped, so a shell relaunched since keeps its record and process. */
async function forgetReleased(
  runs: TaskRelease["runs"],
  shells: [string, SessionShell][],
  ids: string[],
): Promise<void> {
  dropShells(
    shells
      .filter(([id, shell]) => shellOf(id)?.launch.token === shell.launch.token)
      .map(([id]) => id),
  );
  await Promise.all([
    forgetTaskRuns(runs),
    ...ids.map((id) => disposeTerminalSession(id)),
  ]).catch(() => undefined);
}

/** Called before a delete of `folder` that git is certain to refuse: holds
 *  starts there, stopping nothing, so what runs inside keeps running through the
 *  refusal. The hold is taken only once the page-load close has succeeded
 *  (synchronously after that await); a failed one rejects with no hold, so no
 *  folder operation runs while leftovers may live. */
export async function holdFolder(folder: string): Promise<FolderRelease> {
  const leftovers = await closeLeftoverTerminals();
  if (!leftovers.ok) throw leftoverFailure(leftovers.error);
  return { forget: () => forgetFolder(folder), done: holdFolderStarts(folder) };
}

/** A hold's forget, after a removal git was expected to refuse went through
 *  anyway: forgets everything under the folder. The shell records go in the
 *  same synchronous step as the terminal sweep picks its sessions, so a shell
 *  launched meanwhile leaves no record over a disposed process. Never rejects. */
async function forgetFolder(folder: string): Promise<void> {
  await forgetTaskRunsUnder(folder).catch(() => undefined);
  dropShellsUnder(folder);
  await disposeTerminalSessionsUnder(folder).catch(() => undefined);
}
