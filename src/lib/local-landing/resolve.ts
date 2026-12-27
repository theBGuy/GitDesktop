/**
 * The async half of opening an issue, a pull request or a repository alone in a
 * local clone: prove which candidate checkout really is the target's repository,
 * then pick where to land in it (its main workspace or the checkout on screen,
 * or the worktree holding a PR's proven head branch). Every leg runs under ONE
 * budget, the first folder check included, and every unknown falls to the safe
 * answer: the browser, the main workspace, or the matched checkout.
 */
import { forgePrHeadRef, repoOriginPath, validateRepo } from "@/lib/git/api";
import type {
  ForgeProvider,
  PrHeadRef,
  RepoInfo,
  RepoOrigin,
} from "@/lib/git/types";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import { sameOpenCheckout } from "@/lib/git/worktree-default-path";
import { LOCAL_LANDING_BUDGET_MS, withDeadline } from "./deadline";
import {
  asForgeProvider,
  type LocalLandingTarget,
  type LocalMatch,
  type LocalMatchSide,
  type LocalRepoTarget,
  type LocalResolveTarget,
  type RemoteIdentity,
} from "./match";

export { LOCAL_LANDING_BUDGET_MS } from "./deadline";

export type LocalLanding =
  | { kind: "local"; path: string; name: string; side: LocalMatchSide }
  | { kind: "browser"; reason: "no-candidate" | "unproven" }
  | { kind: "browser"; reason: "stale"; path: string; error: unknown }
  | { kind: "superseded" };

export interface LocalLandingOptions {
  /** false = the main workspace even when a worktree holds the PR's head
   *  (My Work's Shift+Enter / shift-click / context menu). Ignored for issues. */
  preferWorktree: boolean;
  /** The checkout on screen. A worktree of the proven repository, it takes the
   *  main workspace's place, so an open doesn't move the user off it; any other
   *  path is ignored. */
  openPath?: string | null;
  /** The caller's own supersession test, read after every await. */
  superseded: () => boolean;
  /** The open's deadline when the caller's click-time reads already spend from
   *  it; a fresh budget otherwise. */
  deadline?: number;
  /** Told the candidate the proof settled on, before any worktree leg runs. */
  onProven?: (match: LocalMatch) => void;
  /** Told each checkout the open may move to (the main workspace, the one on
   *  screen, a worktree holding the PR's head) once it validated, in the
   *  spelling a landing there carries, so the caller can start that checkout's
   *  reads ahead of the answer. */
  onLandingPath?: (path: string) => void;
}

type Raced =
  { kind: "value" } | { kind: "error"; error: unknown } | { kind: "timeout" };

/** `withDeadline` for a leg that must tell a rejection (its error is the
 *  stale-path evidence) from an expiry (which is evidence of nothing). */
