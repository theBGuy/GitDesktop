// A line comment being written in History's commit view, when several commits
// are picked and their diff takes the pane: the text is there when the commit
// comes back, and meanwhile no other pane can rebuild the diff under it. The
// diff body is real here.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useFileFilterStore } from "@/components/use-file-list-filter";
import {
  LAYOUT_COMPOSER_HELD,
  WHITESPACE_COMPOSER_HELD,
} from "@/features/diff/whitespace-mode";
import { HistoryDetailPane } from "@/features/history/HistoryDetailPane";
import {
  commitOnRemote,
  forgeCommitComments,
  forgeCommitDiff,
  forgeStatus,
  ghCommitAuthorAvatars,
  gitCommitDetails,
  gitCommitFileDiff,
  gitCommitFiles,
  gitCommitRange,
  gitFileBase64,
  gitLog,
  gitMergeBase,
  gitRangeFileDiff,
  gitRangeFiles,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import type {
  CommitCommentOut,
  ForgeStatus,
  RepoStatus,
} from "@/lib/git/types";
import { dispatchAction, useAvailableActions } from "@/lib/hotkeys/hotkeys";
import { loadSettings, saveSettingsPatch } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import type { CommitPicks } from "@/lib/stores/ui";
import { stubCanvas } from "./canvas-stub";
import { dropFocus } from "./drop-focus";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  commitOnRemote: vi.fn(),
  forgeCommitComments: vi.fn(),
  forgeCommitDiff: vi.fn(),
  forgeStatus: vi.fn(),
  ghCommitAuthorAvatars: vi.fn(),
  gitCommitDetails: vi.fn(),
  gitCommitFileDiff: vi.fn(),
  gitCommitFiles: vi.fn(),
  gitCommitRange: vi.fn(),
  gitFileBase64: vi.fn(),
  gitLog: vi.fn(),
  gitMergeBase: vi.fn(),
  gitRangeFileDiff: vi.fn(),
  gitRangeFiles: vi.fn(),
  gitStatus: vi.fn(),
  readRepoBranchRules: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, null],
}));

Element.prototype.scrollIntoView = vi.fn();

/** Non-zero hex, so the oid-width guard never reads a zero run. */
const A = "abcdef0123".repeat(4);
const B = `b${A.slice(1)}`;
const ALL_ON = new Proxy({}, { get: () => true });
const PATH = "src/keep.txt";
const TEXT = `diff --git a/${PATH} b/${PATH}\n--- a/${PATH}\n+++ b/${PATH}\n@@ -1,3 +1,3 @@\n keep 1\n-old 2\n+new 2\n keep 3\n`;
const DIFF = {
  filePath: PATH,
  isBinary: false,
  isTruncated: false,
  text: TEXT,
};
const commit = (hash: string) => ({
  hash,
  subject: `subject ${hash.slice(0, 2)}`,
  author: "Ada",
  authorEmail: "ada@example.com",
  date: "2026-11-01T10:00:00Z",
  committerDate: "2026-11-01T10:00:00Z",
});
const row = {
  path: PATH,
  added: 1,
  deleted: 1,
  isBinary: false,
  binaryKind: null,
};

beforeAll(stubCanvas);
beforeEach(() => {
  vi.clearAllMocks();
  useFileFilterStore.setState({ texts: {} });
  vi.spyOn(toast, "info").mockReturnValue("");
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "gitlab",
    installed: true,
    authenticated: true,
    repo: "octo/repo",
    host: "gitlab.com",
    login: "octo",
    capabilities: ALL_ON,
    implemented: ALL_ON,
  } as unknown as ForgeStatus);
  vi.mocked(commitOnRemote).mockResolvedValue(true);
  vi.mocked(forgeCommitDiff).mockResolvedValue(TEXT);
  vi.mocked(forgeCommitComments).mockResolvedValue([]);
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(ghCommitAuthorAvatars).mockResolvedValue([]);
  vi.mocked(gitFileBase64).mockRejectedValue(new Error("not under test"));
  vi.mocked(gitLog).mockResolvedValue([]);
  vi.mocked(gitMergeBase).mockResolvedValue({ mergeBase: "", compareRev: "" });
  vi.mocked(gitStatus).mockResolvedValue({
    branch: null,
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(gitCommitDetails).mockImplementation(async (_repo, hash) => ({
    ...commit(hash),
    body: "",
  }));
  vi.mocked(gitCommitFiles).mockResolvedValue([row]);
  vi.mocked(gitCommitFileDiff).mockResolvedValue(DIFF);
  vi.mocked(gitRangeFiles).mockResolvedValue([{ ...row, kind: "modified" }]);
  vi.mocked(gitRangeFileDiff).mockResolvedValue(DIFF);
  vi.mocked(gitCommitRange).mockImplementation(async (_repo, ids) => {
    const of = ids.map((id) => ({ ...commit(id), tags: [], isMerge: false }));
    return {
      kind: "range",
      from: `c${A.slice(1)}`,
      to: ids[0],
      newest: of[0],
      oldest: of[of.length - 1],
      selected: { total: of.length, commits: of },
      notSelected: { total: 0, commits: [] },
      leftOut: { total: 0, commits: [] },
      authors: [{ name: "Ada", email: "ada@example.com" }],
      authorTotal: 1,
    };
  });
});

