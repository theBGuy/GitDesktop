import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { lineComposerOpen } from "@/features/diff/whitespace-mode";
import {
  CommitLineComposer,
  lineFromPosition,
  newSideLines,
  positionFromLine,
} from "@/features/pulls/CommitComments";
import { DraftCommentCard } from "@/features/pulls/PendingReviewBar";
import {
  ADD_PENDING_REASON,
  OFF_PATCH_REVIEW_REASON,
  ReviewComposer,
} from "@/features/pulls/ReviewComposer";
import { ReviewThreadCard } from "@/features/pulls/ReviewThreads";
import { forgeStatus } from "@/lib/git/api";
import type {
  ForgeStatus,
  PrThreadOut,
  ReviewThreadOut,
} from "@/lib/git/types";
import {
  COMMENT_EDIT_PENDING_REASON,
  COMMENT_POST_PENDING_REASON,
} from "@/lib/offline-writes";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

const writes = vi.hoisted(() => ({
  thread: vi.fn(async () => undefined),
  draft: vi.fn(async () => undefined),
  commit: vi.fn(async () => undefined),
  update: vi.fn(async () => undefined),
  // Whether the commit comment create and the draft update report pending.
  commitPending: false,
  updatePending: false,
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useCreateReviewThread: () => ({ mutateAsync: writes.thread }),
  useCreateCommitComment: () => ({
    mutateAsync: writes.commit,
    isPending: writes.commitPending,
  }),
}));
vi.mock("@/lib/pulls/review-drafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/review-drafts")>()),
  surelyNoDrafts: async () => true,
  useAddReviewDraft: () => ({ mutateAsync: writes.draft }),
  useUpdateReviewDraft: () => ({
    mutateAsync: writes.update,
    isPending: writes.updatePending,
  }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

// jsdom has no layout: the editors scroll themselves into view on focus.
Element.prototype.scrollIntoView = vi.fn();

type Provider = "github" | "gitlab" | "bitbucket";

beforeEach(() => {
  vi.clearAllMocks();
  writes.commitPending = false;
  writes.updatePending = false;
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: false,
  } as unknown as ForgeStatus);
});
afterEach(cleanup);

/** Two hunks over a gap: lines 1-3 and 31-33 on both sides. */
const SECTION =
  "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n" +
  "@@ -1,3 +1,3 @@\n line 1\n-line 2\n+line two\n line 3\n" +
  "@@ -31,3 +31,3 @@\n line 31\n-line 32\n+line thirty-two\n line 33\n";

// A byte cap cut this section right after a newline: the header still owes
// one line on each side.
const TRUNCATED =
  "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n" +
  "@@ -1,2 +1,2 @@\n-old\n+new\n";

const wrap = (node: ReactNode) => (
  <QueryClientProvider client={new QueryClient()}>
    {node}
    <ConfirmDialogHost />
  </QueryClientProvider>
);

function renderComposer(
  provider: Provider,
  side: "new" | "old",
  line: number,
  fromLine?: number,
) {
  const onClose = vi.fn();
  render(
    wrap(
      <ReviewComposer
        repoPath="/repo"
        number={7}
        path="f.txt"
        side={side}
        line={line}
        fromLine={fromLine}
        provider={provider}
        fileSection={SECTION}
        draftCount={0}
        canCreateThread
        lens="origin"
        onClose={onClose}
      />,
    ),
  );
  return { onClose };
}

const single = () => screen.getByRole("button", { name: "Add single comment" });
const review = () => screen.getByRole("button", { name: "Start a review" });
const editor = () => screen.getByRole("textbox");

/** Lets the shortcut's question to the store be answered, and what follows it run. */
const answered = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** Types a body and presses mod+Enter in the editor. */
async function typeAndSubmit() {
  const user = userEvent.setup();
  await user.click(editor());
  await user.keyboard("looks off");
  await user.keyboard("{Control>}{Enter}{/Control}");
  await answered();
  return user;
}

function expectHeld(reason: string) {
  for (const button of [single(), review()]) {
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(reason);
  }
}

const PROVIDERS: Provider[] = ["github", "gitlab", "bitbucket"];
const SIDES = ["new", "old"] as const;

