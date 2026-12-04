/**
 * What an issue or pull request row or card may promise before it is opened:
 * a local landing, a clone offer, the browser, or the browser for a reason the
 * fork clone's own upstream remote already shows. Pure: no React, no IPC. The
 * row, its menu, the open and the board's classification all call it, so no
 * affordance promises a destination the open refuses on these axes.
 */
import type { RepoOrigin } from "@/lib/git/types";
import type { LocalLandingTarget, LocalMatch } from "./match";

export type OpenKind =
  | "local"
  | "clone"
  | "browser"
  | "missing-upstream"
  | "upstream-elsewhere"
  | "fork-unsupported";

/** A fork clone of the target's repository that is known not to land. */
export type CannotLand = Extract<
  OpenKind,
  "missing-upstream" | "upstream-elsewhere" | "fork-unsupported"
>;

/** Why a fork clone can't open the item, one spelling for rows and cards. */
export const CANNOT_LAND_REASON: Record<CannotLand, string> = {
  "missing-upstream": "add an upstream remote to open it here",
  "upstream-elsewhere":
    "your fork clone's upstream remote points at another repository",
  "fork-unsupported": "a fork clone can open its parent's items only on GitHub",
};

export function isCannotLand(kind: OpenKind): kind is CannotLand {
  return Object.hasOwn(CANNOT_LAND_REASON, kind);
}

/**
 * The kind for a target over its `openableMatches`. An origin-side match is
 * local; fork clones land only on GitHub, whose Upstream view is the only one
 * there is. A fork clone counts as landable until its `upstream` read answers
 * otherwise (`upstreamOf` undefined = no answer yet, pending or failed), so a
 * missing-upstream or upstream-elsewhere line renders only from a read that
 * said so, while fork-unsupported comes from the provider alone; the open's
 * proof decides the rest.
 */
export function openKind(
  target: Pick<
    LocalLandingTarget,
    "provider" | "host" | "authority" | "repoFullName" | "isPullRequest"
  >,
  matches: readonly LocalMatch[],
  upstreamOf: (path: string) => RepoOrigin | undefined,
): OpenKind {
  if (matches.length === 0) return target.isPullRequest ? "clone" : "browser";
  if (matches.some((m) => m.side === "origin")) return "local";
  if (target.provider !== "github") return "fork-unsupported";
  let missing = 0;
  for (const match of matches) {
    const upstream = upstreamOf(match.recent.path);
    if (upstream === undefined) return "local";
    if (
      upstream.host === "" &&
      upstream.authority === "" &&
      upstream.path === ""
    ) {
      missing += 1;
    } else if (
      upstream.path.toLowerCase() === target.repoFullName.toLowerCase() &&
      upstream.host.toLowerCase() === target.host.toLowerCase() &&
      // Two ports are two instances. An unknown target authority claims
      // nothing here: the open's proof refuses it.
      (target.authority === null ||
        upstream.authority.toLowerCase() === target.authority)
    ) {
      return "local";
    }
  }
  return missing === matches.length ? "missing-upstream" : "upstream-elsewhere";
}
