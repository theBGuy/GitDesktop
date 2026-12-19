import { gitBranchDiff } from "@/lib/git/api";
import { binaryRowPaths, splitUnifiedDiff } from "@/lib/git/diff-split";
import {
  PrDiffMovedError,
  type PrDiffRead,
  prDiffOptions,
  prDiffText,
} from "@/lib/git/queries";
import { type PrDetails, prDiffTarget, type RemoteLens } from "@/lib/git/types";
import { queryClient } from "@/lib/query-client";
import {
  type ReviewAt,
  type ReviewDiff,
  readPinnedForgeDiff,
  reviewPin,
} from "@/lib/stores/reviews";

/** A local pull request's review diff: at the shas the run read when it has
 *  them, else by branch name (a headless run whose head read failed). */
export async function localReviewDiff(
  repoPath: string,
  refs: { base: string; head: string },
  at?: ReviewAt,
): Promise<ReviewDiff> {
  const [base, head] =
    at?.kind === "local" ? [at.base, at.head] : [refs.base, refs.head];
  const d = await gitBranchDiff(repoPath, base, head, 200000);
  return { text: d.text, truncated: d.truncated, files: d.files };
}

/** A diff's file rows from the pull request read beside it, with the Files
 *  tab's own binary verdict read from that diff. */
function withFiles(text: string, pr: PrDetails): ReviewDiff {
  const bins = binaryRowPaths(pr.files, splitUnifiedDiff(text));
  return {
    text,
    truncated: false,
    files: pr.files.map((f) => ({
      path: f.path,
      added: f.additions,
      deleted: f.deletions,
      isBinary: bins.has(f.path),
    })),
  };
}

/** A remote pull request's review diff. Pinned to the run's read (`at`): a
 *  cached entry the forge proved for that exact target is reused, else the
 *  forge is read at that head and base: a move throws `PrDiffMovedError`, and
 *  a read no forge answer ties to that head throws `REVIEW_DIFF_UNPROVEN`'s
 *  error. Never through the shared diff query, whose settle gate answers
 *  moved for any run started inside a second of a move. Without `at`, the
 *  view's own diff. */
export async function remoteReviewDiff(
  repoPath: string,
  number: number,
  lens: RemoteLens,
  viewPr: PrDetails,
  at?: ReviewAt,
): Promise<ReviewDiff> {
  if (at?.kind !== "remote") {
    const text = await queryClient
      .ensureQueryData(
        prDiffOptions(repoPath, number, lens, prDiffTarget(viewPr)),
      )
      .then(prDiffText);
    return withFiles(text, viewPr);
  }
  const pin = reviewPin(at.pr, at.head);
  const cached = queryClient.getQueryData<PrDiffRead>(
    prDiffOptions(repoPath, number, lens, { ...prDiffTarget(at.pr), ...pin })
      .queryKey,
  );
  let text: string;
  if (cached?.proof === "proven") text = cached.text;
  else {
    const read = await readPinnedForgeDiff(repoPath, number, lens, pin);
    if (read === "moved") throw new PrDiffMovedError();
    text = read.text;
  }
  return { ...withFiles(text, at.pr), filesUnknown: at.pr.filesUnknown };
}
