import type { ChangeKind, CommitRange } from "@/lib/git/types";

/** Several commits that come to one diff. */
export type RangeDiff = Extract<CommitRange, { kind: "range" }>;

/** The revisions a file's whole-file and image reads take in a range. A side
 *  the file isn't on has no content revision. An image's old side always names
 *  one: a range from the first commit takes that commit's missing parent, which
 *  the backend reads as an absent file, while an empty revision is refused. */
export function rangeFileRevs(
  range: Pick<RangeDiff, "from" | "to" | "oldest">,
  kind: ChangeKind,
): {
  contentRevs: { oldRev?: string; newRev?: string };
  imageRevs: { old: string; new: string };
} {
  const { from, to, oldest } = range;
  return {
    contentRevs: {
      oldRev: kind === "added" || from === "" ? undefined : from,
      newRev: kind === "deleted" ? undefined : to,
    },
    imageRevs: { old: from === "" ? `${oldest.hash}~1` : from, new: to },
  };
}
