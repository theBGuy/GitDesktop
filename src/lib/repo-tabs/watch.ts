import { normPath } from "@/lib/git/path";

/** How many hidden tabs get a background watcher, in strip order. */
export const HIDDEN_TAB_WATCH_CAP = 8;
/** A watched tab's changed-file count re-reads this often. */
export const HIDDEN_TAB_COUNT_POLL_MS = 30_000;
/** A watched tab's run list polls at this fixed rate, whatever its run state. */
export const HIDDEN_TAB_CI_POLL_MS = 45_000;
/** How long a watcher's PR poll covers its repository for background sync: two
 *  60 s poll intervals plus slack, so one late poll never hands the repository
 *  back while a later one is still due. */
export const WATCH_COVER_MS = 130_000;
/** At most one new watcher starts per this interval, so launch never starts
 *  every hidden tab's reads at once. */
export const WATCH_START_STAGGER_MS = 1_000;
/** A watched tab's folder identity re-reads this often, page hidden or not; the
 *  re-reads hit the identity memo, so git is still asked once per memo window. */
export const WATCH_IDENTITY_RECHECK_MS = 60_000;

/** The tabs watched in the background: every tab but `currentIdentity`'s, in list
 *  order, cut at HIDDEN_TAB_WATCH_CAP. Identities compare under normPath. */
export function watchedTabs<T extends { identity: string }>(
  tabs: readonly T[],
  currentIdentity: string | null,
): T[] {
  const current = currentIdentity === null ? null : normPath(currentIdentity);
  return tabs
    .filter((tab) => normPath(tab.identity) !== current)
    .slice(0, HIDDEN_TAB_WATCH_CAP);
}

/** The rule flags a watcher's own automation lookup found. */
export interface WatchRules {
  prSync: boolean;
  prOpen: boolean;
}

// Memory only: coverage is proof that a poll ran in this process, so a restart
// rightly starts with none and background sync polls until a watcher answers.
const polls = new Map<string, { polledAt: number; rules: WatchRules }>();

/** A mounted watcher's PR poll answered at `polledAt` (epoch ms) under `rules`.
 *  Keyed by normPath(identity); keeps the newest poll and the rules sent with it.
 *  A note at an equal `polledAt` replaces the rules, so flags that resolve after
 *  the poll answered reach the registry at once. */
export function noteWatcherPoll(
  identity: string,
  polledAt: number,
  rules: WatchRules,
): void {
  const key = normPath(identity);
  const prior = polls.get(key);
  if (prior !== undefined && prior.polledAt > polledAt) return;
  polls.set(key, {
    polledAt,
    rules: { prSync: rules.prSync, prOpen: rules.prOpen },
  });
}

/** Keyed by normPath(identity). */
export function dropWatcher(identity: string): void {
  polls.delete(normPath(identity));
}

/** The rules of a watcher whose PR poll for `identity` answered within WATCH_COVER_MS
 *  of `now`, else null. Keyed by normPath(identity). */
export function watcherCovers(
  identity: string,
  now: number,
): WatchRules | null {
  const poll = polls.get(normPath(identity));
  if (poll === undefined || now - poll.polledAt > WATCH_COVER_MS) return null;
  return { prSync: poll.rules.prSync, prOpen: poll.rules.prOpen };
}

export function __resetWatchForTests(): void {
  polls.clear();
}
