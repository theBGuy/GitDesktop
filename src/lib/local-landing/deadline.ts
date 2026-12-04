/**
 * The open's one budget and the bounded wait every leg of it spends from, shared
 * by the resolver and the click-time re-reads so both draw on one deadline.
 */

/** One budget for the whole resolve, the first folder check included. Opening
 *  must stay a keypress-fast action and any leg can block for seconds (a stalled
 *  network mount, a slow forge), so legs that spend the budget leave nothing for
 *  later ones, which fall back to the safe landing. */
export const LOCAL_LANDING_BUDGET_MS = 1500;

/** Resolves `work` against what's left of `deadline`, answering `fallback` on
 *  both rejection and expiry: the caller treats slow and broken alike. */
export function withDeadline<T>(
  work: Promise<T>,
  deadline: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.catch(() => fallback),
    new Promise<T>((resolve) => {
      timer = setTimeout(
        () => resolve(fallback),
        Math.max(0, deadline - Date.now()),
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
