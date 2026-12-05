import { toast } from "sonner";
import { create } from "zustand";
import {
  disposeTerminalSession,
  folderKey,
  isPathUnderFolder,
  requestTerminalFocus,
  startTerminalSession,
  stopTerminalSession,
} from "@/features/terminal/sessions";
import { repoIdentity } from "@/lib/git/repo-identity";
import { splitPath } from "@/lib/git/worktree-default-path";
import {
  openTaskInTerminal,
  TASKS_USE_EXTERNAL_TERMINAL,
} from "@/lib/scripts/launch";
import { isRunConfirmedIn } from "@/lib/scripts/scope";
import {
  parseArgs,
  type ResolvedTaskScript,
  type TaskDef,
} from "@/lib/scripts/types";
import { type UiState, useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";
import { toastComposedError, toastError } from "@/lib/toast";

export type RunStatus = "running" | "exited";

/** A task run in one checkout folder. Its process lives in the terminal session
 *  registry, so the run outlives switching away from or closing its folder; it
 *  opens and closes only through the actions below. */
export interface ActiveRun {
  task: TaskDef;
  /** The arguments THIS run was started with — the task's saved string, or the
   *  per-run adjustment made in the run dialog. Rerun reuses these. */
  args: string;
  /** App-wide unique per (re)run (module counter, never reset); part of the PTY id. */
  token: number;
  status: RunStatus;
  /** Exit code once exited (null = stopped / killed / spawn error). */
  code: number | null;
  /** The checkout folder the run executes in: the open repoPath when it started. */
  folder: string;
  /** That repository's display name when it started (ui store repoName). */
  repoName: string;
  /** Epoch ms when the run started. */
  startedAt: number;
  /** False only while a run that exited with its folder's Tasks tab NOT showing has not
   *  been seen (that folder's Tasks tab shown) or dismissed since. */
  seen: boolean;
  /** True from a Stop press (or a folder release) until the run exits or its close
   *  fails; the process still runs meanwhile. Absent reads as false. */
  stopping?: boolean;
}

/** A run awaiting the user's confirmation. `confirm` = the task's own
 *  confirm-before-run; `replace` = a task is already running in this folder. */
export interface PendingRun {
  task: TaskDef;
  reason: "confirm" | "replace";
  /** The dialog is open ONLY because this is the task's first run in this
   *  repository (its own confirm-before-run is off), which the copy explains. */
  firstRun: boolean;
  /** The folder + name the request was made from. */
  folder: string;
  repoName: string;
}

export interface TaskRunState {
  /** Keyed by `taskFolderKey(run.folder)`: one slot per checkout folder. */
  runs: Record<string, ActiveRun>;
  pending: PendingRun | null;
  /** Ask to run `task` in the open folder: runs immediately, or opens the run
   *  dialog (its own confirm-before-run, replacing a task still running in this
   *  folder, or a file task's first run in this repository). Always the entry
   *  point — panel Run, Enter, and the palette picker all funnel through here.
   *  Async only for the first-run gate's identity lookup; the immediate cases
   *  settle before it awaits anything. */
  request: (task: TaskDef) => Promise<void>;
  /** The user confirmed the pending run → start it with `args` (the dialog's
   *  possibly-adjusted argument string; the saved task is untouched) in the
   *  folder it was requested from. */
  confirmPending: (args: string) => void;
  cancelPending: () => void;
  /** Re-run `folder`'s task with the same args (no confirm — explicit, same
   *  task, same arguments), replacing its run. */
  rerun: (folder: string) => void;
  /** Stops `folder`'s running task, marking it stopping before the close is
   *  awaited; a press while stopping does nothing. The exit event marks it
   *  exited, and seen: a Stop the user pressed never leaves a dock row behind. A
   *  failed close clears stopping and toasts; it still resolves. */
  stop: (folder: string) => Promise<void>;
  /** Disposes `folder`'s run session and removes the run. */
  clear: (folder: string) => void;
  /** Marks `folder`'s run seen. */
  dismiss: (folder: string) => void;
  /** Mark `folder`'s run for `token` exited. Guards on the token so a replaced
   *  run's late exit can't clobber a newer run. */
  markExited: (folder: string, token: number, code: number | null) => void;
}

type SetRuns = (fn: (s: TaskRunState) => Partial<TaskRunState>) => void;

/** Start order across every folder; never reset, so a PTY id is never reused. */
let lastToken = 0;
/** Tokens of runs whose Stop the user pressed: their exit reads seen. Written
 *  before the close is awaited, since the exit event can land during it. */
const stopPressed = new Set<number>();

/** The key of the folder whose Tasks tab is on screen, else null. Settings over
 *  a repository is another view, so it counts as not showing. */
function showingKey(ui: UiState): string | null {
  return ui.view === "repo" && ui.repoTab === "tasks" && ui.repoPath !== null
    ? taskFolderKey(ui.repoPath)
    : null;
}

function withoutKeys(
  runs: Record<string, ActiveRun>,
  keys: string[],
): Record<string, ActiveRun> {
  return Object.fromEntries(
    Object.entries(runs).filter(([key]) => !keys.includes(key)),
  );
}

/** Start (or restart) a run in `folder`, never the ambient repoPath; when that
 *  folder is the open one, also switch to its Tasks tab and ask for the new
 *  terminal's focus. Kept internal so every caller goes through `request`,
 *  `confirmPending` or `rerun`.
 *
 *  On Windows under `pnpm tauri dev` the in-app PTY can't spawn, so the run is
 *  handed to an external terminal instead (see {@link TASKS_USE_EXTERNAL_TERMINAL})
 *  — no in-app run row is created there. */
function begin(
  set: SetRuns,
  get: () => TaskRunState,
  task: TaskDef,
  args: string,
  folder: string,
  repoName: string,
) {
  set(() => ({ pending: null }));
  // The literal `import.meta.env.DEV` guard (not just the imported flag) is what
  // lets a production build statically drop this whole branch — and with it every
  // reference to the dev-only external-terminal fallback (verified by grepping
  // the built chunks; the imported const alone doesn't fold reliably).
  if (import.meta.env.DEV && TASKS_USE_EXTERNAL_TERMINAL) {
    // Silent hand-off: the terminal window opening IS the feedback. Only a
    // failed spawn surfaces.
    const cwd = useUiStore.getState().repoPath;
    if (cwd) {
      openTaskInTerminal(task, cwd, args)
        .then(() => {
          // The external terminal creates no in-app run row, so this toast is the
          // only place this path names the file that actually executes — the same
          // thing the in-app run header shows. Best-effort: the hand-off already
          // succeeded, so a failed resolve is not worth an error.
          if (task.source.kind !== "file") return;
          invoke<ResolvedTaskScript>("resolve_task_script", {
            cwd,
            path: task.source.path,
          })
            .then((r) => toast.info(`Running ${r.path}`))
            .catch(() => undefined);
        })
        .catch(toastError);
    }
    return;
  }
  const key = taskFolderKey(folder);
  const prev = get().runs[key];
  if (prev) {
    stopPressed.delete(prev.token);
    disposeTerminalSession(taskPtyId(prev));
  }
  lastToken += 1;
  const run: ActiveRun = {
    task,
    args,
    token: lastToken,
    status: "running",
    code: null,
    folder,
    repoName,
    startedAt: Date.now(),
    seen: true,
    stopping: false,
  };
  const id = taskPtyId(run);
  startTerminalSession(
    id,
    {
      kind: "task",
      cwd: folder,
      ports: [],
      interpreter: task.interpreter,
      body: task.source.kind === "inline" ? task.source.body : undefined,
      path: task.source.kind === "file" ? task.source.path : undefined,
      args: parseArgs(args),
    },
    (code) => get().markExited(folder, run.token, code),
  );
  set((s) => ({ runs: { ...s.runs, [key]: run } }));
  const ui = useUiStore.getState();
  if (ui.repoPath !== null && taskFolderKey(ui.repoPath) === key) {
    requestTerminalFocus(id);
    ui.setRepoTab("tasks");
  }
}

export const useTaskRunStore = create<TaskRunState>((set, get) => ({
  runs: {},
  pending: null,
  request: async (task) => {
    // Snapshot the repo before the gate's await: everything below decides for the
    // folder the user asked from, and the post-await checks compare against it.
    const { repoPath, repoName } = useUiStore.getState();
    if (!repoPath) return;
    const name = repoName ?? splitPath(repoPath).name;
    const ask = (reason: PendingRun["reason"], firstRun: boolean) =>
      set(() => ({
        pending: { task, reason, firstRun, folder: repoPath, repoName: name },
      }));
    // Only this folder's run is replaced; a run in another folder keeps going.
    if (runForFolder(get(), repoPath)?.status === "running") {
      ask("replace", false);
      return;
    }
    if (task.confirmBeforeRun) {
      ask("confirm", false);
      return;
    }
    if (task.source.kind === "file") {
      // A repo-relative script path names a different file in every repository,
      // so even a confirm-off file task confirms once per repo. Inline bodies are
      // the same text everywhere and stay un-gated.
      const identity = await repoIdentity(repoPath);
      // The repo may have switched while the identity resolved. The repo-switch
      // subscription below already cleared `pending`, so setting a stale one here
      // would strand a dialog naming the previous repo's run.
      if (useUiStore.getState().repoPath !== repoPath) return;
      // A run may have started here during the lookup; starting over it without
      // asking would kill a live process.
      if (runForFolder(get(), repoPath)?.status === "running") {
        ask("replace", false);
        return;
      }
      if (!isRunConfirmedIn(task, [repoPath, identity])) {
        ask("confirm", true);
        return;
      }
    }
    // No dialog → the saved arguments run as-is.
    begin(set, get, task, task.args, repoPath, name);
  },
  confirmPending: (args) => {
    const p = get().pending;
    if (p) begin(set, get, p.task, args, p.folder, p.repoName);
  },
  cancelPending: () => set(() => ({ pending: null })),
  rerun: (folder) => {
    const cur = runForFolder(get(), folder);
    if (cur) begin(set, get, cur.task, cur.args, cur.folder, cur.repoName);
  },
  stop: async (folder) => {
    const run = runForFolder(get(), folder);
    if (run?.status !== "running" || run.stopping) return;
    stopPressed.add(run.token);
    setStopping(run, true);
    const result = await stopTerminalSession(taskPtyId(run));
    if (result.ok) return;
    // A failed close gives the Stop back, unless the run already exited or was
    // replaced meanwhile; a later Stop then issues a fresh close.
    const cur = get().runs[taskFolderKey(run.folder)];
    if (cur?.token !== run.token || cur.status !== "running" || !cur.stopping)
      return;
    stopPressed.delete(run.token);
    setStopping(run, false);
    toastComposedError({
      title: `Couldn't stop “${run.task.name}”`,
      errors: [result.error],
    });
  },
  clear: (folder) => {
    const key = taskFolderKey(folder);
    const run = get().runs[key];
    if (!run) return;
    stopPressed.delete(run.token);
    disposeTerminalSession(taskPtyId(run));
    set((s) => ({ runs: withoutKeys(s.runs, [key]) }));
  },
  dismiss: (folder) => markSeen(taskFolderKey(folder)),
  markExited: (folder, token, code) => {
    const key = taskFolderKey(folder);
    set((s) => {
      const run = s.runs[key];
      if (!run || run.token !== token || run.status !== "running") return s;
      const seen =
        stopPressed.delete(token) || showingKey(useUiStore.getState()) === key;
      return {
        runs: {
          ...s.runs,
          [key]: { ...run, status: "exited", code, seen, stopping: false },
        },
      };
    });
  },
}));

/** Sets `run`'s stopping flag while that same run (token) is still running. */
function setStopping(run: ActiveRun, stopping: boolean) {
  const key = taskFolderKey(run.folder);
  useTaskRunStore.setState((s) => {
    const cur = s.runs[key];
    return cur?.token === run.token &&
      cur.status === "running" &&
      !!cur.stopping !== stopping
      ? { runs: { ...s.runs, [key]: { ...cur, stopping } } }
      : s;
  });
}

function markSeen(key: string) {
  useTaskRunStore.setState((s) => {
    const run = s.runs[key];
    return run && !run.seen
      ? { runs: { ...s.runs, [key]: { ...run, seen: true } } }
      : s;
  });
}

/** Runs key on the checkout folder, not the repository identity: two worktrees
 *  of one repository are two folders, and a run executes only in its own. */
export function taskFolderKey(folder: string): string {
  return folderKey(folder);
}

/** The PTY id for a run — unique per (task, run) so a rerun gets a fresh PTY. */
export function taskPtyId(run: ActiveRun): string {
  return `task:${run.task.id}:${run.token}`;
}

export function runForFolder(
  s: TaskRunState,
  folder: string | null,
): ActiveRun | null {
  return folder === null ? null : (s.runs[taskFolderKey(folder)] ?? null);
}

/** The runs `pick` keeps, oldest first, as the SAME array for the same `runs`
 *  object, so a list helper is a stable zustand selector. */
function runList(pick: (run: ActiveRun) => boolean) {
  let from: Record<string, ActiveRun> | null = null;
  let list: ActiveRun[] = [];
  return (runs: Record<string, ActiveRun>): ActiveRun[] => {
    if (runs !== from) {
      from = runs;
      list = Object.values(runs)
        .filter(pick)
        .sort((a, b) => a.token - b.token);
    }
    return list;
  };
}

const runningList = runList((run) => run.status === "running");
const dockList = runList((run) => run.status === "running" || !run.seen);

export function runningTaskRuns(s: TaskRunState): ActiveRun[] {
  return runningList(s.runs);
}

export function dockTaskRuns(s: TaskRunState): ActiveRun[] {
  return dockList(s.runs);
}

/** STOPS every running run whose folder is `folder` or inside it and resolves
 *  once every process is gone, each released record already reading exited
 *  (code null). KEEPS the records, so a delete that then fails still shows a
 *  stopped run; `seen` follows the ordinary rule. Called before a folder delete. */
export async function releaseTaskRunsUnder(folder: string): Promise<void> {
  const released = Object.values(useTaskRunStore.getState().runs).filter(
    (run) => run.status === "running" && isPathUnderFolder(run.folder, folder),
  );
  for (const run of released) setStopping(run, true);
  await Promise.all(released.map((run) => stopTerminalSession(taskPtyId(run))));
  const { markExited } = useTaskRunStore.getState();
  for (const run of released) markExited(run.folder, run.token, null);
}

/** Disposes the sessions of, and removes, every run under `folder`. Called only
 *  after a folder delete succeeded. */
export async function forgetTaskRunsUnder(folder: string): Promise<void> {
  const gone = Object.values(useTaskRunStore.getState().runs).filter((run) =>
    isPathUnderFolder(run.folder, folder),
  );
  if (gone.length === 0) return;
  for (const run of gone) stopPressed.delete(run.token);
  const disposed = Promise.all(
    gone.map((run) => disposeTerminalSession(taskPtyId(run))),
  );
  useTaskRunStore.setState((s) => ({
    runs: withoutKeys(
      s.runs,
      gone.map((run) => taskFolderKey(run.folder)),
    ),
  }));
  await disposed;
}

// The run dialog belongs to the open repository: any switch drops it. Runs stay
// in their folders' slots; what keeps one from executing in another folder is
// that no view mount can open a process (sessions.ts).
useUiStore.subscribe((s, prev) => {
  if (s.repoPath === prev.repoPath) return;
  if (useTaskRunStore.getState().pending) {
    useTaskRunStore.setState({ pending: null });
  }
});

// Showing a folder's Tasks tab marks its run seen.
useUiStore.subscribe((s, prev) => {
  const key = showingKey(s);
  if (key !== null && key !== showingKey(prev)) markSeen(key);
});
