import { create } from "zustand";
import type { AgentSession } from "@/features/sessions/store";
import { stopTestContainer } from "@/lib/ai/sandbox";
import {
  type ActiveRun,
  forgetTaskRunsUnder,
  releaseTaskRunsUnder,
} from "@/lib/stores/taskRun";
import { toastError } from "@/lib/toast";
import {
  disposeTerminalSession,
  disposeTerminalSessionsUnder,
  isPathUnderFolder,
  startTerminalSession,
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

/** Starts a fresh shell for `session` and returns the launch naming it. */
function startShell(session: ShellSession, ports: string[]): TerminalLaunch {
  const token = nextToken++;
  startTerminalSession(shellPtyId(session.id, token), {
    kind: session.isolation === "container" ? "container" : "host",
    cwd: session.worktreePath,
    ports,
  });
  return { ports, token };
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
  // The record lands in the same step as the start, so a second press finds
  // it and only opens the dock.
  const launch = startShell(session, ports);
  putShell(session.id, { launch, open: true, cwd: session.worktreePath });
  focusMarks.add(session.id);
}

/** The old shell's close is not awaited: the new token names a different PTY,
 *  so the two never share an id. */
export function restartSessionShell(session: ShellSession): void {
  const shell = shellOf(session.id);
  if (!shell) return;
  void disposeTerminalSession(shellPtyId(session.id, shell.launch.token));
  const launch = startShell(session, shell.launch.ports);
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
 *  that is closing; resolves once its process is gone. */
export function endSessionShell(sessionId: string): Promise<void> {
  const shell = shellOf(sessionId);
  if (!shell) return Promise.resolve();
  dropShells([sessionId]);
  return disposeTerminalSession(shellPtyId(sessionId, shell.launch.token));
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

function dropShellsUnder(folder: string): [string, SessionShell][] {
  const dropped = Object.entries(
    useSessionShellsStore.getState().shells,
  ).filter(([, shell]) => isPathUnderFolder(shell.cwd, folder));
  if (dropped.length > 0) dropShells(dropped.map(([id]) => id));
  return dropped;
}

/** Called before a delete or move of `folder`: resolves once every process under
 *  it is gone and rejects if a stop fails. Task run records stay, so a delete
 *  that then fails still shows its runs stopped. */
export async function releaseFolder(folder: string): Promise<void> {
  const dropped = dropShellsUnder(folder);
  // Shells are disposed by their own ids, never by cwd: a sweep by cwd would
  // also dispose the stopped task terminals a failed delete must leave visible.
  await Promise.all([
    releaseTaskRunsUnder(folder),
    ...dropped.map(([id, shell]) =>
      disposeTerminalSession(shellPtyId(id, shell.launch.token)),
    ),
  ]);
}

/** Called only after a delete or move of `folder` succeeded. The shell records
 *  go in the same synchronous step as the terminal sweep, so a shell launched
 *  while the task runs were forgotten leaves no record over a disposed process. */
export async function forgetFolder(folder: string): Promise<void> {
  await forgetTaskRunsUnder(folder);
  dropShellsUnder(folder);
  await disposeTerminalSessionsUnder(folder);
}
