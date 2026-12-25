import type { PrNoun } from "../pulls/pr-state";
import type { BranchHead, ForgeProvider, RemoteLens } from "./types";

/** Which engine runs a PR checkout: the gh CLI, or the app's own git engine. */
export type CheckoutRoute = "gh" | "native";

export type CheckoutFlavor = "plain" | "worktree";

/** The gh release that grew `pr checkout --worktree`. */
const WORKTREE_FLOOR: readonly [bigint, bigint, bigint] = [
  BigInt(2),
  BigInt(98),
  BigInt(0),
];

/** The largest value the backend's `u64` part parse accepts. */
const U64_MAX = BigInt("18446744073709551615");

/** Mirrors the backend's `gh_version_triple`: each part reads its leading ASCII
 *  digits as a `u64`, missing minor/patch read 0, and a part with no leading
 *  digit (the empty string included) or one past `u64::MAX` makes the whole
 *  version unparseable. BigInt, so no part is rounded on the way. */
function versionTriple(version: string): [bigint, bigint, bigint] | null {
  const parts = version.split(".");
  const read = (part: string | undefined): bigint | null => {
    if (part === undefined) return BigInt(0);
    const digits = /^[0-9]+/.exec(part)?.[0];
    if (digits === undefined) return null;
    const value = BigInt(digits);
    return value > U64_MAX ? null : value;
  };
  const major = read(parts[0]);
  const minor = read(parts[1]);
  const patch = read(parts[2]);
  if (major === null || minor === null || patch === null) return null;
  return [major, minor, patch];
}

function atLeastFloor(version: string): boolean {
  const v = versionTriple(version);
  if (v === null) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i] !== WORKTREE_FLOOR[i]) return v[i] > WORKTREE_FLOOR[i];
  }
  return true;
}

/** The plain checkout stays on gh wherever GitHub is (or may be) the host: the
 *  native engine sets up tracking only for a proven same-repo PR, while gh also
 *  tracks a fork's head. The worktree flavor takes gh only on GitHub with a
 *  known gh at the floor; an unknown provider goes native, which re-detects the
 *  provider itself. `ghVersion` is the cached gh-accounts answer, undefined when
 *  nothing is cached. */
export function checkoutRoute(
  flavor: CheckoutFlavor,
  provider: ForgeProvider | null | undefined,
  ghVersion: string | undefined,
): CheckoutRoute {
  if (provider === "gitlab" || provider === "bitbucket") return "native";
  if (flavor === "plain") return "gh";
  if (provider !== "github" || ghVersion === undefined) return "native";
  return atLeastFloor(ghVersion) ? "gh" : "native";
}

export interface PrBranchFacts {
  provider: ForgeProvider | null | undefined;
  headRefName: string;
  /** The PR repository's default branch, which gh's fork naming keys on; null
   *  when unknown. */
  defaultBranchName: string | null;
  crossRepository: boolean | null | undefined;
  headRepositoryOwner: string | null | undefined;
}

/** The local branch the backend names a PR's worktree checkout, or null when no
 *  local branch can be trusted as the PR's. Only `crossRepository === true` is
 *  evidence of a fork; a non-fork shape earns the bare head only with a known
 *  owner, except on GitLab, whose owner is never set and whose cross flag is
 *  computed from project ids. */
export function prLocalBranch(
  pr: Omit<PrBranchFacts, "defaultBranchName">,
): string | null {
  const owner = pr.headRepositoryOwner?.trim() || null;
  if (pr.crossRepository === true)
    return owner === null ? null : `${owner}/${pr.headRefName}`;
  if (owner !== null || pr.provider === "gitlab") return pr.headRefName;
  return null;
}

/** Whether gh may name a fork's plain checkout bare: it owner-prefixes a fork
 *  head named like the default branch, so an unknown default can't rule it out. */
function forkHeadMayBeBare(pr: PrBranchFacts): boolean {
  return (
    pr.defaultBranchName !== null && pr.headRefName !== pr.defaultBranchName
  );
}

/** The branch the PLAIN checkout leaves checked out, or null when the frontend
 *  can't know it: gh names it by the bare head (a fork's only while
 *  `forkHeadMayBeBare`), the native engine as `prLocalBranch` does. */
export function plainCheckoutBranch(pr: PrBranchFacts): string | null {
  if (checkoutRoute("plain", pr.provider, undefined) !== "gh")
    return prLocalBranch(pr);
  return pr.crossRepository === true && !forkHeadMayBeBare(pr)
    ? null
    : pr.headRefName;
}

/** Every local branch name that reads as this PR checked out. A fork also
 *  matches its bare head where the plain checkout runs on gh, since gh names a
 *  fork's branch bare; the native engine names it `owner/head`. Not when the
 *  head may be the default branch's name (equal to it, or the default unknown):
 *  gh prefixes that one too, so the bare name may be the user's own branch. */
