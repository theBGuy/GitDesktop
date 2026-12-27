import { toast } from "sonner";
import { create } from "zustand";
import { taskRowLabels } from "@/features/activity/task-row-labels";
import {
  disposeTerminalSession,
  folderKey,
  isPathUnderFolder,
  refuseHeldStart,
  requestTerminalFocus,
  type StopResult,
  startTerminalSession,
  stopTerminalSession,
} from "@/features/terminal/sessions";
import { announceApp } from "@/lib/app-announce";
import { repoIdentity } from "@/lib/git/repo-identity";
import { splitPath } from "@/lib/git/worktree-default-path";
import { isEditableTarget } from "@/lib/hotkeys/binding";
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
  /** True while a close of this running run is in flight (a Stop press, a
   *  replacement or a folder release) until that close settles; the process
   *  may still run meanwhile. Absent reads as false. */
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
  /** `replace` only: the token of the running run this prompt stops. */
  stopToken?: number;
  /** The arguments the dialog seeds from in place of the task's saved ones: a
   *  re-ask carries what the user already entered. */
  args?: string;
}

export interface TaskRunState {
  /** Keyed by `taskFolderKey(run.folder)`: one slot per checkout folder. */
  runs: Record<string, ActiveRun>;
  pending: PendingRun | null;
  /** Ask to run `task` in the open folder: runs immediately, or opens the run
   *  dialog (its own confirm-before-run, replacing a task still running in this
   *  folder, or a file task's first run in this repository). Always the entry
   *  point — panel Run, Enter, and the palette picker all funnel through here.
   *  Its first-run gate awaits an identity lookup; a start over a previous run
   *  in the folder settles only after that run's close (see `startRun`). */
  request: (task: TaskDef) => Promise<void>;
  /** The user confirmed the pending run → start it with `args` (the dialog's
   *  possibly-adjusted argument string; the saved task is untouched) in the
   *  folder it was requested from. A run now running there that this prompt
   *  doesn't stop by token is never stopped: the prompt asks again as a replace
   *  of that run, keeping `args`. Answers which of the two happened (`null`
   *  with nothing pending), so a caller records a confirmation only for a start. */
  confirmPending: (args: string) => "started" | "reasked" | null;
  cancelPending: () => void;
  /** Re-run `folder`'s run `token` with the same args (no confirm — explicit,
   *  same task, same arguments), replacing it once its close succeeded. */
  rerun: (folder: string, token: number) => void;
  /** Stops `folder`'s running run `token` (`stopRun`); a press on a run not
   *  running, already stopping, or no longer in the slot does nothing. A Stop the
   *  user pressed never leaves a dock row behind; a failed close gives the Stop
   *  back and toasts. Never rejects. */
  stop: (folder: string, token: number) => Promise<void>;
  /** Closes `folder`'s run `token` (`stopRun`), then disposes its session and
   *  removes the run, unless a start for `folder` was asked meanwhile (that start
   *  replaces the run). A failed close keeps the run as it was, Clear included,
   *  and toasts. Never rejects. */
  clear: (folder: string, token: number) => Promise<void>;
  /** Marks `folder`'s run `token` seen. */
  dismiss: (folder: string, token: number) => void;
  /** The Exit event of `folder`'s run `token`: marks it exited and announces
   *  how it ended, or, while a close of it is in flight, only records `code`
   *  for that close's settle. Guards on the token so a replaced run's late exit
   *  can't clobber a newer run. */
  markExited: (folder: string, token: number, code: number | null) => void;
}

type SetRuns = (fn: (s: TaskRunState) => Partial<TaskRunState>) => void;

/** Start order across every folder; never reset, so a PTY id is never reused. */
let lastToken = 0;

/** Who asked for a run's close: a Stop press, a start replacing the run, a
 *  Clear, or a folder release (whose route reports its own failure). */
type StopOrigin = "press" | "replace" | "clear" | "release";

/** One run's close in flight, shared by every asker until it settles. */
interface StopFlight {
  result: Promise<StopResult>;
  /** A Stop press joined: an ok settle announces the stop and reads seen. */
  pressed: boolean;
  /** A release joined: a failed settle toasts nothing. */
  quiet: boolean;
  /** The code the Exit event delivered while the close was in flight. */
  exit: { code: number | null } | null;
}

/** Keyed by run token; an entry lives from the first asker until the close
 *  settles, so a later ask after a failure issues a fresh close. */
const stopFlights = new Map<number, StopFlight>();

