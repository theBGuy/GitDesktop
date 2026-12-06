import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { taskRowLabels } from "@/features/activity/task-row-labels";
import { queryClient } from "@/lib/query-client";
import { serializedMirror } from "@/lib/serialized-mirror";
import { useConfirm } from "@/lib/stores/confirm";
import {
  type ActiveRun,
  dockTaskRuns,
  holdExitAnnouncements,
  runningTaskRuns,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { invoke } from "@/lib/tauri/invoke";
import { toastComposedError } from "@/lib/toast";

/** Whether any write is parked: pressed, then paused before its request until
 *  the connection returns. The mutation cache lives only in memory, so anything
 *  that ends the process discards these. */
function hasParkedWrites(): boolean {
  return (
    queryClient.getMutationCache().findAll({
      status: "pending",
      predicate: (mutation) => mutation.state.isPaused,
    }).length > 0
  );
}

/** Whether a task's process is running; the app ending stops it. Finished runs
 *  still listed in the dock don't count. */
function hasRunningTasks(): boolean {
  return runningTaskRuns(useTaskRunStore.getState()).length > 0;
}

type ExitAction = "quit" | "update";

const DISCARD_COPY: Record<
  ExitAction,
  { title: string; consequence: string; confirmLabel: string }
> = {
  quit: {
    title: "Quit with unsent changes?",
    consequence: "Quitting now discards them.",
    confirmLabel: "Quit anyway",
  },
  update: {
    title: "Install the update with unsent changes?",
    consequence: "Restarting to install the update discards them.",
    confirmLabel: "Install anyway",
  },
};

const TASK_COPY: Record<
  ExitAction,
  { titleLead: string; stopping: string; alsoParked: string }
> = {
  quit: {
    titleLead: "Quit",
    stopping: "Quitting",
    alsoParked:
      "Some changes are also waiting to send once you're back online, and quitting discards them.",
  },
  update: {
    titleLead: "Install the update",
    stopping: "Restarting to install the update",
    alsoParked:
      "Some changes are also waiting to send once you're back online, and restarting discards them.",
  },
};

/** Each run's folder label by token, as its Activity dock row writes it: the
 *  labels come from the dock's whole row set, finished-unseen rows included. */
function dockRowLabels(dock: readonly ActiveRun[]): Map<number, string> {
  const labels = taskRowLabels(dock);
  return new Map(dock.map((run, i) => [run.token, labels[i]]));
}

/** The prompt's title and body; `running` is non-empty or `parked` is true.
 *  `folderOf` names a running run's folder as its dock row does. */
function exitPrompt(
  action: ExitAction,
  parked: boolean,
  running: ActiveRun[],
  folderOf: (run: ActiveRun) => string,
): { title: string; body: string } {
  if (running.length === 0) {
    const copy = DISCARD_COPY[action];
    return {
      title: copy.title,
      body: `Some changes are waiting to send once you're back online. ${copy.consequence}`,
    };
  }
  const copy = TASK_COPY[action];
  let title: string;
  let body: string;
  if (running.length === 1) {
    const [run] = running;
    title = `${copy.titleLead} while a task is running?`;
    body = `“${run.task.name}” is still running in ${folderOf(run)}. ${copy.stopping} stops it.`;
  } else {
    const named = running.map(
      (run) => `“${run.task.name}” in ${folderOf(run)}`,
    );
    title = `${copy.titleLead} while ${running.length} tasks are running?`;
    body = `Still running: ${named.join(", ")}. ${copy.stopping} stops them.`;
  }
  return { title, body: parked ? `${body} ${copy.alsoParked}` : body };
}

/** Whether `action` may go ahead: at once with nothing parked and no task
 *  running, otherwise once the user confirms discarding the parked writes and
 *  stopping the tasks running when it asks (the prompt names that snapshot).
 *  Never held offline, since being offline is exactly when this asks. `onAsk`
 *  runs only when it does ask, just before the prompt opens. */
export async function confirmAppExit(
  action: ExitAction,
  onAsk?: () => void,
): Promise<boolean> {
  const parked = hasParkedWrites();
  const state = useTaskRunStore.getState();
  const running = runningTaskRuns(state);
  if (!parked && running.length === 0) return true;
  onAsk?.();
  // Every running run is a dock row, so the lookup always answers.
  const labels = dockRowLabels(dockTaskRuns(state));
  const { title, body } = exitPrompt(
    action,
    parked,
    running,
    (run) => labels.get(run.token) ?? run.repoName,
  );
  return useConfirm.getState().ask({
    title,
    body,
    confirmLabel: DISCARD_COPY[action].confirmLabel,
    confirmVariant: "destructive",
    scope: "app",
  });
}

// `set_parked_writes` is async, so two calls can land out of order; pushes are
// serialized, so the backend always converges to the latest value.
const pushParked = serializedMirror((parked: boolean) =>
  invoke<void>("set_parked_writes", { parked }),
);

/** Mirrors parked-write presence into the backend, which owns the quit decision
 *  (the tray's Quit never passes through the webview). Reports on subscribe, as
 *  a reloaded webview leaves the backend's copy stale, then on every cache event:
 *  the mirror sends only a value that differs from what landed, and a failed
 *  push is retried by the next event. Returns the unsubscribe. */
function mirrorParkedWrites(): () => void {
  pushParked(hasParkedWrites());
  return queryClient
    .getMutationCache()
    .subscribe(() => pushParked(hasParkedWrites()));
}

// Serialized for the same reason as `pushParked`.
const pushRunning = serializedMirror((running: boolean) =>
  invoke<void>("set_running_tasks", { running }),
);

/** Mirrors whether a task is running into the backend, the same way and for
 *  the same reason as {@link mirrorParkedWrites}. Returns the unsubscribe. */
function mirrorRunningTasks(): () => void {
  pushRunning(hasRunningTasks());
  return useTaskRunStore.subscribe(() => pushRunning(hasRunningTasks()));
}

async function onQuitRequested() {
  // The ack, sent before asking, tells the backend this listener ran, so a later
  // quit asks again rather than reading the webview as hung and exiting.
  if (hasParkedWrites() || hasRunningTasks()) {
    await invoke<void>("quit_prompt_shown").catch(() => undefined);
  }
  if (await confirmAppExit("quit")) {
    // The tasks the quit stops ended at the user's word, so they go unannounced.
    const releaseAnnouncements = holdExitAnnouncements();
    try {
      await invoke<void>("quit_app");
    } catch (e) {
      // Still running, so the prompt is over: clear its stamp and say why.
      toastComposedError({ title: "Couldn't quit — try again", errors: [e] });
      await invoke<void>("quit_prompt_closed");
    } finally {
      releaseAnnouncements();
    }
  } else {
    // A re-emitted prompt replaces this one, whose `false` lands here and clears
    // the newer prompt's stamp too: the next quit then just asks again.
    await invoke<void>("quit_prompt_closed");
  }
}

/** The quit guard's frontend half: the parked-writes and running-task mirrors
 *  and the prompt the backend raises when a quit would discard the writes or
 *  stop the tasks. Mounted once, in App. */
export function useQuitGuard() {
  useEffect(() => {
    const stopParked = mirrorParkedWrites();
    const stopRunning = mirrorRunningTasks();
    return () => {
      stopParked();
      stopRunning();
    };
  }, []);

  useEffect(() => {
    // No prompt survives a reload, so one the backend still counts as open
    // would make the next quit exit without asking.
    invoke<void>("quit_prompt_closed").catch(() => undefined);
    // `listen` subscribes asynchronously, so a StrictMode double-mount can tear
    // this effect down before the subscription exists — unlisten on arrival in
    // that case, since cleanup has nothing to unlisten yet.
    let cancelled = false;
    let unlisten: UnlistenFn | undefined;
    listen("quit-requested", () => {
      onQuitRequested().catch(() => undefined);
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
