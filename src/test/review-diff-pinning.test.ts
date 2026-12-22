import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  localReviewDiff,
  remoteReviewDiff,
} from "@/features/pulls/review-diff";
import { FORGE_DIFF_READ_LIMIT_BYTES } from "@/lib/ai/forge-diff-limit";
import { forgePrDiffAt, forgePrHeadProof, gitBranchDiff } from "@/lib/git/api";
import { PR_DIFF_MOVED_RECHECK_MS, PrDiffMovedError } from "@/lib/git/queries";
import { commitRev } from "@/lib/git/ref-name";
import type { PrDetails } from "@/lib/git/types";
import { queryClient } from "@/lib/query-client";
import {
  pinnableHead,
  REVIEW_DIFF_UNPROVEN,
  readPinnedForgeDiff,
  waitPrDiffRecheck,
} from "@/lib/stores/reviews";

// The review's diff builders read the commit the run pinned, never a branch
// name or the view's own head, and report a forge move as a move. Every test
// runs on fake timers: none waits on real time.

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

/** A read the test answers itself; `started` resolves once it is called. */
function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((r) => {
    markStarted = r;
  });
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const call = () => {
    markStarted();
    return promise;
  };
  return { resolve, reject, started, call };
}

/** Lets every settled promise run on without moving the fake clock. */
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("commitRev spells a commit id as a rev no ref name can equal", () => {
  expect(commitRev(HEAD)).toBe(`${HEAD}^{commit}`);
});

describe("a local review's diff", () => {
  const refs = { base: "main", head: "feature" };

  it("reads the pinned commits, spelled so that no ref can capture them", async () => {
    await localReviewDiff("/r", refs, {
      kind: "local",
      head: HEAD,
      baseRev: `${BASE_SHA}^{commit}`,
    });
    expect(gitBranchDiff).toHaveBeenCalledWith(
      "/r",
      `${BASE_SHA}^{commit}`,
      `${HEAD}^{commit}`,
      200000,
    );
  });

  it("reads the base by its bare name when only the head was pinned", async () => {
    await localReviewDiff("/r", refs, {
      kind: "local",
      head: HEAD,
      baseRev: "main",
    });
    expect(gitBranchDiff).toHaveBeenCalledWith(
      "/r",
      "main",
      `${HEAD}^{commit}`,
      200000,
    );
  });

  it("reads the branch names when the run pinned nothing", async () => {
    await localReviewDiff("/r", refs);
    expect(gitBranchDiff).toHaveBeenCalledWith("/r", "main", "feature", 200000);
  });

  it("rejects at once with the signal's reason when it aborts during the read", async () => {
    const read = held<Awaited<ReturnType<typeof gitBranchDiff>>>();
    vi.mocked(gitBranchDiff).mockImplementationOnce(read.call);
    const controller = new AbortController();
    const diff = localReviewDiff("/r", refs, undefined, controller.signal);
    await read.started;
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(diff).rejects.toBe(reason);
    read.reject(new Error("late"));
    await flush();
  });

  it("starts no read when its signal has already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(
      localReviewDiff("/r", refs, undefined, controller.signal),
    ).rejects.toBe(reason);
    expect(gitBranchDiff).not.toHaveBeenCalled();
  });
});