/** Open holds on exit announcements, one per app-wide stop under way. */
let exitAnnouncementHolds = 0;

/** Holds the own-exit announcement while the app stops every process (a quit
 *  or an update install the user confirmed): exits landing meanwhile are still
 *  marked exited, silently. The returned release is idempotent and belongs in a
 *  `finally`. Not `stopRun`: that closes one run per call and toasts its own
 *  failure, where the app's stop is one backend close of every terminal, whose
 *  late Exit events can land after that close answers. */
export function holdExitAnnouncements(): () => void {
  exitAnnouncementHolds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    exitAnnouncementHolds--;
  };
}

/** The key of the folder the repository view shows, on any tab, else null:
 *  Settings over a repository is another view, so its folder is off screen. */
export function onScreenFolderKey(
  ui: Pick<UiState, "view" | "repoPath">,
): string | null {
  return ui.view === "repo" && ui.repoPath !== null
    ? taskFolderKey(ui.repoPath)
    : null;
}

/** The key of the folder whose Tasks tab is on screen, else null. */
function showingKey(ui: UiState): string | null {
  return ui.repoTab === "tasks" ? onScreenFolderKey(ui) : null;
}

type ExitKind = "finished" | "failed" | "ended";

function exitKind(code: number | null): ExitKind {
  switch (true) {
    case code === null:
      return "ended";
    case code === 0:
      return "finished";
    default:
      return "failed";
  }
}

/** How a run that ended on its own is announced, by its exit code. */
const EXIT_WORDS: Record<ExitKind, (code: number | null) => string> = {
  finished: () => "finished.",
  failed: (code) => `failed with exit code ${code}.`,
  ended: () => "ended.",
};

/** Announces `run`'s own exit, naming its folder by its dock row's label
 *  when the folder is off screen, as that row does. */
function announceExit(run: ActiveRun) {
  const key = taskFolderKey(run.folder);
  let where = "";
  if (onScreenFolderKey(useUiStore.getState()) !== key) {
    const dock = dockTaskRuns(useTaskRunStore.getState());
    const label =
      taskRowLabels(dock)[dock.findIndex((r) => r.token === run.token)];
    where = ` in ${label ?? run.repoName}`;
  }
  announceApp(
    `“${run.task.name}”${where} ${EXIT_WORDS[exitKind(run.code)](run.code)}`,
  );
}

function withoutKeys(
  runs: Record<string, ActiveRun>,
  keys: string[],
): Record<string, ActiveRun> {
  return Object.fromEntries(
    Object.entries(runs).filter(([key]) => !keys.includes(key)),
  );
}

/** Per folder key: bumped by every start request, so a request still waiting on
 *  the close of the run it replaces is retired by any newer one. */
const startRequests = new Map<string, number>();

/** The one owner of a run's close: the first asker marks a running run stopping
 *  and issues the close, later askers join it, and one continuation settles it.
 *  Ok: a run still running reads exited with the code its Exit event delivered
 *  meanwhile, else null, and a pressed Stop is announced. Failed: a run that was
 *  running reads running with Stop usable, even if its Exit event arrived
 *  meanwhile (its PTY is still live), and one toast shows unless a release
 *  joined. Never rejects. */
function stopRun(run: ActiveRun, origin: StopOrigin): Promise<StopResult> {
  let flight = stopFlights.get(run.token);
  if (!flight) {
    setStopping(run, true);
    const own: StopFlight = {
      result: stopTerminalSession(taskPtyId(run)).then((result) => {
        stopFlights.delete(run.token);
        settleStop(run, own, result);
        return result;
      }),
      pressed: false,
      quiet: false,
      exit: null,
    };
    stopFlights.set(run.token, own);
    flight = own;
  }
  if (origin === "press") flight.pressed = true;
  if (origin === "release") flight.quiet = true;
  return flight.result;
}

function settleStop(run: ActiveRun, flight: StopFlight, result: StopResult) {
  const key = taskFolderKey(run.folder);
  const cur = useTaskRunStore.getState().runs[key];
  const live = cur?.token === run.token && cur.status === "running";
  if (!result.ok) {
    if (live) setStopping(cur, false);
    if (!flight.quiet) {
      toastComposedError({
        title: `Couldn't stop “${run.task.name}”`,
        errors: [result.error],
      });
    }
    return;
  }
  if (!live) return;
  const seen = flight.pressed || showingKey(useUiStore.getState()) === key;
  useTaskRunStore.setState((s) => ({
    runs: {
      ...s.runs,
      [key]: {
        ...cur,
        status: "exited",
        code: flight.exit?.code ?? null,
        seen,
        stopping: false,
      },
    },
  }));
  // The dock row a Stop press removes can't say so itself.
  if (flight.pressed) announceApp(`“${run.task.name}” stopped.`);
}

