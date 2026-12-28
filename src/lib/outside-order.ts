// Import-free on purpose, so both request hooks and the two readers can share it.
//
// Which of two requests from outside the app (a notification click, a terminal
// command or a link) the user made last. They reach the webview through different takes,
// in either order, so only their moments tell; milliseconds since the Unix epoch.

let newest = 0;
let clickTakes: Promise<void> = Promise.resolve();
let launchTakes: Promise<void> = Promise.resolve();
let aside: { by: number; release: (click: SpentClick) => void } | null = null;
let spent: SpentClick | null = null;

/** A click that ended without opening anything. */
export interface SpentClick {
  /** Its moment as {@link noteOutsideRequest} counted it. */
  at: number;
  /** Its place among the user's opens (`RepoOpenPlace`). */
  place: {
    stands: () => boolean;
    unmoved: () => boolean;
    claim: (mayLand?: () => boolean) => (() => boolean) | null;
  };
  /** The store's `interactionEpoch` as it ended. */
  epoch: number;
}

/** A moment as the backend hands it over. */
export const isMoment = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Notes a request from outside that can open something. A clock set wrong, or back
 *  since, must not block requests: a moment ahead of it counts as now, and a noted
 *  one ahead of it no longer counts. `LaunchSlot::store` (launch.rs) has the same rule.
 *  Returns the moment it counts as. */
export function noteOutsideRequest(at: number): number {
  const now = Date.now();
  const moment = Math.min(at, now);
  if (newest > now || moment >= newest) newest = moment;
  return moment;
}

/** The moment of the newest request from outside, when it was made after `at`. */
export function overtakenBy(at: number): number | null {
  return newest > at && newest <= Date.now() ? newest : null;
}

/** Whether a request from outside made after `at` was noted. */
export const isOvertaken = (at: number): boolean => overtakenBy(at) !== null;

/** Sets a terminal command or a link aside until the click made at `by`, which beat it,
 *  has ended: `release` runs only if that click opened nothing, which it may have done
 *  already. Replaces the one set aside before. */
export function setAside(
  by: number,
  release: (click: SpentClick) => void,
): void {
  aside = { by, release };
  releaseAside();
}

/** Reports a click that opened nothing. Only the terminal command or link it beat is
 *  released: a click refused much later must not bring back an old one. */
export function noteSpentClick(click: SpentClick): void {
  spent = click;
  releaseAside();
}

/** Drops the last click reported spent, for one about to claim its place: two clicks can
 *  count as made at the same moment, and the first one's end is not the second one's. */
export function clearSpentClick(): void {
  spent = null;
}

function releaseAside() {
  if (aside === null || spent === null || aside.by !== spent.at) return;
  const { release } = aside;
  aside = null;
  release(spent);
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

/** Notes the launch hook's take chain, for {@link launchTakesAnswered}. */
export function trackLaunchTakes(takes: Promise<void>): void {
  launchTakes = takes;
}

/** Resolves once no launch take is in flight, those tracked during the wait included. */
export async function launchTakesAnswered(): Promise<void> {
  let answered: Promise<void>;
  do {
    answered = launchTakes;
    await answered;
  } while (answered !== launchTakes);
}

/** Resolves once nothing from outside is still being taken. Launch takes last: each ends
 *  by waiting for the click takes, but not the other way round. A launch take starts its
 *  landings without waiting for them, so a landing may wait here for that very take. */
export async function outsideTakesAnswered(): Promise<void> {
  await clickTakesAnswered();
  await launchTakesAnswered();
}
