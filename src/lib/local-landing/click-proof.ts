/**
 * The click-time half of an open: evidence the cached reads behind a row or
 * card may no longer match, re-read inside the open's one deadline. A cached
 * cannot-land verdict is re-read before it sends the open to the browser, and
 * an upstream-side landing must find the lens its view will read the number
 * under. Nothing navigates on an unknown: it answers the browser, except a
 * moved landing whose lens doesn't hold in time, which lands in the proven
 * checkout when that checkout's own lens holds.
 */
import type { QueryClient } from "@tanstack/react-query";
import { forgeStatusOptions, remotesOptions } from "@/lib/git/queries";
import type { ForgeStatus, RepoOrigin } from "@/lib/git/types";
import { sameOpenCheckout } from "@/lib/git/worktree-default-path";
import { lensFromReads } from "@/lib/repo-lens/queries";
import { LOCAL_LANDING_BUDGET_MS, withDeadline } from "./deadline";
import type { LocalLandingTarget, LocalMatch } from "./match";
import { type OpenKind, openKind } from "./open-kind";
import { remoteIdentityOptions } from "./remote-identity";
import {
  type LocalLanding,
  type LocalLandingOptions,
  resolveLocalLanding,
} from "./resolve";

/** A click-time kind, and the fork clone whose own fresh answer decided it. */
export interface FreshKind {
  kind: OpenKind;
  /** The fork clone a fresh `upstream` read landed; null when none did (an
   *  origin-side match, or a "local" that rests on a read with no answer). */
  landed: LocalMatch | null;
}

/** The kind over fresh `upstream` reads of every fork-clone match: uncached, so
 *  a remote added since the row's read counts. A read that fails or misses the
 *  deadline is no answer, which `openKind` leaves to the open's proof. The first
 *  answer that lands its own fork clone decides "local" at once and names that
 *  clone, which the open then proves first, so one stalled read ahead of it in
 *  recents order can't spend a landable open's budget; any other kind, one
 *  resting on a read with no answer included, waits on every read. Async so
 *  that every throw is a rejection. */
export async function freshOpenKind(
  queryClient: QueryClient,
  target: LocalLandingTarget,
  matches: readonly LocalMatch[],
  deadline: number,
): Promise<FreshKind> {
  const forks = matches.filter((m) => m.side === "upstream");
  const fresh = new Map<string, RepoOrigin | undefined>();
  const whole = (): FreshKind => ({
    kind: openKind(target, matches, (path) => fresh.get(path)),
    landed: null,
  });
  if (forks.length === 0) return whole();
  return new Promise<FreshKind>((resolve, reject) => {
    let left = forks.length;
    for (const fork of forks) {
      const path = fork.recent.path;
      withDeadline<RepoOrigin | undefined>(
        queryClient.fetchQuery({
          ...remoteIdentityOptions(path, "upstream"),
          staleTime: 0,
        }),
        deadline,
        undefined,
      )
        .then((answer) => {
          fresh.set(path, answer);
          left -= 1;
          if (
            answer !== undefined &&
            openKind(target, [fork], () => answer) === "local"
          ) {
            resolve({ kind: "local", landed: fork });
          } else if (left === 0) {
            resolve(whole());
          }
        })
        // An answer of an unexpected shape rejects rather than leave the open
        // waiting on a promise nothing settles.
        .catch(reject);
    }
  });
}

/** A checkout's lens inputs, started once and read at any later point of the
 *  open; neither rejects (a failure is no answer). */
interface LensReads {
  forge: Promise<ForgeStatus | undefined>;
  remotes: Promise<string[] | undefined>;
}

/** Starts `path`'s lens inputs. Forge status is the cached answer at any age,
 *  else a fetch: the view opens from that same entry, though its own refetch
 *  of a stale one can still flip the landed view to origin (a sign-out since
 *  the cached read). Remotes are re-read, since a remote removed since the
 *  cached read shuts the gate. Nothing spawns once the deadline has passed. */
function startLensReads(
  queryClient: QueryClient,
  path: string,
  deadline: number,
): LensReads {
  const forgeOptions = forgeStatusOptions(path);
  const cached = queryClient.getQueryData(forgeOptions.queryKey);
  const late = Date.now() >= deadline;
  const forge =
    cached !== undefined
      ? Promise.resolve(cached)
      : late
        ? Promise.resolve(undefined)
        : queryClient.fetchQuery(forgeOptions).catch(() => undefined);
  const remotes = late
    ? Promise.resolve(undefined)
    : queryClient
        .fetchQuery({ ...remotesOptions(path), staleTime: 0 })
        .catch(() => undefined);
  return { forge, remotes };
}