/** The entry point of every start (`request`, `confirmPending`, `rerun`). Any
 *  previous run in `folder`, exited ones included (an exit can precede a failed
 *  teardown), is closed first through `stopRun`, and the new one starts only
 *  once that close succeeded and no newer request, other run or folder hold
 *  arrived meanwhile, so the two never overlap. A failed close keeps the old
 *  run and starts nothing. With no previous run it starts synchronously. */
function startRun(
  set: SetRuns,
  get: () => TaskRunState,
  task: TaskDef,
  args: string,
  folder: string,
  repoName: string,
) {
  set(() => ({ pending: null }));
  if (refuseHeldStart(folder, `“${task.name}”`)) return;
  const key = taskFolderKey(folder);
  const request = (startRequests.get(key) ?? 0) + 1;
  startRequests.set(key, request);
  const prev = get().runs[key];
  if (!prev) {
    begin(set, get, task, args, folder, repoName);
    return;
  }
  const requestedTab = useUiStore.getState().repoTab;
  void stopRun(prev, "replace").then((result) => {
    if (startRequests.get(key) !== request || !result.ok) return;
    if (get().runs[key]?.token !== prev.token) return;
    if (refuseHeldStart(folder, `“${task.name}”`)) return;
    begin(set, get, task, args, folder, repoName, requestedTab);
  });
}

/** Modal content parts, read by slot as `open-modal.ts` reads them: a
 *  popover's popup also carries role="dialog". */
const MODAL_CONTENT =
  '[data-slot="dialog-content"],[data-slot="sheet-content"],[data-slot="drawer-content"]';

/** Whether the user holds focus where a late start must not take it: inside an
 *  open modal, or in a text field outside one. A modal playing its exit holds
 *  it only on the way out, whatever it sits on: Base UI swaps `data-open` for
 *  `data-closed` as the close starts (utils/popups/popupStateMapping.mjs). */
function focusIsHeld(): boolean {
  const el = document.activeElement;
  if (!(el instanceof Element)) return false;
  const modal = el.closest(MODAL_CONTENT);
  if (modal)
    return (
      modal.hasAttribute("data-open") ||
      modal.getAttribute("data-state") === "open"
    );
  return isEditableTarget(el);
}

