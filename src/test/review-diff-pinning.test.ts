import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  localReviewDiff,
  remoteReviewDiff,
} from "@/features/pulls/review-diff";
import { forgePrDiffAt, forgePrHeadProof, gitBranchDiff } from "@/lib/git/api";
import { PrDiffMovedError } from "@/lib/git/queries";
import type { PrDetails } from "@/lib/git/types";
import { pinnableHead } from "@/lib/stores/reviews";

// The review's diff builders read the commit the run pinned, never a branch
// name or the view's own head, and report a forge move as a move.

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchDiff: vi.fn(),
  forgePrDiffAt: vi.fn(),
  forgePrHeadProof: vi.fn(),
}));

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const VIEW_HEAD = "89abcdef0123456789abcdef0123456789abcdef";
const BASE_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const DIFF = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+x\n";

const prAt = (head: string, filesUnknown = false) =>
  ({
    headSha: head,
    commits: [],
    files: [{ path: "f", additions: 1, deletions: 0 }],
    filesUnknown,
    baseRefName: "main",
    baseSha: BASE_SHA,
    url: "",
  }) as unknown as PrDetails;

beforeEach(() => {
  vi.mocked(gitBranchDiff).mockReset();
  vi.mocked(gitBranchDiff).mockResolvedValue({
    text: DIFF,
    truncated: false,
    files: [],
    excludedFiles: 0,
    unreadableFiles: 0,
  });
  vi.mocked(forgePrDiffAt).mockReset();
  vi.mocked(forgePrHeadProof).mockReset();
});

describe("a local review's diff", () => {
  const refs = { base: "main", head: "feature" };

  it("reads the pinned shas, never the branch names", async () => {
    await localReviewDiff("/r", refs, {
      kind: "local",
      head: HEAD,
      base: BASE_SHA,
    });
    expect(gitBranchDiff).toHaveBeenCalledWith("/r", BASE_SHA, HEAD, 200000);
  });

  it("reads the branch names when the run pinned nothing", async () => {
    await localReviewDiff("/r", refs);
    expect(gitBranchDiff).toHaveBeenCalledWith("/r", "main", "feature", 200000);
  });
});

describe("a remote review's diff", () => {
  it("reads the forge at the pinned head and the read's base, with that read's files", async () => {
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "proven",
    });
    const diff = await remoteReviewDiff("/r", 7, "origin", prAt(VIEW_HEAD), {
      kind: "remote",
      head: HEAD,
      pr: prAt(HEAD, true),
    });
    expect(forgePrDiffAt).toHaveBeenCalledWith("/r", 7, "origin", {
      head: HEAD,
      baseRef: "main",
      baseSha: BASE_SHA,
    });
    expect(forgePrHeadProof).not.toHaveBeenCalled();
    expect(diff.text).toBe(DIFF);
    expect(diff.filesUnknown).toBe(true);
    expect(diff.files.map((f) => f.path)).toEqual(["f"]);
  });

  it("asks for a head proof after an unproven answer and keeps a failed one's text", async () => {
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "unproven",
    });
    vi.mocked(forgePrHeadProof).mockRejectedValue(new Error("offline"));
    const at = { kind: "remote", head: HEAD, pr: prAt(HEAD) } as const;
    const diff = await remoteReviewDiff("/r", 7, "origin", prAt(HEAD), at);
    expect(forgePrHeadProof).toHaveBeenCalledTimes(1);
    expect(diff.text).toBe(DIFF);
  });

  it.each([
    ["the diff read", "moved", "proven"],
    ["the head proof", "unproven", "moved"],
  ] as const)(
    "throws the moved error when %s names another head or base",
    async (_, diffProof, headProof) => {
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: DIFF,
        headProof: diffProof,
      });
      vi.mocked(forgePrHeadProof).mockResolvedValue(headProof);
      const at = { kind: "remote", head: HEAD, pr: prAt(HEAD) } as const;
      await expect(
        remoteReviewDiff("/r", 7, "origin", prAt(HEAD), at),
      ).rejects.toBeInstanceOf(PrDiffMovedError);
    },
  );
});

describe("the head a review pins from a pull request read", () => {
  const withCommits = (commitsTruncated: boolean) =>
    ({
      ...prAt(""),
      headSha: null,
      commits: [{ oid: VIEW_HEAD }, { oid: HEAD }],
      commitsUnknown: false,
      commitsTruncated,
    }) as unknown as PrDetails;

  it("is none when only a capped commit list's tail names a commit", () => {
    expect(pinnableHead(withCommits(true))).toBeUndefined();
  });

  it("is a complete commit list's tail when the forge named no head", () => {
    expect(pinnableHead(withCommits(false))).toBe(HEAD);
  });
});