/** Whether the checkout behind `reads` will open under the upstream lens: the
 *  gate its view applies (`lensFromReads`). Each input races a timer set for
 *  what is left of `deadline` (`withDeadline`), and whichever settles first
 *  wins: a read that settles after the deadline but before the timer's callback
 *  runs still counts, an already-settled one included. A failed or losing input
 *  gates the lens shut, and the view would then read the number on the fork. */
async function lensHolds(reads: LensReads, deadline: number): Promise<boolean> {
  const [forge, remotes] = await Promise.all([
    withDeadline(reads.forge, deadline, undefined),
    withDeadline(reads.remotes, deadline, undefined),
  ]);
  return lensFromReads(forge, remotes, "upstream").lens === "upstream";
}

export interface ClickOpenOptions
  extends Omit<LocalLandingOptions, "deadline" | "onLandingPath"> {
  /** The open's kind came from a cached cannot-land verdict: re-read it first. */
  recheck: boolean;
  /** The path the caller will navigate to for a landing at `path`: the lens is
   *  keyed on the store's own spelling of the open checkout. */
  navPath: (path: string) => string;
  /** What the whole open may spend; `LOCAL_LANDING_BUDGET_MS` when unset. */
  budgetMs?: number;
}

/**
 * `resolveLocalLanding` behind the click-time re-reads, all under one deadline.
 * An upstream-side landing's lens inputs run beside the resolver: each
 * fork clone's from the click, a checkout the open may move to from the moment
 * it validated. A move whose lens isn't shown in time lands in the proven
 * checkout when that one's lens holds; nothing navigates on an unproven lens.
 * Never rejects.
 */
export async function resolveAtClick(
  queryClient: QueryClient,
  target: LocalLandingTarget,
  candidates: readonly LocalMatch[],
  opts: ClickOpenOptions,
): Promise<LocalLanding> {
  const deadline = Date.now() + (opts.budgetMs ?? LOCAL_LANDING_BUDGET_MS);
  const { superseded } = opts;
  const started = new Map<string, LensReads>();
  const readLens = (path: string): LensReads => {
    const nav = opts.navPath(path);
    let reads = started.get(nav);
    if (reads === undefined) {
      reads = startLensReads(queryClient, nav, deadline);
      started.set(nav, reads);
    }
    return reads;
  };
  // Only a GitHub target lands on the upstream side (the resolver's proof).
  if (target.provider === "github") {
    for (const m of candidates)
      if (m.side === "upstream") readLens(m.recent.path);
  }
  let order = candidates;
  if (opts.recheck) {
    const fresh = await freshOpenKind(
      queryClient,
      target,
      candidates,
      deadline,
    ).catch(() => null);
    if (superseded()) return { kind: "superseded" };
    if (fresh?.kind !== "local") return { kind: "browser", reason: "unproven" };
    // The resolver proves in list order, so the clone whose fresh read landed
    // goes first; the rest keep recents order.
    const landed = fresh.landed;
    if (landed !== null) {
      order = [landed, ...candidates.filter((m) => m !== landed)];
    }
  }
  // Set by the resolver before any worktree leg runs.
  const proof: { match: LocalMatch | null } = { match: null };
  const landing = await resolveLocalLanding(target, order, {
    preferWorktree: opts.preferWorktree,
    openPath: opts.openPath,
    superseded,
    deadline,
    onProven: (match) => {
      proof.match = match;
      opts.onProven?.(match);
    },
    onLandingPath: (path) => {
      if (proof.match?.side === "upstream") readLens(path);
    },
  });
  if (landing.kind !== "local" || landing.side !== "upstream") return landing;
  const holds = await lensHolds(readLens(landing.path), deadline);
  if (superseded()) return { kind: "superseded" };
  if (holds) return landing;
  // The resolver hands back the proven checkout itself unless it moved.
  const from = proof.match;
  if (from === null || sameOpenCheckout(from.recent.path, landing.path)) {
    return { kind: "browser", reason: "unproven" };
  }
  const fallback = await lensHolds(readLens(from.recent.path), deadline);
  if (superseded()) return { kind: "superseded" };
  return fallback
    ? {
        kind: "local",
        path: from.recent.path,
        name: from.recent.name,
        side: "upstream",
      }
    : { kind: "browser", reason: "unproven" };
}