describe("a remote review's diff", () => {
  const at = { kind: "remote", head: HEAD, pr: prAt(HEAD) } as const;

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

  it("carries the view's files flag on the unpinned arm", async () => {
    vi.spyOn(queryClient, "ensureQueryData").mockResolvedValue({
      proof: "proven",
      text: DIFF,
    } as never);
    const unknown = await remoteReviewDiff(
      "/r",
      7,
      "origin",
      prAt(VIEW_HEAD, true),
      undefined,
    );
    expect(unknown.filesUnknown).toBe(true);
    expect(unknown.files.map((f) => f.path)).toEqual(["f"]);
    const known = await remoteReviewDiff(
      "/r",
      7,
      "origin",
      prAt(VIEW_HEAD),
      undefined,
    );
    expect(known.filesUnknown).toBe(false);
  });

  describe("with sections its pull request read doesn't list", () => {
    const EXTRA =
      "diff --git a/src/extra.ts b/src/extra.ts\n--- a/src/extra.ts\n+++ b/src/extra.ts\n@@ -1 +1,2 @@\n-a\n+b\n+c\n";
    const BINARY =
      "diff --git a/img/logo.png b/img/logo.png\nindex 1111111..2222222 100644\nBinary files a/img/logo.png and b/img/logo.png differ\n";
    const TEXT = DIFF + EXTRA + BINARY;
    const ROWS = [
      { path: "f", added: 1, deleted: 0, isBinary: false },
      { path: "src/extra.ts", added: 2, deleted: 1, isBinary: false },
      { path: "img/logo.png", added: 0, deleted: 0, isBinary: true },
    ];

    it("adds a row for each on the pinned arm when the list is partial", async () => {
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: TEXT,
        headProof: "proven",
      });
      const diff = await remoteReviewDiff("/r", 7, "origin", prAt(HEAD), {
        kind: "remote",
        head: HEAD,
        pr: prAt(HEAD, true),
      });
      expect(diff.files).toEqual(ROWS);
    });

    it("adds a row for each on the view's arm when the list is partial", async () => {
      vi.spyOn(queryClient, "ensureQueryData").mockResolvedValue({
        proof: "proven",
        text: TEXT,
      } as never);
      const diff = await remoteReviewDiff(
        "/r",
        7,
        "origin",
        prAt(VIEW_HEAD, true),
        undefined,
      );
      expect(diff.files).toEqual(ROWS);
    });

    it("takes a complete list as it is", async () => {
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: TEXT,
        headProof: "proven",
      });
      const diff = await remoteReviewDiff("/r", 7, "origin", prAt(HEAD), at);
      expect(diff.files).toEqual([ROWS[0]]);
    });
  });

  it.each([
    ["at the forge's read limit", FORGE_DIFF_READ_LIMIT_BYTES, true],
    ["one byte under where a cut ends", FORGE_DIFF_READ_LIMIT_BYTES - 4, false],
  ] as const)(
    "says whether a forge text %s may be cut",
    async (_, bytes, truncated) => {
      vi.mocked(forgePrDiffAt).mockResolvedValue({
        diff: DIFF + "x".repeat(bytes - DIFF.length),
        headProof: "proven",
      });
      const diff = await remoteReviewDiff("/r", 7, "origin", prAt(HEAD), at);
      expect(diff.truncated).toBe(truncated);
    },
  );

  it("stops after a second unproven attempt when every head proof fails", async () => {
    vi.mocked(forgePrDiffAt).mockResolvedValue({
      diff: DIFF,
      headProof: "unproven",
    });
    vi.mocked(forgePrHeadProof).mockRejectedValue(new Error("offline"));
    const diff = expect(
      remoteReviewDiff("/r", 7, "origin", prAt(HEAD), at),
    ).rejects.toThrow(REVIEW_DIFF_UNPROVEN);
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS);
    await diff;
    expect(forgePrDiffAt).toHaveBeenCalledTimes(2);
    expect(forgePrHeadProof).toHaveBeenCalledTimes(2);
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
      await expect(
        remoteReviewDiff("/r", 7, "origin", prAt(HEAD), at),
      ).rejects.toBeInstanceOf(PrDiffMovedError);
    },
  );

  it("rejects at once with the signal's reason when it aborts during a pinned read", async () => {
    const read = held<Awaited<ReturnType<typeof forgePrDiffAt>>>();
    vi.mocked(forgePrDiffAt).mockImplementationOnce(read.call);
    const controller = new AbortController();
    const diff = remoteReviewDiff(
      "/r",
      7,
      "origin",
      prAt(HEAD),
      at,
      controller.signal,
    );
    await read.started;
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(diff).rejects.toBe(reason);
    read.reject(new Error("late"));
    await flush();
    expect(forgePrHeadProof).not.toHaveBeenCalled();
  });

  it("rejects at once with the signal's reason when it aborts during the view's own diff read", async () => {
    const read = held<never>();
    const ensure = vi
      .spyOn(queryClient, "ensureQueryData")
      .mockImplementationOnce(read.call);
    const controller = new AbortController();
    const diff = remoteReviewDiff(
      "/r",
      7,
      "origin",
      prAt(VIEW_HEAD),
      undefined,
      controller.signal,
    );
    await read.started;
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(diff).rejects.toBe(reason);
    read.reject(new Error("late"));
    await flush();
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it("starts no read on either arm when its signal has already aborted", async () => {
    const ensure = vi.spyOn(queryClient, "ensureQueryData");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(
      remoteReviewDiff("/r", 7, "origin", prAt(HEAD), at, controller.signal),
    ).rejects.toBe(reason);
    await expect(
      remoteReviewDiff(
        "/r",
        7,
        "origin",
        prAt(VIEW_HEAD),
        undefined,
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(forgePrDiffAt).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
  });
});

describe("a pinned forge diff read", () => {
  const pin = { head: HEAD, baseRef: "main", baseSha: BASE_SHA };
  const answers = (...proofs: ("proven" | "unproven" | "moved")[]) => {
    for (const [i, headProof] of proofs.entries())
      vi.mocked(forgePrDiffAt).mockResolvedValueOnce({
        diff: i === 0 ? "+first" : "+second",
        headProof,
      });
  };

  it("returns the proving attempt's text after an unproven first answer", async () => {
    answers("unproven", "proven");
    vi.mocked(forgePrHeadProof).mockResolvedValue("unproven");
    const read = readPinnedForgeDiff("/r", 7, "origin", pin);
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS);
    expect(await read).toEqual({ text: "+second" });
    expect(forgePrDiffAt).toHaveBeenCalledTimes(2);
    expect(forgePrHeadProof).toHaveBeenCalledTimes(1);
  });

  it("stops with an error after two unproven attempts", async () => {
    answers("unproven", "unproven");
    vi.mocked(forgePrHeadProof).mockResolvedValue("unproven");
    const read = readPinnedForgeDiff("/r", 7, "origin", pin);
    const unproven = expect(read).rejects.toThrow(REVIEW_DIFF_UNPROVEN);
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS);
    await unproven;
    await expect(read).rejects.toBeInstanceOf(Error);
  });

  it.each([
    ["the first attempt", ["moved"]],
    ["the second attempt", ["unproven", "moved"]],
  ] as const)("answers moved when %s does", async (_, proofs) => {
    answers(...proofs);
    vi.mocked(forgePrHeadProof).mockResolvedValue("unproven");
    const read = readPinnedForgeDiff("/r", 7, "origin", pin);
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS);
    expect(await read).toBe("moved");
    expect(forgePrDiffAt).toHaveBeenCalledTimes(proofs.length);
  });

  it("reads once, with no wait, when the first answer proves", async () => {
    answers("proven");
    expect(await readPinnedForgeDiff("/r", 7, "origin", pin)).toEqual({
      text: "+first",
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
    expect(forgePrHeadProof).not.toHaveBeenCalled();
  });

  it("makes no second diff read once its signal aborts during the wait", async () => {
    answers("unproven", "proven");
    vi.mocked(forgePrHeadProof).mockResolvedValue("unproven");
    const controller = new AbortController();
    const read = readPinnedForgeDiff("/r", 7, "origin", pin, controller.signal);
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(read).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
  });

  it("starts no read when its signal has already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(
      readPinnedForgeDiff("/r", 7, "origin", pin, controller.signal),
    ).rejects.toBe(reason);
    expect(forgePrDiffAt).not.toHaveBeenCalled();
  });

  it("starts no proof read once its signal aborts during the first diff read", async () => {
    const read = held<Awaited<ReturnType<typeof forgePrDiffAt>>>();
    vi.mocked(forgePrDiffAt).mockImplementationOnce(read.call);
    const controller = new AbortController();
    const pinned = readPinnedForgeDiff(
      "/r",
      7,
      "origin",
      pin,
      controller.signal,
    );
    await read.started;
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(pinned).rejects.toBe(reason);
    read.resolve({ diff: "+late", headProof: "unproven" });
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS * 2);
    expect(forgePrHeadProof).not.toHaveBeenCalled();
    expect(forgePrDiffAt).toHaveBeenCalledTimes(1);
  });

  it("rejects with the signal's reason, not as unproven, when it aborts during the second attempt's proof read", async () => {
    answers("unproven", "unproven");
    const proof = held<Awaited<ReturnType<typeof forgePrHeadProof>>>();
    vi.mocked(forgePrHeadProof)
      .mockResolvedValueOnce("unproven")
      .mockImplementationOnce(proof.call);
    const controller = new AbortController();
    const pinned = readPinnedForgeDiff(
      "/r",
      7,
      "origin",
      pin,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(PR_DIFF_MOVED_RECHECK_MS);
    await proof.started;
    const reason = new Error("cancelled");
    controller.abort(reason);
    await expect(pinned).rejects.toBe(reason);
    proof.reject(new Error("late"));
    await flush();
    expect(forgePrDiffAt).toHaveBeenCalledTimes(2);
  });
});

describe("the wait before a pinned diff is read again", () => {
  it("rejects at once with the reason of a signal already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("gone");
    controller.abort(reason);
    await expect(waitPrDiffRecheck(controller.signal)).rejects.toBe(reason);
  });

  it("rejects with the signal's reason when it aborts mid-wait", async () => {
    const controller = new AbortController();
    const reason = new Error("gone");
    const wait = waitPrDiffRecheck(controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(reason);
    await expect(wait).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });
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
