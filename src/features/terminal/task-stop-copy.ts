/** A task Stop control's state while its run is running. */
export type TaskStopState = "stop" | "stopping";

/** The Stop labels the Activity dock row and the Tasks run pane share. */
export const TASK_STOP_LABEL: Record<TaskStopState, string> = {
  stop: "Stop",
  stopping: "Stopping…",
};

/** Why the Stop is held while a stop runs (tooltip and screen reader text). */
export const TASK_STOP_REASON = "Stopping the task and the programs it started";
