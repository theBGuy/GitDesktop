import {
  LightningIcon,
  PauseIcon,
  PlayIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import {
  type HTMLAttributes,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { useRelativeNow } from "@/components/relative-time";
import type { Schedule } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { promptClosed } from "@/features/agent/store/prompt-closed";
import {
  changeOne,
  endListRequest,
  useChange,
  useListRequest,
  useSchedules,
  useWrite,
} from "@/features/agent/store/schedules";
import {
  CHANGING_HOLD,
  hasNextTime,
  lineOfText,
  overdueSince,
  SCHEDULES_IN_DOUBT,
  SCHEDULES_UNREADABLE,
  scheduleMeta,
  scheduleResults,
} from "@/features/agent/words/schedule";
import { clipTitleFromText } from "@/lib/clip-title";
import { focusIsLost } from "@/lib/focus-lost";
import { useSettings } from "@/lib/settings/queries";
import { settingsDoubt } from "@/lib/settings/trust";
import { useConfirm } from "@/lib/stores/confirm";
import { cn } from "@/lib/utils";
import { RowButton, Rows } from "./Rows";
import { PickLine } from "./Workspace";

const STARTING_HOLD = "Its session is starting.";

/** How long a time is overdue before that is said: after a sleep the engine takes some
 *  seconds to look at it. */
const OVERDUE_MS = 60_000;

/** A repository's schedules, under the form that makes them. */
export function ScheduleList({
  repoPath,
  inputRef,
}: {
  repoPath: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const schedules = useSchedules(repoPath);
  const isUnreadable = useAgentStore((s) => s.schedulesUnreadable);
  const doubt = settingsDoubt(useSettings().data);
  const now = useRelativeNow();
  const listRef = useRef<HTMLElement>(null);
  const ids = schedules.map(({ id }) => id);

  const request = useListRequest((s) => s.list);
  useLayoutEffect(() => {
    if (request?.repoPath !== repoPath) return;
    landFocus(
      listRef.current?.querySelector('[data-row][tabindex="0"]') ??
        inputRef.current,
    );
    endListRequest();
  }, [request, repoPath, inputRef]);

  async function remove(one: Schedule) {
    const index = ids.indexOf(one.id);
    const { ask, closesCompleted } = useConfirm.getState();
    const isSure = await ask({
      title: "Delete this schedule?",
      body: "Its sessions stay.",
      confirmLabel: "Delete",
      confirmVariant: "destructive",
    });
    // The row leaves only once its button has the focus again, which then goes on from it.
    await promptClosed(closesCompleted);
    if (isSure) await changeOne(one, "delete");
    // It went while the prompt was open: a run for once began, or another window did it.
    if (!focusIsLost() || useConfirm.getState().request !== null) return;
    const rows = listRef.current?.querySelectorAll("[data-row]") ?? [];
    landFocus(rows[Math.min(index, rows.length - 1)] ?? inputRef.current);
  }

  const isShown = isUnreadable || ids.length > 0;
  return (
    <section
      ref={listRef}
      aria-label="Scheduled"
      className={isShown ? "mt-2 flex flex-col gap-1.5" : "hidden"}
    >
      {isShown ? <h2 className="text-xs font-medium">Scheduled</h2> : null}
      {isUnreadable ? <PickLine strong>{SCHEDULES_UNREADABLE}</PickLine> : null}
      {doubt && !isUnreadable && hasNextTime(schedules) ? (
        <PickLine strong>{SCHEDULES_IN_DOUBT[doubt]}</PickLine>
      ) : null}
      <Rows
        label="Schedules"
        ids={ids}
        inputRef={inputRef}
        // In a low window the form scrolls as one.
        className="max-h-80 short-pane:max-h-none"
      >
        {(rowOf) =>
          schedules.map((one) => (
            <ScheduleRow
              key={one.id}
              schedule={one}
              now={now}
              isHeld={doubt !== null}
              onDelete={() => void remove(one)}
              {...rowOf(one.id)}
            />
          ))
        }
      </Rows>
    </section>
  );
}

/** Whether the time that is overdue has been so for a while on this page. A time that stops
 *  being overdue starts anew, even when the same one is overdue again. */
function useIsStuck(overdue: number | undefined): boolean {
  const [stuck, setStuck] = useState<number>();
  if (overdue === undefined && stuck !== undefined) setStuck(undefined);
  useEffect(() => {
    if (overdue === undefined) return;
    const timer = setTimeout(() => setStuck(overdue), OVERDUE_MS);
    return () => clearTimeout(timer);
  }, [overdue]);
  return overdue !== undefined && stuck === overdue;
}

function ScheduleRow({
  schedule,
  now,
  isHeld,
  onDelete,
  className,
  ...row
}: {
  schedule: Schedule;
  now: number;
  /** No schedule starts. The line above the rows says why, once one of them has a time to
   *  run by itself. */
  isHeld: boolean;
  onDelete: () => void;
} & HTMLAttributes<HTMLLIElement>) {
  const isRunning = useWrite(schedule.id) === "runNow";
  const change = useChange(schedule.id);
  const changing = change ? CHANGING_HOLD[change] : null;
  const overdue = overdueSince(schedule, now);
  // Once the hold ends, the engine needs a moment for what it held.
  const isStuck = useIsStuck(isHeld ? undefined : overdue);
  const line = lineOfText(schedule.input.prompt.text);
  const meta = scheduleMeta(schedule, now, isHeld);
  const isLate = isHeld && overdue !== undefined;
  const results = scheduleResults(
    schedule,
    now,
    isLate ? "held" : isStuck ? "stuck" : null,
  );
  const isStarting = schedule.last?.result === "starting" || isRunning;
  return (
    <li
      {...row}
      aria-label={[line, meta, ...results].join(". ")}
      className={cn(
        className,
        "@max-[30rem]/composer:flex-wrap @max-[30rem]/composer:gap-y-0",
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-2">
        <span className="truncate" onMouseEnter={clipTitleFromText}>
          {line}
        </span>
        <span className="text-pretty text-muted-foreground">{meta}</span>
        {results.map((one) => (
          // A reason can have several lines.
          <span
            key={one}
            className="wrap-anywhere whitespace-pre-line text-pretty"
          >
            {one}
          </span>
        ))}
      </span>
      <span className="flex shrink-0 items-center self-start py-1 @max-[30rem]/composer:basis-full @max-[30rem]/composer:-mt-1.5 @max-[30rem]/composer:-ml-1.5">
        <RowButton
          name="runNow"
          icon={LightningIcon}
          label="Run now"
          about={line}
          held={
            (isStarting ? STARTING_HOLD : null) ??
            (change === "delete" ? changing : null)
          }
          onClick={() => void changeOne(schedule, "runNow")}
        />
        <RowButton
          name="pause"
          icon={schedule.paused ? PlayIcon : PauseIcon}
          label={schedule.paused ? "Resume" : "Pause"}
          about={line}
          held={changing}
          onClick={() =>
            void changeOne(schedule, schedule.paused ? "resume" : "pause")
          }
        />
        <RowButton
          name="delete"
          icon={TrashIcon}
          label="Delete"
          about={line}
          held={changing}
          onClick={onDelete}
        />
      </span>
    </li>
  );
}
