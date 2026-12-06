import {
  ArrowClockwiseIcon,
  CheckCircleIcon,
  CircleNotchIcon,
  PlayCircleIcon,
  StopIcon,
  WarningCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { lazy, Suspense } from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LazyPanelFallback } from "@/components/lazy-panel-fallback";
import { PathText } from "@/components/path-text";
import { SizedLabel } from "@/components/sized-label";
import { Button } from "@/components/ui/button";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import {
  TASK_STOP_LABEL,
  TASK_STOP_REASON,
} from "@/features/terminal/task-stop-copy";
import { clipTitle } from "@/lib/clip-title";
import { useResolvedTaskScript } from "@/lib/scripts/queries";
import { INTERPRETERS } from "@/lib/scripts/types";
import {
  type ActiveRun,
  runForFolder,
  taskPtyId,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";

// The terminal view only shows the run's session; the store starts and stops
// it, so hiding this pane or switching folders leaves the run going. Lazy so
// the view's chunk loads with the first run rather than on boot.
const Terminal = lazy(() =>
  import("@/features/terminal/Terminal").then((m) => ({ default: m.Terminal })),
);

const INTERPRETER_LABELS: Record<string, string> = Object.fromEntries(
  INTERPRETERS.map((i) => [i.id, i.label]),
);

/** The header's first action: Stop, held while a stop runs, Rerun once exited. */
type PaneActionKind = "stop" | "stopping" | "rerun";

function paneActionKind(run: ActiveRun): PaneActionKind {
  switch (true) {
    case run.status === "exited":
      return "rerun";
    case run.stopping === true:
      return "stopping";
    default:
      return "stop";
  }
}

const PANE_LABEL: Record<PaneActionKind, string> = {
  ...TASK_STOP_LABEL,
  rerun: "Rerun",
};

/** While stopping the held reason is the hover text, so no title. */
const PANE_ACTION: Record<
  PaneActionKind,
  { Icon: typeof StopIcon; title: string | undefined }
> = {
  stop: { Icon: StopIcon, title: "Stop the running task" },
  stopping: { Icon: StopIcon, title: undefined },
  rerun: { Icon: ArrowClockwiseIcon, title: "Run this task again" },
};

export function TaskRunView() {
  const repoPath = useUiStore((s) => s.repoPath);
  // Only the open folder's run; runs in other folders keep going unseen here.
  const run = useTaskRunStore((s) => runForFolder(s, repoPath));
  const rerun = useTaskRunStore((s) => s.rerun);
  const stop = useTaskRunStore((s) => s.stop);
  const clear = useTaskRunStore((s) => s.clear);
  // Above the empty state so the hook order is stable; the query disables itself
  // without a run (and for an inline task).
  const resolved = useResolvedTaskScript(run?.task ?? null, repoPath);

  if (!run || !repoPath) {
    return (
      <DiffPlaceholder
        icon={PlayCircleIcon}
        message="Run a task to see its output here"
      />
    );
  }

  const { task, args, status, code } = run;
  const ptyId = taskPtyId(run);
  const running = status === "running";
  const succeeded = status === "exited" && code === 0;
  const kind = paneActionKind(run);
  const action = PANE_ACTION[kind];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2 text-xs">
        <span className="shrink-0 truncate font-medium">{task.name}</span>
        {task.source.kind === "file" && (
          // The resolved file this run executes; the stored path can be
          // repo-relative, so it stands in only until the resolve lands.
          <PathText
            path={resolved.data?.path ?? task.source.path}
            className="font-mono text-[10px] text-muted-foreground"
          />
        )}
        {args !== "" && (
          <span
            className="min-w-0 truncate font-mono text-[10px] text-muted-foreground"
            onMouseEnter={clipTitle(args)}
          >
            {args}
          </span>
        )}
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
          {INTERPRETER_LABELS[task.interpreter] ?? task.interpreter}
        </span>

        {/* Status — icon + text, never color alone (WCAG AA). */}
        {running ? (
          <span className="flex items-center gap-1 text-muted-foreground">
            <CircleNotchIcon className="size-3.5 animate-spin" />
            Running
          </span>
        ) : succeeded ? (
          <span className="flex items-center gap-1 text-success">
            <CheckCircleIcon className="size-3.5" />
            Exited · 0
          </span>
        ) : (
          <span className="flex items-center gap-1 text-destructive">
            <WarningCircleIcon className="size-3.5" />
            {code === null ? "Stopped" : `Exited · ${code}`}
          </span>
        )}

        <span className="flex-1" />

        {/* ONE element across Stop, Stopping… and Rerun, so focus on Stop
            survives the stop and lands on Rerun; a held Enter from the Stop
            press never reruns. */}
        <DisabledReasonButton
          size="xs"
          variant="ghost"
          onClick={() => {
            // The token ties a press to the run it was drawn for; the store
            // refuses it once a newer run holds the folder.
            if (kind === "stop") stop(run.folder, run.token);
            else if (kind === "rerun") rerun(run.folder, run.token);
          }}
          onKeyDown={ignoreHeldEnter}
          disabled={kind === "stopping"}
          reason={TASK_STOP_REASON}
          title={action.title}
        >
          <action.Icon data-icon="inline-start" />
          <SizedLabel label={PANE_LABEL[kind]} all={PANE_LABEL} />
        </DisabledReasonButton>
        {!running && (
          <Button
            size="icon-xs"
            variant="ghost"
            className="text-muted-foreground"
            onClick={() => clear(run.folder, run.token)}
            title="Clear the run"
            aria-label="Clear the run"
          >
            <XIcon />
          </Button>
        )}
      </div>

      <Suspense
        fallback={
          <LazyPanelFallback
            name="the task output"
            className="min-h-0 flex-1 p-1"
          />
        }
      >
        <Terminal
          key={ptyId}
          sessionId={ptyId}
          className="min-h-0 flex-1 px-1 pb-1"
        />
      </Suspense>
    </div>
  );
}
