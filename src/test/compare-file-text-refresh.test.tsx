// The open file's text, read at a branch's name, is refreshed with its comparison: by every
// refresher of the "compare" family, and without the diff leaving the page.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BranchDiffView } from "@/features/compare/BranchDiffView";
import { useCompareRemoteFetch } from "@/features/compare/use-compare-remote-fetch";
import { StatusLogSync } from "@/features/history/HistoryPanel";
import {
  gitBranchDiffFiles,
  gitBranchFileDiff,
  gitFileBase64,
  gitMergeBase,
  gitRefsStamp,
} from "@/lib/git/api";
import { fileAtRevOptions, repoKeys, useRefsStamp } from "@/lib/git/queries";
import type { FileDiff } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { stubCanvas } from "./canvas-stub";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchDiffFiles: vi.fn(),
  gitBranchFileDiff: vi.fn(),
  gitBranches: vi.fn(async () => []),
  gitBranchRewriteStatus: vi.fn(() => new Promise(() => undefined)),
  gitFetchRemote: vi.fn(async () => undefined),
  gitFileBase64: vi.fn(),
  gitLog: vi.fn(async () => []),
  gitMergeBase: vi.fn(),
  gitOpState: vi.fn(() => new Promise(() => undefined)),
  gitRefsStamp: vi.fn(),
  gitRemoteBranches: vi.fn(async () => []),
  gitStatus: vi.fn(() => new Promise(() => undefined)),
  gitUnpushedCount: vi.fn(() => new Promise(() => undefined)),
  readRepoSyntax: vi.fn(async () => null),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

beforeAll(stubCanvas);
// The diff's chunk loads on first use.
vi.setConfig({ testTimeout: 40_000 });
const cold = { timeout: 15_000 };

const REPO = "C:/repo";
const FORK = "b".repeat(40);
const BRANCH_REV = "refs/heads/feature";
const REMOTE_REV = "refs/remotes/origin/feature";
const FAMILY = ["repo", REPO, "compare"];

const adding = (line: string): FileDiff => ({
  filePath: "a.txt",
  isBinary: false,
  isTruncated: false,
  text: [
    "diff --git a/a.txt b/a.txt",
    "index 1111111..2222222 100644",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1 +1,2 @@",
    " base",
    `+${line}`,
    "",
  ].join("\n"),
});
const bytesOf = (text: string) => ({
  base64: btoa(text),
  mime: null,
  tooLarge: false,
  size: text.length,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The line the head adds to the file. */
let line = "first";
let client: QueryClient;

/** Puts the head on a commit that adds another line. */
function commitLine(next: string) {
  line = next;
  vi.mocked(gitBranchFileDiff).mockResolvedValue(adding(next));
}

beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitBranchDiffFiles).mockResolvedValue([
    { path: "a.txt", added: 1, deleted: 0, isBinary: false, binaryKind: null },
  ]);
  // As the command answers: a local branch by its full ref, anything else as given.
  vi.mocked(gitMergeBase).mockImplementation(async (_repo, _base, compare) => ({
    mergeBase: FORK,
    compareRev: compare === "feature" ? BRANCH_REV : compare,
  }));
  vi.mocked(gitFileBase64).mockImplementation(async (_repo, rev) =>
    bytesOf(rev === FORK ? "base\n" : `base\n${line}\n`),
  );
  vi.mocked(gitRefsStamp).mockResolvedValue("1:a");
  commitLine("first");
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const drawn = () =>
  document.querySelector(".diff-tailwindcss-wrapper")?.textContent ?? "";
/** The row that draws `text`. */
const rowOf = (text: string) =>
  [...document.querySelectorAll(".diff-tailwindcss-wrapper tr")].find((tr) =>
    tr.textContent?.includes(text),
  );
const headReads = (rev: string) =>
  vi.mocked(gitFileBase64).mock.calls.filter(([, at]) => at === rev).length;

async function open(compare: string, beside?: React.ReactNode) {
  render(
    <QueryClientProvider client={client}>
      <BranchDiffView
        repoPath={REPO}
        base="main"
        compare={compare}
        filterSurface="compare"
      />
      {beside}
    </QueryClientProvider>,
  );
  await waitFor(() => expect(rowOf("first")).toBeDefined(), cold);
}

it.each([
  ["the same diff and text", "first"],
  ["a changed diff and text", "second"],
])(
  "a refresh of the comparison that answers %s keeps the rows until the file's text is in",
  async (_name, next) => {
    await open("feature");
    const row = rowOf("first") as Element;
    const text = deferred<ReturnType<typeof bytesOf>>();
    vi.mocked(gitFileBase64).mockReturnValueOnce(text.promise);
    commitLine(next);
    /** What the pane drew at each change of the page. */
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(drawn()));
    watch.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    // The pane holds its rows for 400 ms, which a slow machine could use up by the clock.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      void client.invalidateQueries({ queryKey: FAMILY });
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(gitBranchFileDiff).toHaveBeenCalledTimes(2);
    expect(row.isConnected).toBe(true);
    expect(rowOf("first")).toBe(row);
    vi.useRealTimers();
    await act(async () => text.resolve(bytesOf(`base\n${next}\n`)));
    await waitFor(() => expect(rowOf(next)).toBeDefined());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    if (next === "first") expect(rowOf("first")).toBe(row);
    else expect(drawn()).not.toContain("first");
    await act(async () => undefined);
    watch.disconnect();
    for (const at of seen) expect(at).toMatch(/first|second/);
  },
);