describe("review composer on a line outside the pull request's patch", () => {
  for (const provider of PROVIDERS)
    for (const side of SIDES) {
      it(`${provider}, ${side} side: stays open and editable, posts nothing`, async () => {
        const { onClose } = renderComposer(provider, side, 20);
        expectHeld(OFF_PATCH_REVIEW_REASON.line);
        await typeAndSubmit();
        expect(editor()).toHaveValue("looks off");
        expectHeld(OFF_PATCH_REVIEW_REASON.line);
        expect(writes.thread).not.toHaveBeenCalled();
        expect(writes.draft).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        const user = userEvent.setup();
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await user.click(
          await screen.findByRole("button", { name: "Discard comment" }),
        );
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      });

      it(`${provider}, ${side} side: a patch line posts as before`, async () => {
        const { onClose } = renderComposer(provider, side, 2);
        await typeAndSubmit();
        expect(writes.thread).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    }

  it("closes on Escape", async () => {
    const { onClose } = renderComposer("gitlab", "new", 20);
    const user = userEvent.setup();
    await user.click(editor());
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the empty-body reason on a patch line", () => {
    renderComposer("github", "new", 2);
    expectHeld("Write a comment first");
  });
});

describe("review composer while its add runs", () => {
  function heldAdd() {
    let reject: (e: unknown) => void = () => undefined;
    writes.draft.mockImplementationOnce(
      () =>
        new Promise<undefined>((_, rej) => {
          reject = rej;
        }),
    );
    return { reject: (e: unknown) => reject(e) };
  }
  const suggest = () => screen.getByRole("button", { name: "Add suggestion" });
  const cancel = () => screen.getByRole("button", { name: "Cancel" });

  // Controls: drop `|| pending` from Add suggestion's `disabled`; give the
  // submits back `reason={blockedReason}`; put Cancel back to a plain
  // `<Button disabled={pending}>`. Each fails the first held assertion.
  it("holds all four controls with the add's reason, then frees them on a failure", async () => {
    const add = heldAdd();
    const { onClose } = renderComposer("github", "new", 2);
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(editor());
    await user.keyboard("note");
    await user.click(review());
    await waitFor(() => expect(writes.draft).toHaveBeenCalledTimes(1));
    for (const control of [suggest(), single(), review(), cancel()]) {
      expect(control).toHaveAttribute("aria-disabled", "true");
      expect(control).not.toBeDisabled();
      expect(control).toHaveAccessibleDescription(ADD_PENDING_REASON);
    }
    await user.click(suggest());
    expect(editor()).toHaveValue("note");
    await user.click(cancel());
    await user.click(single());
    await user.click(review());
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Discard comment" }),
    ).toBeNull();
    expect(writes.draft).toHaveBeenCalledTimes(1);
    expect(writes.thread).not.toHaveBeenCalled();

    await act(async () => add.reject(new Error("add refused")));
    await waitFor(() => expect(editor()).not.toHaveAttribute("readonly"));
    expect(editor()).toHaveValue("note");
    for (const control of [suggest(), single(), review(), cancel()])
      expect(control).not.toHaveAttribute("aria-disabled");
    await user.click(suggest());
    const filled = (editor() as HTMLTextAreaElement).value;
    expect(filled).toContain("line two");
    expect(filled).toContain("```suggestion");
    await user.click(cancel());
    const idle = await screen.findByRole("dialog", {
      name: "Discard this comment?",
    });
    expect(
      within(idle).getByText("What you've written will be lost."),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  // Controls: drop the clear from the guard's close; the field holds "note".
  // Drop the composer's `sendingBody`; the in-flight body is missing.
  it("Escape mid-add says the add carries on; a confirmed discard leaves nothing to hand back when it fails", async () => {
    const add = heldAdd();
    const { onClose } = renderComposer("github", "new", 2);
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(editor());
    await user.keyboard("note");
    await user.click(review());
    await waitFor(() => expect(writes.draft).toHaveBeenCalledTimes(1));
    await user.click(editor());
    await user.keyboard("{Escape}");
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this comment?",
    });
    expect(
      within(prompt).getByText(
        "It's already being added and will still be added. If that fails, this comment won't come back.",
      ),
    ).toBeInTheDocument();
    await user.click(
      within(prompt).getByRole("button", { name: "Discard comment" }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    await act(async () => add.reject(new Error("add refused")));
    await waitFor(() => expect(editor()).not.toHaveAttribute("readonly"));
    expect(editor()).toHaveValue("");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("review composer ranges, per provider", () => {
  const ranges: [string, number, number][] = [
    ["patch to gap", 2, 20],
    ["gap to patch", 20, 32],
    ["two hunks", 2, 32],
  ];
  for (const [name, from, to] of ranges)
    it(`github refuses a range leaving one hunk: ${name}`, async () => {
      renderComposer("github", "new", to, from);
      expectHeld(OFF_PATCH_REVIEW_REASON.range);
      await typeAndSubmit();
      expect(writes.thread).not.toHaveBeenCalled();
    });

  it("github posts a range inside one hunk", async () => {
    renderComposer("github", "old", 3, 1);
    await typeAndSubmit();
    expect(writes.thread).toHaveBeenCalledTimes(1);
  });

  for (const provider of ["gitlab", "bitbucket"] as const) {
    it(`${provider} posts a range whose end is a patch line, across hunks`, async () => {
      renderComposer(provider, "new", 32, 2);
      await typeAndSubmit();
      expect(writes.thread).toHaveBeenCalledTimes(1);
    });

    it(`${provider} posts a range starting in a gap`, async () => {
      renderComposer(provider, "new", 32, 20);
      await typeAndSubmit();
      expect(writes.thread).toHaveBeenCalledTimes(1);
    });

    it(`${provider} refuses a range ending in a gap, with the line sentence`, async () => {
      renderComposer(provider, "new", 20, 2);
      expectHeld(OFF_PATCH_REVIEW_REASON.line);
      await typeAndSubmit();
      expect(writes.thread).not.toHaveBeenCalled();
    });
  }
});

describe("commit line composer: patch-only lines on every provider", () => {
  const COMMIT_OFF = "This line isn't in the commit's diff for this file.";
  function renderCommitComposer(
    provider: Provider,
    line: number,
    patchOnly: boolean,
    fromLine?: number,
  ) {
    render(
      wrap(
        <CommitLineComposer
          repoPath="/repo"
          sha={"abcdef0123".repeat(4)}
          path="f.txt"
          side="new"
          line={line}
          fromLine={fromLine}
          provider={provider}
          fileSection={SECTION}
          onClose={() => undefined}
          lens="origin"
          patchOnly={patchOnly}
        />,
      ),
    );
  }
  const comment = () => screen.getByRole("button", { name: "Comment" });

  for (const provider of PROVIDERS)
    it(`${provider}: a gap line is refused with the commit's reason`, async () => {
      renderCommitComposer(provider, 20, true);
      expect(comment()).toHaveAccessibleDescription(COMMIT_OFF);
      await typeAndSubmit();
      expect(writes.commit).not.toHaveBeenCalled();
    });

  for (const provider of ["gitlab", "bitbucket"] as const) {
    it(`${provider}: a patch line posts`, async () => {
      renderCommitComposer(provider, 2, true);
      await typeAndSubmit();
      expect(writes.commit).toHaveBeenCalledTimes(1);
    });

    it(`${provider}: without patchOnly (History) a gap line still posts`, async () => {
      renderCommitComposer(provider, 20, false);
      await typeAndSubmit();
      expect(writes.commit).toHaveBeenCalledTimes(1);
    });

    it(`${provider}: a range of two patch lines across hunks posts`, async () => {
      renderCommitComposer(provider, 32, true, 2);
      await typeAndSubmit();
      expect(writes.commit).toHaveBeenCalledTimes(1);
      expect(writes.commit).toHaveBeenCalledWith(
        provider === "gitlab"
          ? expect.objectContaining({ line: 32, startLine: 2 })
          : expect.not.objectContaining({ startLine: expect.anything() }),
      );
    });
  }

  it("github: the line after the last hunk is refused, the hunk's last line posts", async () => {
    renderCommitComposer("github", 34, false);
    expect(comment()).toHaveAccessibleDescription(COMMIT_OFF);
    await typeAndSubmit();
    expect(writes.commit).not.toHaveBeenCalled();
    cleanup();
    renderCommitComposer("github", 33, false);
    await typeAndSubmit();
    expect(writes.commit).toHaveBeenCalledWith(
      expect.objectContaining({ line: 33, position: 9 }),
    );
  });

  /** A binary-to-text typechange's two sections, joined under one path. */
  const JOINED =
    "diff --git a/p b/p\ndeleted file mode 120000\nindex 1111111..0000000\n--- a/p\n+++ /dev/null\n" +
    "@@ -1 +0,0 @@\n-target\n\\ No newline at end of file\n" +
    "diff --git a/p b/p\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/p\n" +
    "@@ -0,0 +1,3 @@\n+a\n+b\n+c\n";

  it("github: line and position round-trip over exactly the lines a hunk holds", () => {
    for (const section of [SECTION, JOINED, TRUNCATED]) {
      const mapped: number[] = [];
      for (let line = 1; line <= 40; line++) {
        const position = positionFromLine(section, line);
        if (position === null) continue;
        mapped.push(line);
        expect(lineFromPosition(section, position)).toBe(line);
      }
      // The lines with a position are the ones the diff draws.
      expect(mapped).toEqual([...newSideLines(section)]);
      for (let position = 1; position <= 20; position++) {
        const line = lineFromPosition(section, position);
        if (line !== null)
          expect(positionFromLine(section, line)).toBe(position);
      }
    }
    // Past the last hunk, and where the joined section's second file header
    // sits in a walk that counts it, no position maps to a line.
    expect(lineFromPosition(SECTION, 10)).toBeNull();
    expect(lineFromPosition(JOINED, 3)).toBeNull();
    expect(lineFromPosition(JOINED, 7)).toBeNull();
    // A hunk cut short ends at the text's end: nothing past `+new` has a row.
    expect(lineFromPosition(TRUNCATED, 2)).toBe(1);
    expect(lineFromPosition(TRUNCATED, 3)).toBeNull();
    expect(positionFromLine(TRUNCATED, 2)).toBeNull();
    expect([...newSideLines(TRUNCATED)]).toEqual([1]);
  });

  it("github: positions in a joined typechange section skip the second file's header", () => {
    const joined = JOINED;
    expect(positionFromLine(joined, 1)).toBe(4);
    expect(positionFromLine(joined, 2)).toBe(5);
    expect(positionFromLine(joined, 3)).toBe(6);
    expect(positionFromLine(joined, 4)).toBeNull();
    // The first section's lines keep their positions.
    expect(positionFromLine(SECTION, 1)).toBe(1);
    expect(positionFromLine(SECTION, 31)).toBe(6);
  });

  it("gitlab: a range starting in a gap is refused, its start named", async () => {
    renderCommitComposer("gitlab", 32, true, 20);
    expect(comment()).toHaveAccessibleDescription(
      "This range starts on a line that isn't in the commit's diff for this file.",
    );
    await typeAndSubmit();
    expect(writes.commit).not.toHaveBeenCalled();
  });

  it("bitbucket: a range starting in a gap posts at its end line", async () => {
    renderCommitComposer("bitbucket", 32, true, 20);
    await typeAndSubmit();
    expect(writes.commit).toHaveBeenCalledWith(
      expect.not.objectContaining({ startLine: expect.anything() }),
    );
  });

  it("gitlab: without patchOnly (History) a range starting in a gap posts", async () => {
    renderCommitComposer("gitlab", 32, false, 20);
    await typeAndSubmit();
    expect(writes.commit).toHaveBeenCalledWith(
      expect.objectContaining({ line: 32, startLine: 20 }),
    );
  });
});

describe("comment composers held while their own write runs", () => {
  const client = new QueryClient();
  const hosted = (node: ReactNode) => (
    <QueryClientProvider client={client}>
      {node}
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
  const commitComposer = (line: number, onClose: () => void) =>
    hosted(
      <CommitLineComposer
        repoPath="/repo"
        sha={"abcdef0123".repeat(4)}
        path="f.txt"
        side="new"
        line={line}
        provider="github"
        fileSection={SECTION}
        onClose={onClose}
        lens="origin"
        patchOnly
      />,
    );
  const comment = () => screen.getByRole("button", { name: "Comment" });
  const cancel = () => screen.getByRole("button", { name: "Cancel" });

  // Controls: Comment's reason back to `disabledReason ?? (…)`; Cancel back to
  // a plain `<Button disabled>`. Each fails a held assertion.
  it("a commit line composer's Comment and Cancel hold with the post's reason, focus kept", async () => {
    const onClose = vi.fn();
    const view = render(commitComposer(2, onClose));
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(editor());
    await user.keyboard("note");
    comment().focus();
    writes.commitPending = true;
    view.rerender(commitComposer(2, onClose));
    for (const control of [comment(), cancel()]) {
      expect(control).toHaveAttribute("aria-disabled", "true");
      expect(control).not.toBeDisabled();
      expect(control).toHaveAccessibleDescription(COMMENT_POST_PENDING_REASON);
    }
    expect(comment()).toHaveFocus();
    await user.click(cancel());
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Discard comment" }),
    ).toBeNull();
    writes.commitPending = false;
    view.rerender(commitComposer(2, onClose));
    expect(comment()).toHaveFocus();
    expect(comment()).not.toHaveAttribute("aria-disabled");
    expect(comment()).not.toBeDisabled();
  });

  it("the post's reason outranks a refused line's", async () => {
    const view = render(commitComposer(20, vi.fn()));
    const user = userEvent.setup();
    await user.click(editor());
    await user.keyboard("note");
    writes.commitPending = true;
    view.rerender(commitComposer(20, vi.fn()));
    expect(comment()).toHaveAccessibleDescription(COMMENT_POST_PENDING_REASON);
  });

  const draftCard = () =>
    hosted(
      <DraftCommentCard
        repoPath="/repo"
        lens="origin"
        number={7}
        draft={{
          id: "d1",
          path: "f.txt",
          line: 2,
          side: "new",
          body: "draft body",
          createdAt: "2026-11-01T10:00:00Z",
        }}
      />,
    );
  const save = () => screen.getByRole("button", { name: "Save" });

  // Controls: `reason={null}` on Save fails the held assertions; the reason
  // passed unconditionally fails the idle Save's.
  it("a comment edit's Save and Cancel hold with the save's reason; focus lands on Save", async () => {
    const view = render(draftCard());
    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: "Edit pending comment" }),
    );
    await user.click(editor());
    await user.keyboard(" more");
    expect(editor()).toHaveFocus();
    writes.updatePending = true;
    view.rerender(draftCard());
    for (const control of [save(), cancel()]) {
      expect(control).toHaveAttribute("aria-disabled", "true");
      expect(control).toHaveAccessibleDescription(COMMENT_EDIT_PENDING_REASON);
    }
    expect(save()).toHaveFocus();
  });

  it("an idle edit with unchanged text keeps Save natively disabled, with no reason", async () => {
    render(draftCard());
    const user = userEvent.setup();
    await user.click(
      screen.getByRole("button", { name: "Edit pending comment" }),
    );
    expect(save()).toBeDisabled();
    expect(save()).not.toHaveAttribute("aria-disabled");
    expect(save()).not.toHaveAccessibleDescription(COMMENT_EDIT_PENDING_REASON);
  });
});

// ------------------------------------------------ the in-diff editor markers

const threadRow = (over: Partial<PrThreadOut>): PrThreadOut => ({
  author: "someone",
  authorAvatarUrl: "",
  state: "",
  body: "",
  date: "2026-01-01T00:00:00Z",
  id: "",
  url: "",
  viewerDidAuthor: false,
  isMinimized: false,
  minimizedReason: "",
  reviewId: "",
  ...over,
});
const thread: ReviewThreadOut = {
  id: "T_1",
  reviewId: "",
  path: "f.txt",
  line: 2,
  startLine: 0,
  side: "new",
  isResolved: false,
  isOutdated: false,
  diffHunk: "",
  comments: [threadRow({ id: "N_1", body: "Look at this line" })],
};

/** Renders `node` inside a diff anchor row, or bare. */
const inAnchor = (node: ReactNode, anchored: boolean) =>
  anchored ? <div data-diff-anchor="layout">{node}</div> : node;

describe("editors open inside a diff hold the layout probe", () => {
  for (const anchored of [true, false])
    it(`a thread Reply box ${anchored ? "inside" : "outside"} a diff anchor`, async () => {
      const user = userEvent.setup();
      render(
        wrap(
          inAnchor(
            <ReviewThreadCard
              thread={thread}
              expanded
              onToggleExpand={() => undefined}
              onReply={async () => undefined}
            />,
            anchored,
          ),
        ),
      );
      expect(lineComposerOpen()).toBe(false);
      await user.click(screen.getByRole("button", { name: "Reply…" }));
      expect(lineComposerOpen()).toBe(anchored);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(lineComposerOpen()).toBe(false);
    });

  for (const anchored of [true, false])
    it(`a pending draft's Edit ${anchored ? "inside" : "outside"} a diff anchor`, async () => {
      const user = userEvent.setup();
      render(
        wrap(
          inAnchor(
            <DraftCommentCard
              repoPath="/repo"
              lens="origin"
              number={7}
              draft={{
                id: "d1",
                path: "f.txt",
                line: 2,
                side: "new",
                body: "draft body",
                createdAt: "2026-11-01T10:00:00Z",
              }}
            />,
            anchored,
          ),
        ),
      );
      expect(lineComposerOpen()).toBe(false);
      await user.click(
        screen.getByRole("button", { name: "Edit pending comment" }),
      );
      expect(lineComposerOpen()).toBe(anchored);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await act(async () => undefined);
      expect(lineComposerOpen()).toBe(false);
    });
});