/** Start (or restart) a run in `folder`, never the ambient repoPath; when that
 *  folder is the open one, also switch to its Tasks tab (by the open folder at
 *  that moment) and ask for the new terminal's focus. Called only through
 *  `startRun`, once any previous run's close succeeded; that run's session is
 *  disposed here once the new one started. A start the registry refuses
 *  creates no run record. A start that waited on that close (`requestedTab`
 *  set) takes the tab and focus only while its folder is on screen (not under
 *  Settings), the repository tab is still the one it was asked from and
 *  `focusIsHeld` is false, all read now; otherwise it runs in the background,
 *  with no focus request armed.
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
  requestedTab?: UiState["repoTab"],
) {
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
  const started = startTerminalSession(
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
  if (!started) return;
  if (prev) void disposeTerminalSession(taskPtyId(prev));
  set((s) => ({ runs: { ...s.runs, [key]: run } }));
  const ui = useUiStore.getState();
  if (ui.repoPath === null || taskFolderKey(ui.repoPath) !== key) return;
  if (
    requestedTab !== undefined &&
    (onScreenFolderKey(ui) !== key ||
      ui.repoTab !== requestedTab ||
      focusIsHeld())
  )
    return;
  requestTerminalFocus(id);
  ui.setRepoTab("tasks");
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
    const ask = (
      reason: PendingRun["reason"],
      firstRun: boolean,
      stopToken?: number,
    ) =>
      set(() => ({
        pending: {
          task,
          reason,
          firstRun,
          folder: repoPath,
          repoName: name,
          stopToken,
        },
      }));
    const running = () => {
      const run = runForFolder(get(), repoPath);
      return run?.status === "running" ? run : null;
    };
    // Only this folder's run is replaced; a run in another folder keeps going.
    const live = running();
    if (live) {
      ask("replace", false, live.token);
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
      const started = running();
      if (started) {
        ask("replace", false, started.token);
        return;
      }
      if (!isRunConfirmedIn(task, [repoPath, identity])) {
        ask("confirm", true);
        return;
      }
    }
    // No dialog → the saved arguments run as-is.
    startRun(set, get, task, task.args, repoPath, name);
  },
  confirmPending: (args) => {
    const p = get().pending;
    if (!p) return null;
    const live = runForFolder(get(), p.folder);
    if (
      live?.status === "running" &&
      !(p.reason === "replace" && p.stopToken === live.token)
    ) {
      set(() => ({
        pending: {
          ...p,
          reason: "replace",
          firstRun: false,
          stopToken: live.token,
          args,
        },
      }));
      return "reasked";
    }
    startRun(set, get, p.task, args, p.folder, p.repoName);
    return "started";
  },
  cancelPending: () => set(() => ({ pending: null })),
  rerun: (folder, token) => {
    const cur = runForFolder(get(), folder);
    if (cur?.token !== token) return;
    startRun(set, get, cur.task, cur.args, cur.folder, cur.repoName);
  },
  stop: async (folder, token) => {
    const run = runForFolder(get(), folder);
    if (run?.token !== token || run.status !== "running" || run.stopping)
      return;
    await stopRun(run, "press");
  },
  clear: async (folder, token) => {
    const key = taskFolderKey(folder);
    const run = get().runs[key];
    if (run?.token !== token) return;
    // A start asked meanwhile joined this close and replaces the run itself, so
    // the Clear stands down rather than remove the run that start waits on.
    const request = startRequests.get(key);
    if (!(await stopRun(run, "clear")).ok) return;
    if (startRequests.get(key) !== request) return;
    if (get().runs[key]?.token !== token) return;
    void disposeTerminalSession(taskPtyId(run));
    set((s) => ({ runs: withoutKeys(s.runs, [key]) }));
  },
  dismiss: (folder, token) => {
    const key = taskFolderKey(folder);
    if (get().runs[key]?.token === token) markSeen(key);
  },
  markExited: (folder, token, code) => {
    const key = taskFolderKey(folder);
    const run = get().runs[key];
    if (!run || run.token !== token || run.status !== "running") return;
    // A close in flight settles the run itself, from its own answer.
    const flight = stopFlights.get(token);
    if (flight) {
      flight.exit = { code };
      return;
    }
    const seen = showingKey(useUiStore.getState()) === key;
    const exited: ActiveRun = {
      ...run,
      status: "exited",
      code,
      seen,
      stopping: false,
    };
    set((s) => ({ runs: { ...s.runs, [key]: exited } }));
    if (exitAnnouncementHolds === 0) announceExit(exited);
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

/** What `releaseTaskRunsUnder` covered: every run under the folder when it was
 *  called (the ones a later forget may drop), and the closes that failed. */
export interface TaskRelease {
  runs: ActiveRun[];
  failed: { run: ActiveRun; error: unknown }[];
}

/** CLOSES every run whose folder is `folder` or inside it, whatever its status
 *  (an exit can precede a failed teardown), through `stopRun`, and resolves,
 *  never rejecting, once every close settled. A running run reads Stopping…
 *  meanwhile; once its close succeeded it reads exited, and once it failed it
 *  reads running with its Stop usable and is listed in `failed`, untoasted (the
 *  route reports it). Every record is kept, so a delete or move that then fails
 *  or is refused still shows them; `seen` follows the ordinary rule. Called by
 *  `releaseFolder`. */
export async function releaseTaskRunsUnder(
  folder: string,
): Promise<TaskRelease> {
  const runs = Object.values(useTaskRunStore.getState().runs).filter((run) =>
    isPathUnderFolder(run.folder, folder),
  );
  const results = await Promise.all(runs.map((run) => stopRun(run, "release")));
  const failed: TaskRelease["failed"] = [];
  runs.forEach((run, i) => {
    const result = results[i];
    if (!result.ok) failed.push({ run, error: result.error });
  });
  return { runs, failed };
}

/** Disposes the sessions of, and removes, the given runs whose folder slot still
 *  holds them (a run started since keeps its slot). Called only after a folder
 *  delete or move succeeded, with the runs its release covered. */
export async function forgetTaskRuns(runs: ActiveRun[]): Promise<void> {
  const current = useTaskRunStore.getState().runs;
  const gone = runs.filter(
    (run) => current[taskFolderKey(run.folder)]?.token === run.token,
  );
  if (gone.length === 0) return;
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