export function checkedOutNames(pr: PrBranchFacts): ReadonlySet<string> {
  const local = prLocalBranch(pr);
  if (local === null) return new Set();
  const names = new Set([local]);
  if (
    local !== pr.headRefName &&
    forkHeadMayBeBare(pr) &&
    checkoutRoute("plain", pr.provider, undefined) === "gh"
  )
    names.add(pr.headRefName);
  return names;
}

export interface PrCheckoutFacts extends PrBranchFacts {
  /** The remote the PR was read through. */
  lens: RemoteLens;
  /** Who owns `origin`, asked only through the upstream lens; null when unknown. */
  originOwner: string | null;
}

/** The current branch as the status reads it; null or undefined for no answer. */
type CurrentBranch =
  | Pick<BranchHead, "name" | "upstream" | "upstreamRemote" | "upstreamBranch">
  | null
  | undefined;

/** Whether the PR's head is known not to live on `origin`. Through upstream, a
 *  cross-repository head may be the user's own fork's, which is origin, so there it
 *  takes two known owners that differ. Origin's owner can still arrive, so without it
 *  the answer is "unknown"; a head owner the forge doesn't name never will, and
 *  holding on it would lock a GitLab fork's own author out, so that reads as false. */
function headIsOffOrigin(pr: PrCheckoutFacts): boolean | "unknown" {
  if (pr.lens === "origin") return pr.crossRepository === true;
  if (pr.crossRepository !== true) return pr.crossRepository === false;
  const owner = pr.headRepositoryOwner?.trim().toLowerCase();
  const origin = pr.originOwner?.toLowerCase();
  if (!owner) return false;
  return origin ? owner !== origin : "unknown";
}

/** Whose a branch is that reads as the PR's by its name: the user's own when the
 *  head isn't on origin yet the branch tracks its own name there, which no checkout
 *  of a fork sets up; "unknown" when it may be theirs and we don't know where the head
 *  lives or which remote the upstream is on. Another branch on origin proves nothing:
 *  `git switch -c feat origin/main` tracks `main`. No upstream counts as the PR's too,
 *  since gh's checkout of a fork's URL or `refs/pull/N/head` reads that way (measured,
 *  git 2.51.1). */
function branchOwner(
  pr: PrCheckoutFacts,
  branch: NonNullable<CurrentBranch>,
): "pr" | "user" | "unknown" {
  const offOrigin = headIsOffOrigin(pr);
  if (offOrigin === false) return "pr";
  if (branch.upstreamRemote === null)
    return branch.upstream === null ? "pr" : "unknown";
  if (
    branch.upstreamRemote !== "origin" ||
    branch.upstreamBranch !== branch.name
  )
    return "pr";
  return offOrigin === "unknown" ? "unknown" : "user";
}

/** Whether the current branch is this PR checked out, and not the user's own
 *  branch of the same name. It can't tell a branch of the user's that was never
 *  pushed, that tracks another remote, or that tracks a branch of another name on
 *  origin, from the PR's: all three answer true. An "unknown" owner answers false. */
export function prIsCheckedOut(
  pr: PrCheckoutFacts,
  branch: CurrentBranch,
): boolean {
  return (
    !!branch?.name &&
    checkedOutNames(pr).has(branch.name) &&
    branchOwner(pr, branch) === "pr"
  );
}

/** Why a review suggestion can't go into the current branch, or null when it can.
 *  The bare head name counts beside `checkedOutNames`, which knows no name for a
 *  fork without a known owner. The worktree is named only where its checkout is
 *  offered and makes a branch of another name than the one checked out here. On
 *  another branch it names what the plain checkout makes of a fork, or the PR itself
 *  where that isn't known; without a local name for the fork, the bare head. */
export function suggestionBranchHold(
  pr: PrCheckoutFacts,
  branch: CurrentBranch,
  { noun, worktreeOffered }: { noun: PrNoun; worktreeOffered: boolean },
): string | null {
  const name = branch?.name;
  const local = prLocalBranch(pr);
  if (!name || (name !== pr.headRefName && !checkedOutNames(pr).has(name))) {
    const target =
      pr.crossRepository === true && local !== null
        ? (plainCheckoutBranch(pr) ?? `the ${noun}`)
        : pr.headRefName;
    return `Check out ${target} to apply.`;
  }
  const owner = branchOwner(pr, branch);
  if (owner === "pr") return null;
  const why =
    owner === "user"
      ? `Your branch ${name} isn't this ${noun}'s.`
      : `Couldn't check whether your branch ${name} is this ${noun}'s.`;
  return worktreeOffered && local !== null && local !== name
    ? `${why} Check out the ${noun} in a worktree to apply.`
    : why;
}