/** For what waits on real diff rows, which build slowly on a busy machine. Each
 *  test's own limit holds all of its waits. */
const ROWS_WAIT = { timeout: 20_000 };

const commentBox = () =>
  screen.queryByRole<HTMLTextAreaElement>("textbox", {
    name: /^Comment on Line 2 · /,
  });

function Actions() {
  const live = useAvailableActions();
  return (
    <output data-testid="actions">
      {["toggle-hide-whitespace", "toggle-diff-view-mode"]
        .filter((id) => live.has(id as Parameters<typeof live.has>[0]))
        .join(" ")}
    </output>
  );
}

it("keeps a comment being written through a range and a commit that is slow to load", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
  const view = (hash: string, picks: CommitPicks | null) => (
    <QueryClientProvider client={client}>
      <HistoryDetailPane repoPath="/repo" hash={hash} picks={picks} />
    </QueryClientProvider>
  );
  const box = () =>
    screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Comment on this commit",
    });
  const { rerender } = render(view(A, null));
  await waitFor(
    () =>
      expect(document.querySelector("span[data-line-new-num]")).not.toBeNull(),
    ROWS_WAIT,
  );
  fireEvent.change(await box(), { target: { value: "on the whole commit" } });
  rerender(view(B, { hashes: [B, A], anchor: A, unbroken: true }));
  await screen.findByRole("button", { name: "2 commits" });

  const C = `d${A.slice(1)}`;
  let land: () => void = () => undefined;
  vi.mocked(gitCommitDetails).mockImplementation(async (_repo, hash) => {
    if (hash === C) await new Promise<void>((r) => (land = r));
    return { ...commit(hash), body: "" };
  });
  rerender(view(C, null));
  // Past the time the range is held for: the commit's own loading state.
  await act(() => new Promise((r) => setTimeout(r, 600)));
  expect(screen.queryByRole("button", { name: "2 commits" })).toBeNull();
  expect(screen.getByText("subject ab")).not.toBeVisible();
  let landDiff: () => void = () => undefined;
  vi.mocked(gitCommitFileDiff).mockImplementation(async (_repo, hash) => {
    if (hash === C) await new Promise<void>((r) => (landDiff = r));
    return DIFF;
  });
  await act(async () => land());
  await screen.findByText("subject db");
  // Its diff still loads, and the last commit's rows are gone.
  await act(() => new Promise((r) => setTimeout(r, 300)));
  expect(document.querySelector("span[data-line-new-num]")).toBeNull();
  await act(async () => landDiff());
  await waitFor(
    () =>
      expect(document.querySelector("span[data-line-new-num]")).not.toBeNull(),
    ROWS_WAIT,
  );
  expect(await box()).toHaveValue("");

  rerender(view(A, null));
  await waitFor(async () =>
    expect(await box()).toHaveValue("on the whole commit"),
  );
}, 60_000);

/** Opens a comment on the commit's new line 2. The gutter's "+" is there once the
 *  forge says comments can be posted. */
async function openLineComment() {
  const add = await waitFor(() => {
    const line = document
      .querySelector('span[data-line-new-num="2"]')
      ?.closest(".diff-line-num");
    if (line) fireEvent.mouseOver(line);
    const el = line?.closest("tr")?.querySelector(".diff-add-widget");
    expect(el).toBeTruthy();
    return el as HTMLElement;
  }, ROWS_WAIT);
  fireEvent.mouseDown(add);
  return waitFor(() => {
    const el = commentBox();
    expect(el).toBeTruthy();
    return el as HTMLTextAreaElement;
  }, ROWS_WAIT);
}

/** Past the frame an edit waits before it takes focus. */
const frames = () =>
  act(
    () =>
      new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r())),
      ),
  );

const editBox = () =>
  screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Edit comment" });

