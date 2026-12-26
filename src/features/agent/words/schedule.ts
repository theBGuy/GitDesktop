// What the page says about schedules.
import type {
  Isolation,
  LastRun,
  RunResult,
  Schedule,
  ScheduleOp,
  SchedulePause,
  When,
} from "@/features/agent/contract";
import type { PickedWhen } from "@/features/agent/store/types";
import type { SettingsDoubt } from "@/lib/settings/trust";
import { ACCESS_LABEL, AGENT_LABEL, PERMISSION_LABEL } from "./copy";
import { momentText, timeOfDay, weekdayName } from "./time";
import { FULL_HELP } from "./timeline";

export const WHEN_LABEL: Record<"now" | PickedWhen["every"], string> = {
  now: "Now",
  once: "Once",
  day: "Every day",
  weekday: "Every weekday",
  week: "Every week",
};

export const SCHEDULE_HELP = {
  limits:
    "Runs only while GitDesktop is open, in the tray too. A time that passed more than an hour ago is skipped.",
  mayAsk:
    "Nobody may be there to answer. When the agent asks, its session waits under “Needs you”, and no new run starts until you answer.",
} as const;

/** For a schedule whose sessions never ask. */
export const neverAsksHelp = (isolation: Isolation): string =>
  `Nobody is there to watch. ${FULL_HELP[isolation]}`;

export const SCHEDULES_UNREADABLE =
  "Your schedules couldn't be read, so none runs.";

/** The engine starts none while the settings may not be the user's. */
export const SCHEDULES_IN_DOUBT: Record<SettingsDoubt, string> = {
  unchecked: "Schedules are paused until you've checked your settings.",
  unreadable: "Schedules are paused until GitDesktop can read settings.json.",
};

const COUNT_IN_DOUBT: Record<SettingsDoubt, string> = {
  unchecked: "paused until you've checked your settings",
  unreadable: "paused until GitDesktop can read settings.json",
};

/** Whether one has a time to run by itself. A paused one keeps none when a doubt ends, nor
 *  does one for once whose time was missed, so with only those a doubt stops nothing. */
export const hasNextTime = (schedules: Schedule[]): boolean =>
  schedules.some(({ paused, nextAt }) => !paused && nextAt !== undefined);

/** Why nothing can be scheduled as it stands. */
export const SCHEDULE_HOLD = {
  checkout:
    "A schedule can't change your current checkout. Pick a new worktree.",
  words: "A schedule takes only words. Remove the files and references first.",
  agents: "A schedule works with one agent.",
  goal: "A goal can't be scheduled.",
  pull: "A schedule can't start from a pull request. Pick a branch.",
  session: "A schedule can't start from another session. Pick a branch.",
  passed: "Pick a time that hasn't passed.",
  noDate: "Pick a date and a time.",
  noTime: "Pick a time.",
  saving: "The schedule is being saved.",
} as const;

/** Why another change waits for this one. */
export const CHANGING_HOLD: Record<
  Exclude<ScheduleOp["op"], "runNow">,
  string
> = {
  pause: "It is being paused.",
  resume: "It is being resumed.",
  delete: "It is being deleted.",
};

/** Why a text above the box can't be sent again: that would start it at once. */
export const SEND_AGAIN_HOLD =
  "This starts a session now. Pick “Now” in place of a time first.";

const NAME_CHARS = 80;

/** The line a schedule is known by. */
export const lineOfText = (text: string): string =>
  text.trim().split("\n", 1)[0];

/** The same inside a sentence. */
export const nameOfText = (text: string): string =>
  lineOfText(text).slice(0, NAME_CHARS);

/** Without `at` it promises no time. */
export const scheduledText = (at: number | undefined, now: number): string =>
  at === undefined
    ? "Scheduled."
    : `Scheduled. It starts ${momentText(at, now)}.`;

function daysText(days: number[]): string {
  switch (days.join("")) {
    case "1234567":
      return WHEN_LABEL.day;
    case "12345":
      return WHEN_LABEL.weekday;
    default:
      return `Every ${days.map(weekdayName).join(", ")}`;
  }
}