function raceDeadline(
  work: Promise<unknown>,
  deadline: number,
): Promise<Raced> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race<Raced>([
    work.then(
      () => ({ kind: "value" }),
      (error: unknown) => ({ kind: "error", error }),
    ),
    new Promise<Raced>((resolve) => {
      timer = setTimeout(
        () => resolve({ kind: "timeout" }),
        Math.max(0, deadline - Date.now()),
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * A checkout's navigation target, or null when it can't be validated in time.
 * `root` rather than the caller's path: git prints worktree paths with forward
 * slashes while validate_repo answers the canonical spelling, and every
 * repo-identity consumer compares that form as a plain string, so two spellings
 * of one checkout would read as two different repos.
 */
async function resolveTarget(
  path: string,
  deadline: number,
): Promise<{ path: string; name: string } | null> {
  // A spent budget would race git against a zero-length timeout and discard the
  // result — don't spawn the process at all.
  if (Date.now() >= deadline) return null;
  const info = await withDeadline<RepoInfo | null>(
    validateRepo(path),
    deadline,
    null,
  );
  return info ? { path: info.root, name: info.name } : null;
}

/** Whether what was read of a remote names the target's repository on the target's
 *  instance. Every axis must match: the key's host is a stored value a re-pointed
 *  remote leaves stale, two ports are two instances, and host plus authority both
 *  count so a drift between them opens the browser, never a wrong repo. Every
 *  unknown (no read, empty field, null authority) answers false. */
function namesTarget(
  { host, authority, repoFullName }: RemoteIdentity,
  remote: RepoOrigin | null,
): boolean {
  if (
    remote === null ||
    authority === null ||
    remote.host === "" ||
    remote.authority === "" ||
    remote.path === ""
  ) {
    return false;
  }
  return (
    remote.path.toLowerCase() === repoFullName.toLowerCase() &&
    remote.host.toLowerCase() === host.toLowerCase() &&
    remote.authority.toLowerCase() === authority
  );
}

/** {@link namesTarget} for an origin, whose `provider` counts too: it is the live
 *  verdict `providerAgrees` can't see. */
const originNames = (
  target: RemoteIdentity,
  origin: RepoOrigin | null,
): boolean =>
  namesTarget(target, origin) && origin?.provider === target.provider;

/** Whether `side` of the checkout at `repoPath` is still the target's repository,
 *  asked of git itself: right before a fetch or a checkout from it, a remembered
 *  address could be the one it had before. Whatever goes wrong answers false. */
export async function remoteStillNames(
  target: RemoteIdentity,
  repoPath: string,
  side: LocalMatchSide,
): Promise<boolean> {
  const names = side === "origin" ? originNames : namesTarget;
  try {
    return names(target, await repoOriginPath(repoPath, side, { fresh: true }));
  } catch {
    return false;
  }
}

/** What {@link remoteStillNames} compares with in a clone made for `target`: what its
 *  origin answers now. That one is the target's repository by construction, though Git's
 *  `insteadOf` can give its address another host. The target itself when that read fails or
 *  lacks a part. */
export async function clonedOrigin(
  target: RemoteIdentity,
  repoPath: string,
): Promise<RemoteIdentity> {
  try {
    const origin = await repoOriginPath(repoPath, "origin", { fresh: true });
    const provider = asForgeProvider(origin.provider);
    const authority = origin.authority.toLowerCase();
    if (!provider || !origin.host || !authority || !origin.path) return target;
    return {
      provider,
      host: origin.host,
      authority,
      repoFullName: origin.path,
    };
  } catch {
    return target;
  }
}

/** Whether `repoPath`'s origin is the target's repository, by {@link originNames}.
 *  A slow or failed read answers false. */
async function originMatches(
  target: LocalRepoTarget,
  repoPath: string,
  deadline: number,
): Promise<boolean> {
  const origin = await withDeadline<RepoOrigin | null>(
    repoOriginPath(repoPath),
    deadline,
    null,
  );
  return originNames(target, origin);
}

/** {@link originMatches} for a checkout the open made itself (a review clone):
 *  its origin is the item's repository, or the open takes the browser. Under
 *  the caller's `deadline` when its other reads spend from the same budget, a
 *  fresh budget otherwise. */
export function originProven(
  target: LocalRepoTarget,
  repoPath: string,
  deadline: number = Date.now() + LOCAL_LANDING_BUDGET_MS,
): Promise<boolean> {
  return originMatches(target, repoPath, deadline).catch(() => false);
}

/** Whether a fork clone at `repoPath` reaches the target as its parent: its
 *  `upstream` remote names the target's repository on the target's instance,
 *  and its origin sits on that same instance too, since upstream-lens reads
 *  ride origin's gh host. GitHub only: the Upstream view is a GitHub lens.
 *  Both reads share the deadline, and every unknown answers null. A proof
 *  answers the origin's path (the fork; empty when unread), the repository a
 *  PR head must live in for a local branch of this clone to be it. */
async function upstreamMatches(
  target: LocalRepoTarget,
  repoPath: string,
  deadline: number,
): Promise<string | null> {
  const authority = target.authority;
  if (target.provider !== "github" || authority === null) return null;
  const [origin, upstream] = await Promise.all([
    withDeadline<RepoOrigin | null>(repoOriginPath(repoPath), deadline, null),
    withDeadline<RepoOrigin | null>(
      repoOriginPath(repoPath, "upstream"),
      deadline,
      null,
    ),
  ]);
  if (origin === null || origin.host === "" || origin.authority === "")
    return null;
  const proved =
    origin.provider === "github" &&
    origin.host.toLowerCase() === target.host.toLowerCase() &&
    origin.authority.toLowerCase() === authority &&
    namesTarget(target, upstream);
  return proved ? origin.path : null;
}

/** A proven candidate and the repository its PR heads must live in for a local
 *  branch to be the PR's: the target on the origin side, the fork on the
 *  upstream side. */
interface ProvenMatch {
  match: LocalMatch;
  headRepo: string;
}

/**
 * The first candidate whose matched remote really is the target's repository,
 * else null. Both clones of an ambiguous key can be in recents, so one failed
 * proof says nothing about the rest. Sequential and bounded: an expiry mid-loop
 * stops proving, which the caller treats like any other unproven match, and so
 * does a retired open, which starts no further read. A proven candidate other
 * than `checked` (the one whose folder the caller already validated) must also
 * validate in time: a proof can come from the backend's remote-URL cache
 * without touching the folder. A failed check skips it; an expiry ends the loop.
 */
async function provenCandidate(
  target: LocalRepoTarget,
  candidates: readonly LocalMatch[],
  checked: LocalMatch | null,
  deadline: number,
  superseded: () => boolean,
): Promise<ProvenMatch | null> {
  for (const candidate of candidates) {
    if (superseded()) return null;
    // A spent budget would race git against a zero-length timeout and discard
    // the result — stop rather than spawn one per remaining candidate.
    if (Date.now() >= deadline) return null;
    const path = candidate.recent.path;
    let headRepo: string | null = null;
    if (candidate.side === "upstream") {
      headRepo = await upstreamMatches(target, path, deadline);
    } else if (await originMatches(target, path, deadline)) {
      headRepo = target.repoFullName;
    }
    if (headRepo === null) continue;
    const proven = { match: candidate, headRepo };
    if (candidate === checked) return proven;
    if (superseded()) return null;
    const folder = await raceDeadline(validateRepo(path), deadline);
    if (folder.kind === "timeout") return null;
    if (folder.kind === "value") return proven;
  }
  return null;
}

/**
 * The checkout an open lands in when no worktree holds a PR's head: the one on
 * screen when it is a worktree of this repo, else the main one. Null when that
 * is `repoPath` itself. A worktree opened through the folder picker lands in
 * recents like any other checkout, so a matched candidate can't be assumed to
 * be the main workspace.
 */
function homeCheckoutOf(
  worktrees: UserWorktree[],
  repoPath: string,
  openPath: string | null,
): string | null {
  // A folder that differs only in letter case is another checkout wherever the
  // file system tells them apart.
  const onScreen =
    openPath === null
      ? undefined
      : worktrees.find((w) => sameOpenCheckout(w.path, openPath));
  const home = onScreen ?? worktrees.find((w) => w.isMain);
  // Never compared as text: git spells worktree paths with forward slashes
  // where validate_repo hands back Windows separators.
  if (!home || sameOpenCheckout(home.path, repoPath)) return null;
  return home.path;
}

/**
 * The worktree whose checked-out branch is provably this PR's head, else null.
 * Every unknown (a slow or failed head-ref read, an unproven head, no branch
 * match) is a null. Candidates are not filtered against `repoPath`: a head
 * checked out in the matched checkout itself is still the proven answer, which
 * keeps the main-workspace preference from pulling the user off their branch.
 */
async function branchWorktreeOf(
  target: LocalLandingTarget,
  worktrees: UserWorktree[],
  repoPath: string,
  provider: ForgeProvider,
  proven: ProvenMatch,
  deadline: number,
): Promise<string | null> {
  const candidates = worktrees.filter((w) => w.branch !== "");
  if (candidates.length === 0 || proven.headRepo === "") return null;
  // A spent budget would race the forge CLI against a zero-length timeout and
  // discard the result — don't spawn the process at all.
  if (Date.now() >= deadline) return null;
  // A fork clone's origin numbers its own PRs: the parent's number is read
  // through the upstream lens.
  const head = await withDeadline<PrHeadRef | null>(
    proven.match.side === "upstream"
      ? forgePrHeadRef(provider, repoPath, target.number, "upstream")
      : forgePrHeadRef(provider, repoPath, target.number),
    deadline,
    null,
  );
  // Branch names repeat across forks: only a head living in the clone's own
  // origin repository proves a local branch IS the PR's.
  if (
    !head ||
    head.headRefName === "" ||
    head.headRepoFullName.toLowerCase() !== proven.headRepo.toLowerCase()
  ) {
    return null;
  }
  // Exact compare: git branch names are case-sensitive.
  return candidates.find((w) => w.branch === head.headRefName)?.path ?? null;
}

/** Never rejects. `candidates` is the caller's `openableMatches(...)` result,
 *  in the order to prove them: origin-side matches first, then fork clones,
 *  each in recents order, except that `resolveAtClick` moves the fork clone
 *  its re-read landed to the front. Callers re-read only a cannot-land
 *  verdict, which no origin-side match yields, so that move reorders fork
 *  clones alone. */
export async function resolveLocalLanding(
  target: LocalResolveTarget,
  candidates: readonly LocalMatch[],
  opts: LocalLandingOptions,
): Promise<LocalLanding> {
  // Callers `void` the open, so a throw (an IPC answer of an unexpected shape)
  // must land as the safe answer rather than an unhandled rejection.
  try {
    return await resolveLanding(target, candidates, opts);
  } catch {
    // A retired open must not come back as the browser; a throwing test of
    // the caller's own is no answer either way.
    try {
      if (opts.superseded()) return { kind: "superseded" };
    } catch {
      // Falls through to the safe answer.
    }
    return { kind: "browser", reason: "unproven" };
  }
}

async function resolveLanding(
  target: LocalResolveTarget,
  candidates: readonly LocalMatch[],
  opts: LocalLandingOptions,
): Promise<LocalLanding> {
  // Taken before the first IPC, so the folder check below spends the same
  // budget as every later leg.
  const deadline = opts.deadline ?? Date.now() + LOCAL_LANDING_BUDGET_MS;
  const { superseded } = opts;
  if (candidates.length === 0)
    return { kind: "browser", reason: "no-candidate" };
  // A budget the caller's earlier reads already spent leaves no time to use a
  // folder check's answer: start no new filesystem work.
  if (Date.now() >= deadline) return { kind: "browser", reason: "unproven" };
  // Recents outlive deleted and moved clones, so the first candidate's folder
  // is checked before anything is read from it. A timeout is no evidence of a
  // stale path, and it has spent the budget every later leg needs.
  const first = await raceDeadline(
    validateRepo(candidates[0].recent.path),
    deadline,
  );
  if (superseded()) return { kind: "superseded" };
  if (first.kind === "timeout") return { kind: "browser", reason: "unproven" };
  // A first candidate whose folder check errored ends a single-candidate open
  // and is left out of the proof otherwise: the backend can answer a path's
  // origin from its remote-URL cache without touching the folder, so a proof
  // of that path is no evidence the checkout still opens.
  if (first.kind === "error" && candidates.length === 1) {
    return {
      kind: "browser",
      reason: "stale",
      path: candidates[0].recent.path,
      error: first.error,
    };
  }
  // Which candidate really is the target's is settled first in the budget,
  // ahead of the optional worktree legs, which may spend the rest of it.
  const found = await provenCandidate(
    target,
    first.kind === "error" ? candidates.slice(1) : candidates,
    first.kind === "error" ? null : candidates[0],
    deadline,
    superseded,
  );
  if (superseded()) return { kind: "superseded" };
  if (!found) return { kind: "browser", reason: "unproven" };
  opts.onProven?.(found.match);
  const proven = found.match.recent;
  const side = found.match.side;
  // Listed once and shared by both preferences. Never pruned: an open must not
  // mutate another repository's worktree records.
  const worktrees = await withDeadline(
    listUserWorktrees(proven.path, { prune: false }),
    deadline,
    [],
  );
  if (superseded()) return { kind: "superseded" };
  const homePath = homeCheckoutOf(
    worktrees,
    proven.path,
    opts.openPath ?? null,
  );
  // Proving a head matters only when a branch-bearing checkout sits somewhere
  // other than the fallback; otherwise every outcome is the path already held.
  const fallbackPath = homePath ?? proven.path;
  const lookupCanMove = worktrees.some(
    (w) => w.branch !== "" && !sameOpenCheckout(w.path, fallbackPath),
  );
  // A move off the proven checkout (to any other worktree) lands only where
  // the same side's proof holds too: a linked worktree can carry its own
  // remotes config. On a Mac another letter case counts as another checkout,
  // since a volume can tell the two apart.
  // On the upstream side the move's origin must also be the proven head
  // repository, the fork a local branch of this clone pushes to; an unread one
  // (empty) names no fork, so it proves no move.
  const moveHolds = async (path: string): Promise<boolean> => {
    if (side !== "upstream") return originMatches(target, path, deadline);
    if (found.headRepo === "") return false;
    const moved = await upstreamMatches(target, path, deadline);
    return moved?.toLowerCase() === found.headRepo.toLowerCase();
  };
  type Landing = { path: string; name: string; holds: Promise<boolean> };
  // A move's proof starts once its checkout validates, beside any later leg,
  // so the home checkout's proof doesn't wait behind the head-ref read;
  // only the selected move's proof is awaited. Awaited at the end unless the
  // open retires first; the `catch` only marks a rejection handled in the
  // meantime.
  const moveTo = (to: { path: string; name: string }): Landing => {
    if (sameOpenCheckout(to.path, proven.path)) {
      return { ...to, holds: Promise.resolve(true) };
    }
    const holds = moveHolds(to.path);
    holds.catch(() => undefined);
    return { ...to, holds };
  };
  let landing: Landing | null = null;
  if (homePath) {
    const home = await resolveTarget(homePath, deadline);
    if (superseded()) return { kind: "superseded" };
    if (home) {
      landing = moveTo(home);
      opts.onLandingPath?.(home.path);
    }
  }
  if (lookupCanMove && target.isPullRequest && opts.preferWorktree) {
    // `providerAgrees` already dropped candidates whose stored provider
    // contradicts the target; the fallback covers unclassified ones.
    const branch = await branchWorktreeOf(
      target,
      worktrees,
      proven.path,
      asForgeProvider(proven.provider) ?? target.provider,
      found,
      deadline,
    );
    if (superseded()) return { kind: "superseded" };
    if (branch && sameOpenCheckout(branch, proven.path)) {
      // The proven head is the matched checkout itself: stay on the user's own
      // branch rather than moving them to the home checkout.
      landing = null;
    } else if (branch) {
      const branchTarget = await resolveTarget(branch, deadline);
      if (superseded()) return { kind: "superseded" };
      // A branch that won't validate keeps whatever landing is already held.
      if (branchTarget) {
        // The head in the home checkout reuses the proof already running.
        landing =
          landing && sameOpenCheckout(landing.path, branchTarget.path)
            ? { ...branchTarget, holds: landing.holds }
            : moveTo(branchTarget);
        opts.onLandingPath?.(branchTarget.path);
      }
    }
  }
  // A failed or late proof keeps the proven checkout.
  if (landing && !sameOpenCheckout(landing.path, proven.path)) {
    const holds = await landing.holds;
    if (superseded()) return { kind: "superseded" };
    if (!holds) landing = null;
  }
  return landing
    ? { kind: "local", path: landing.path, name: landing.name, side }
    : { kind: "local", path: proven.path, name: proven.name, side };
}