it("a move seen by the refs stamp brings the open file's new text", async () => {
  function Stamp() {
    useRefsStamp(REPO);
    return null;
  }
  await open(
    "feature",
    <>
      <StatusLogSync repoPath={REPO} />
      <Stamp />
    </>,
  );
  const readStamp = () =>
    act(async () => {
      // A reading must be later than what it is compared with.
      await new Promise((r) => setTimeout(r, 5));
      await client.refetchQueries({
        queryKey: repoKeys.refsStamp(REPO),
        exact: true,
      });
    });
  await readStamp();
  const before = headReads(BRANCH_REV);
  commitLine("second");
  vi.mocked(gitRefsStamp).mockResolvedValue("1:b");
  await readStamp();
  await waitFor(() => expect(drawn()).toContain("second"), cold);
  expect(drawn()).not.toContain("first");
  expect(headReads(BRANCH_REV)).toBe(before + 1);
});

it("a fetch of the compared remote brings the open file's new text", async () => {
  let fire!: ReturnType<typeof useCompareRemoteFetch>["fire"];
  function Fetcher() {
    fire = useCompareRemoteFetch(REPO, null, null, false, false).fire;
    return null;
  }
  await open(REMOTE_REV, <Fetcher />);
  const before = headReads(REMOTE_REV);
  const fetchFrom = (remote: string) =>
    act(() =>
      fire({ repo: REPO, remote, pickedValue: null, currentBranch: null }),
    );
  commitLine("second");
  await fetchFrom("fork");
  expect(headReads(REMOTE_REV)).toBe(before);
  await fetchFrom("origin");
  await waitFor(() => expect(drawn()).toContain("second"), cold);
  expect(drawn()).not.toContain("first");
  expect(headReads(REMOTE_REV)).toBe(before + 1);
});

it("keeps a file's text apart from every comparison of a base branch", () => {
  const key = fileAtRevOptions(REPO, "feature", "files").queryKey;
  expect(key).toEqual([...repoKeys.compareFileText(REPO), "feature", "files"]);
  expect(key.slice(0, 3)).toEqual(FAMILY);
  // Where the segment is a base branch, a file called `files` is that base's file list.
  const segment = String(key[3]);
  expect(repoKeys.branchDiffFiles(REPO, segment, "feature")).toEqual(key);
  // The characters git refuses in a branch name (git-check-ref-format).
  expect(segment).toMatch(/[ ~^:?*[]/);
});

it.each([
  ["the working tree", null, "worktree"],
  ["HEAD", "HEAD", "HEAD"],
  ["the index", ":0", ":0"],
  ["a full id", FORK, FORK],
  ["a full id's parent", `${FORK}^1`, `${FORK}^1`],
  ["a SHA-256 id", "c".repeat(64), "c".repeat(64)],
])("%s keeps the key other code names", (_name, rev, at) => {
  expect(fileAtRevOptions(REPO, rev, "a.txt").queryKey).toEqual([
    "repo",
    REPO,
    "file-b64",
    at,
    "a.txt",
  ]);
});
