import type { SessionSummary } from "@/features/agent/contract";
import { validEpochMs } from "@/lib/time";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Further away, a weekday could be today's own. */
const WEEKDAY_REACH = 6 * DAY;

/** A formatter keeps the time zone it was made in, while `Date` follows a change of it. So
 *  these take the local time as if it were UTC. */
function localFormat(options: Intl.DateTimeFormatOptions) {
  const format = new Intl.DateTimeFormat(undefined, {
    ...options,
    timeZone: "UTC",
  });
  return (ms: number): string =>
    format.format(ms - new Date(ms).getTimezoneOffset() * MINUTE);
}

const clock = localFormat({ timeStyle: "short" });
const weekdayLong = localFormat({ weekday: "long" });
const weekday = localFormat({ weekday: "short" });
const dayMonth = localFormat({ day: "numeric", month: "short" });
const dayMonthYear = localFormat({
  day: "numeric",
  month: "short",
  year: "numeric",
});

function calendarDay(ms: number, now: number): string {
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return (sameYear ? dayMonth : dayMonthYear)(ms);
}

/** "now", "3m", "1h", "Mon", then a date. A time in the future reads "now", an invalid one
 *  "". */
export function shortAgo(ms: number, now: number): string {
  if (!validEpochMs(ms)) return "";
  const age = now - ms;
  if (age < MINUTE) return "now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h`;
  return age < WEEKDAY_REACH ? weekday(ms) : calendarDay(ms, now);
}

/** "Mon 09:00", or the date in place of a day that could be another week's. */
export function momentText(ms: number, now: number): string {
  if (!validEpochMs(ms)) return "";
  return Math.abs(ms - now) < WEEKDAY_REACH
    ? `${weekday(ms)} ${clock(ms)}`
    : `${calendarDay(ms, now)}, ${clock(ms)}`;
}

/** The first of January 2001 was a Monday. */
const aMonday = (day: number, minute = 0) =>
  new Date(2001, 0, day, 0, minute).getTime();

/** The name of a day, 1 (Monday) to 7. */
export const weekdayName = (day: number): string => weekdayLong(aMonday(day));

/** "09:00", for a minute of the day. */
export const timeOfDay = (minute: number): string => clock(aMonday(1, minute));

/** "until 17:00", "until Tue", or "" for a snooze that is over or has no time. */
export function snoozedUntilText(
  until: number | undefined,
  now: number,
): string {
  if (!until || until <= now || !validEpochMs(until)) return "";
  if (new Date(until).toDateString() === new Date(now).toDateString())
    return `until ${clock(until)}`;
  return `until ${until - now < WEEKDAY_REACH ? weekday(until) : calendarDay(until, now)}`;
}

/** The moment a row's clock counts from; undefined when there is none to tell. Work in
 *  progress and an open request count from when they began. `askedSince` = when an agent that
 *  the session's own one asked began to wait for the user. */
export function rowTime(
  summary: SessionSummary,
  askedSince?: number,
): number | undefined {
  if (summary.approvals + summary.questions > 0) return summary.since;
  if (askedSince !== undefined) return askedSince;
  if (summary.phase !== "idle") return summary.since;
  if (summary.last?.endedAt !== undefined) return summary.last.endedAt;
  // The import dates a session by its old file, which says nothing about the session.
  return summary.imported || summary.last ? undefined : summary.createdAt;
}
