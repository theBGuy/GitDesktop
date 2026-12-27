import type { PrNoun } from "../pulls/pr-state";
import type {
  BranchHead,
  ForgeProvider,
  PrCheckoutPlan,
  RemoteLens,
} from "./types";

/** Which engine runs a PR's worktree checkout: the gh CLI, or the app's own git
 *  engine. The plain checkout always runs on the app's. */
export type CheckoutRoute = "gh" | "native";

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

/** The worktree checkout takes gh only on GitHub with a known gh at the floor; an
 *  unknown provider goes native, which re-detects the provider itself. `ghVersion`
 *  is the cached gh-accounts answer, undefined when nothing is cached. */
export function checkoutRoute(
  provider: ForgeProvider | null | undefined,
  ghVersion: string | undefined,
): CheckoutRoute {
  if (provider !== "github" || ghVersion === undefined) return "native";
  return atLeastFloor(ghVersion) ? "gh" : "native";
}

/** What the header and Apply know of `pr_checkout_plan`'s answer. */
export type CheckoutPlanRead =
  | { state: "answered"; plan: PrCheckoutPlan }
  | { state: "pending" }
  | { state: "failed" };

/** Holds Checkout and Apply until the plan has answered. */
export const CHECKING_BRANCH_REASON = "Checking which branch is checked out…";

/** The current branch as the status reads it; undefined before it answers. */
type CurrentBranch =
  | Pick<BranchHead, "name" | "upstream" | "upstreamRemote" | "upstreamBranch">
  | undefined;

/** Whether the plan describes the branch the status names. The two are separate reads,
 *  so through a switch one can answer for the branch before it. */
export const planIsFor = (
  plan: PrCheckoutPlan,
  branch: Pick<BranchHead, "name">,
): boolean => plan.current === branch.name;

/** The plan as the page may use it: an answer for another branch than the status names
 *  is no answer yet. */
export function checkoutPlanRead(
  plan: PrCheckoutPlan | undefined,
  failed: boolean,
  branch: Pick<BranchHead, "name"> | undefined,
): CheckoutPlanRead {
  if (plan !== undefined && branch !== undefined && planIsFor(plan, branch))
    return { state: "answered", plan };
  return { state: failed ? "failed" : "pending" };
}

/** Whose the branch with the head's name is when a fork's owner isn't known, as on
 *  every GitLab fork, where the plan names no branch. For Apply alone, or that fork's
 *  own author couldn't apply. Through upstream the fork can be `origin` itself, so only
 *  the origin lens reads a branch that tracks its own name there as the user's. */
function whoseForOwnerlessFork(
  lens: RemoteLens,
  branch: NonNullable<CurrentBranch>,
): "pr" | "user" | "unknown" {
  if (lens === "upstream") return "pr";
  if (!branch.upstreamRemote) return branch.upstream ? "unknown" : "pr";
  return branch.upstreamRemote === "origin" &&
    branch.upstreamBranch === branch.name
    ? "user"
    : "pr";
}

/** Why a review suggestion can't go into the current branch, or null when it can. The
 *  plan decides; Checkout is named only where it is offered and leads somewhere else. */
export function suggestionBranchHold(
  pr: {
    headRefName: string;
    crossRepository: boolean | null | undefined;
    headRepositoryOwner: string | null | undefined;
    lens: RemoteLens;
  },
  branch: CurrentBranch,
  read: CheckoutPlanRead,
  { noun, checkoutOffered }: { noun: PrNoun; checkoutOffered: boolean },
): string | null {
  const name = branch?.name;
  const isNot = `Your branch ${name} isn't this ${noun}'s.`;
  const unchecked = name
    ? `Couldn't check whether your branch ${name} is this ${noun}'s.`
    : "Couldn't check which branch is checked out.";
  const checkOut = (target: string | null) =>
    `Check out ${target ?? `the ${noun}`} to apply.`;
  if (
    branch &&
    pr.crossRepository === true &&
    !pr.headRepositoryOwner?.trim()
  ) {
    if (name !== pr.headRefName) return checkOut(null);
    const whose = whoseForOwnerlessFork(pr.lens, branch);
    if (whose === "pr") return null;
    return whose === "user" ? isNot : unchecked;
  }
  if (read.state === "pending") return CHECKING_BRANCH_REASON;
  if (read.state === "failed") return unchecked;
  const { checkedOut, currentIsNamedLikeIt, landsOn } = read.plan;
  if (checkedOut) return null;
  if (!name || !currentIsNamedLikeIt) return checkOut(landsOn);
  // Checkout refuses `<owner>/<head>` once it tracks its own name, which a branch
  // Checkout made does too after a publish, so whose it is isn't known.
  if (landsOn === null && name !== pr.headRefName) return unchecked;
  return checkoutOffered && landsOn !== null && landsOn !== name
    ? `${isNot} ${checkOut(landsOn)}`
    : isNot;
}
