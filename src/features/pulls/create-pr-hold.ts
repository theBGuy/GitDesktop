import {
  type ForgeProbe,
  forgeFeatureReady,
  forgeProbeReason,
} from "@/lib/git/queries";
import type { ForgeStatus } from "@/lib/git/types";

export type ForgeCreateHoldKind =
  | "noRemote"
  | "checking"
  | "unreachable"
  | "signedOut"
  | "notInstalled"
  | "notConnected";

/** Why a forge pull request can't be created here now, or null when it can.
 *  `kind` follows the sentence, never the status behind it: a status that names
 *  no other forge reads "notConnected" even where gh is missing or signed out. */
export function forgeCreateHold({
  status,
  probe,
  noRemote,
  prNoun,
}: {
  status: ForgeStatus | undefined;
  /** `forgeProbeState` of the same read as `status`. */
  probe: ForgeProbe | null;
  /** Only a remotes read that answered empty; pending or failed is false. */
  noRemote: boolean;
  /** The shown provider's noun: with no status yet, `status` can't name one. */
  prNoun: string;
}): { kind: ForgeCreateHoldKind; reason: string } | null {
  if (forgeFeatureReady(status, "mrCreate") && !noRemote) return null;
  // A repository with no remote can have no forge, so it outranks the probe.
  if (noRemote)
    return {
      kind: "noRemote",
      reason:
        "Add a GitHub, GitLab, or Bitbucket remote to open a pull request here.",
    };
  if (probe !== null)
    return {
      kind: probe,
      reason: forgeProbeReason(probe, `open a ${prNoun}`),
    };
  if (status?.provider === "gitlab")
    return status.installed
      ? {
          kind: "signedOut",
          reason:
            "Sign in to GitLab (glab auth login) to work with merge requests here.",
        }
      : {
          kind: "notInstalled",
          reason:
            "Install the GitLab CLI (glab) to work with merge requests here.",
        };
  if (status?.provider === "bitbucket")
    return {
      kind: "notConnected",
      reason:
        "Connect your Bitbucket account in Settings → Accounts to create pull requests here.",
    };
  return {
    kind: "notConnected",
    reason: "Connect this repository to GitHub to open a pull request here.",
  };
}