function whenText(when: When, now: number): string {
  switch (when.type) {
    case "once":
      return `Once, ${momentText(when.at, now)}`;
    case "weekly":
      return `${daysText(when.days)} at ${timeOfDay(when.minute)}`;
    default:
      return "";
  }
}

const HOUR = 60 * 60_000;

/** The time that no window got to, though its hour is over. Undefined for a schedule that
 *  is as it should be: a run on its way, or one that waits for its turn, can be late. */
export const overdueSince = (
  { nextAt, paused, last }: Schedule,
  now: number,
): number | undefined =>
  nextAt !== undefined &&
  now - nextAt > HOUR &&
  !paused &&
  last?.result !== "starting"
    ? nextAt
    : undefined;

/** "Every weekday at 09:00 · Claude · Plan · next Mon 09:00". One for once names its time
 *  only once, and one that never asks says so. A time that has come is no next one, nor is
 *  any while `isHeld`: no schedule starts then. */
export function scheduleMeta(
  { when, input, nextAt }: Schedule,
  now: number,
  isHeld: boolean,
): string {
  const next =
    nextAt !== undefined && nextAt > now && when.type !== "once" && !isHeld
      ? `next ${momentText(nextAt, now)}`
      : "";
  return [
    whenText(when, now),
    AGENT_LABEL[input.agent],
    ACCESS_LABEL[input.access],
    input.access === "edit" && input.permission === "full"
      ? PERMISSION_LABEL.full.long
      : "",
    next,
  ]
    .filter(Boolean)
    .join(" · ");
}

const PAUSE_WORDS: Record<SchedulePause, string> = {
  user: "Paused",
  failed: "Paused after three failed runs in a row",
  unknown: "Paused",
};

const RESULT_WORDS: Record<
  RunResult,
  ((at: string, why: string | undefined) => string) | null
> = {
  starting: () => "Starting",
  // Its session tells the rest.
  started: null,
  missed: (at) =>
    `Missed ${at}. It couldn't start within an hour, for example because GitDesktop was closed, the computer was asleep or all schedules were paused.`,
  busy: (at) =>
    `Skipped ${at}, its last run was still going or waiting for you`,
  waiting: (at) => `Skipped ${at}, 5 of its runs still wait for you`,
  failed: (at, why) =>
    why ? `Couldn't start ${at}: ${why}` : `Couldn't start ${at}.`,
  unknown: null,
};

const lastText = ({ due, result, why }: LastRun, now: number) =>
  RESULT_WORDS[result]?.(momentText(due, now), why);

/** How its next time is overdue: "stuck" once it has been so for a while, "held" while no
 *  schedule starts. */
export type Overdue = "stuck" | "held";

const OVERDUE_WORDS: Record<Overdue, (at: string) => string> = {
  stuck: (at) =>
    `Couldn't start ${at}. GitDesktop couldn't read or write its schedules.`,
  // Without a cause: GitDesktop can have been closed at that time.
  held: (at) => `Didn't start ${at}.`,
};

/** What there is to say about it beside its times. */
export function scheduleResults(
  { nextAt, paused, last }: Schedule,
  now: number,
  overdue: Overdue | null,
): string[] {
  if (overdue && nextAt !== undefined)
    return [OVERDUE_WORDS[overdue](momentText(nextAt, now))];
  return [paused && PAUSE_WORDS[paused], last && lastText(last, now)].flatMap(
    (one) => one || [],
  );
}

/** "2 scheduled, next Mon 09:00". The paused ones count too: they are in the list it
 *  leads to. In doubt no time to come is one that starts something. */
export function scheduleCount(
  schedules: Schedule[],
  now: number,
  doubt: SettingsDoubt | null,
): string {
  const count = `${schedules.length} scheduled`;
  if (doubt && hasNextTime(schedules))
    return `${count}, ${COUNT_IN_DOUBT[doubt]}`;
  const coming = schedules.flatMap(({ nextAt }) =>
    nextAt !== undefined && nextAt > now ? nextAt : [],
  );
  return coming.length > 0
    ? `${count}, next ${momentText(Math.min(...coming), now)}`
    : count;
}