/** Opens the edit of a comment on the whole commit, in the list below the diff. */
async function openListedEdit() {
  fireEvent.click(
    await screen.findByRole("button", { name: "Comment actions" }, ROWS_WAIT),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
  await waitFor(() => expect(editBox()).toHaveFocus());
  return editBox() as HTMLTextAreaElement;
}

describe.each([
  ["a line comment being written", openLineComment, commentBox],
  ["a listed comment being edited", openListedEdit, editBox],
] as const)(
  "%s, when its commit comes back from under a range",
  (_, open, box) => {
    async function throughRange(leaveFocus: () => void) {
      vi.mocked(forgeCommitComments).mockResolvedValue([
        {
          id: "1",
          author: "octo",
          body: "on the whole commit",
          createdAt: "2026-11-01T10:00:00Z",
          viewerDidAuthor: true,
          path: null,
          line: null,
          startLine: null,
          position: null,
        } satisfies CommitCommentOut,
      ]);
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
      const view = (hash: string, picks: CommitPicks | null) => (
        <QueryClientProvider client={client}>
          <button type="button">a row in the list</button>
          <HistoryDetailPane repoPath="/repo" hash={hash} picks={picks} />
        </QueryClientProvider>
      );
      const { rerender } = render(view(A, null));
      fireEvent.change(await open(), { target: { value: "kept" } });
      act(() => listRow().focus());
      rerender(view(B, { hashes: [B, A], anchor: A, unbroken: true }));
      await screen.findByRole("button", { name: "2 commits" });
      act(leaveFocus);
      rerender(view(A, null));
      await waitFor(() => expect(box()).toHaveValue("kept"), ROWS_WAIT);
      await frames();
    }
    const listRow = () =>
      screen.getByRole("button", { name: "a row in the list" });

    it("leaves focus on the list", async () => {
      await throughRange(() => undefined);
      expect(listRow()).toHaveFocus();
    }, 60_000);

    it("takes focus that was lost", async () => {
      await throughRange(dropFocus);
      expect(box()).toHaveFocus();
    }, 60_000);
  },
);

it("keeps a line comment being written through a range, and holds what would rebuild its diff", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
  const view = (hash: string, picks: CommitPicks | null) => (
    <QueryClientProvider client={client}>
      <HistoryDetailPane repoPath="/repo" hash={hash} picks={picks} />
      <Actions />
    </QueryClientProvider>
  );
  const { rerender } = render(view(A, null));
  fireEvent.change(await openLineComment(), { target: { value: "kept" } });

  rerender(view(B, { hashes: [B, A], anchor: A, unbroken: true }));
  await screen.findByRole("button", { name: "2 commits" });
  expect(commentBox()).toBeNull();
  // The range's own diff answers both, and each is refused over the comment.
  await waitFor(() =>
    expect(screen.getByTestId("actions")).toHaveTextContent(
      "toggle-hide-whitespace toggle-diff-view-mode",
    ),
  );
  act(() => void dispatchAction("toggle-hide-whitespace"));
  expect(toast.info).toHaveBeenLastCalledWith(WHITESPACE_COMPOSER_HELD);
  act(() => void dispatchAction("toggle-diff-view-mode"));
  expect(toast.info).toHaveBeenLastCalledWith(LAYOUT_COMPOSER_HELD);
  expect(saveSettingsPatch).not.toHaveBeenCalled();

  rerender(view(A, null));
  await waitFor(() => expect(commentBox()).toHaveValue("kept"), ROWS_WAIT);
}, 80_000);

it("keeps a commit's first file open, with the line comment on it, when the range's files are filtered to another one", async () => {
  const files = [PATH, "src/other.txt"].map((path) => ({ ...row, path }));
  vi.mocked(gitCommitFiles).mockResolvedValue(files);
  vi.mocked(gitRangeFiles).mockResolvedValue(
    files.map((f) => ({ ...f, kind: "modified" })),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
  const view = (hash: string, picks: CommitPicks | null) => (
    <QueryClientProvider client={client}>
      <HistoryDetailPane repoPath="/repo" hash={hash} picks={picks} />
    </QueryClientProvider>
  );
  const { rerender } = render(view(A, null));
  fireEvent.change(await openLineComment(), { target: { value: "kept" } });
  rerender(view(B, { hashes: [B, A], anchor: A, unbroken: true }));
  await screen.findByRole("button", { name: "2 commits" });
  fireEvent.change(
    screen.getByRole("textbox", { name: "Filter changed files" }),
    { target: { value: "other" } },
  );

  rerender(view(A, null));
  await screen.findByText("subject ab");
  // Past the time another file takes to replace the open one.
  await act(() => new Promise((r) => setTimeout(r, 600)));
  expect(commentBox()).toHaveValue("kept");
}, 80_000);
