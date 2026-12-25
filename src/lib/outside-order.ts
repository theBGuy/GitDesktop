// Import-free on purpose, so both request hooks and the two readers can share it.
//
// Which of two requests from outside the app (a notification click, a terminal
// command) the user made last. They reach the webview through different takes, in
// either order, so only their moments tell; milliseconds since the Unix epoch.

let newest = 0;
let clickTakes: Promise<void> = Promise.resolve();

/** A moment as the backend hands it over. */
export const isMoment = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Notes a request from outside that can open something. A clock set wrong, or back
 *  since, must not block requests: a moment ahead of it counts as now, and a noted
 *  one ahead of it no longer counts. `LaunchSlot::store` (launch.rs) has the same rule. */
export function noteOutsideRequest(at: number): void {
  const now = Date.now();
  const moment = Math.min(at, now);
  if (newest <= now && moment < newest) return;
  newest = moment;
}

/** Whether a request from outside made after `at` was noted. */
export function isOvertaken(at: number): boolean {
  return newest > at && newest <= Date.now();
}

/** Notes the click hook's take chain, for {@link clickTakesAnswered}. */
export function trackClickTakes(takes: Promise<void>): void {
  clickTakes = takes;
}

/** Resolves once no click take is in flight, those tracked during the wait included. */
export async function clickTakesAnswered(): Promise<void> {
  let answered: Promise<void>;
  do {
    answered = clickTakes;
    await answered;
  } while (answered !== clickTakes);
}
