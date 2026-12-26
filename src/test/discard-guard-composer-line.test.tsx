// The diff line-comment composers (a pull request's review composer and the
// commit composer): Cancel and Escape ask before dropping typed text, every
// close forgets the kept draft first, and the composer keeps its Escape.
import type { DiffFile } from "@git-diff-view/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { createDiffFile } from "@/features/diff/DiffSurface";
import {
  createEditorKeep,
  type EditorKeep,
  KeptRow,
} from "@/features/diff/editor-keep";
import { CommitLineComposer } from "@/features/pulls/CommitComments";
import { ReviewComposer } from "@/features/pulls/ReviewComposer";
import { forgeStatus } from "@/lib/git/api";
import type { ForgeStatus } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";

const writes = vi.hoisted(() => ({
  thread: vi.fn(async () => undefined),
  draft: vi.fn(async () => undefined),
  commit: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useCreateReviewThread: () => ({ mutateAsync: writes.thread }),
  useCreateCommitComment: () => ({
    mutateAsync: writes.commit,
    isPending: false,
  }),
}));
vi.mock("@/lib/pulls/review-drafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/review-drafts")>()),
  surelyNoDrafts: async () => true,
  useAddReviewDraft: () => ({ mutateAsync: writes.draft }),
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

/** Two hunks over a gap: lines 1-3 and 31-33 on both sides. */
const SECTION =
  "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n" +
  "@@ -1,3 +1,3 @@\n line 1\n-line 2\n+line two\n line 3\n" +
  "@@ -31,3 +31,3 @@\n line 31\n-line 32\n+line thirty-two\n line 33\n";
const FILE = createDiffFile("f.txt", SECTION) as DiffFile;

type Kind = "review" | "commit";

/** A composer in a kept widget row on line 2, so its record can be read. */
function mount(kind: Kind, draftCount = 0) {
  const keep: EditorKeep = createEditorKeep();
  keep.rowsReplaced(FILE, "unified", "rec-1");
  const onClose = vi.fn();
  const composer =
    kind === "review" ? (
      <ReviewComposer
        repoPath="/repo"
        number={7}
        path="f.txt"
        side="new"
        line={2}
        provider="gitlab"
        fileSection={SECTION}
        draftCount={draftCount}
        canCreateThread
        lens="origin"
        onClose={onClose}
        headPending={null}
      />
    ) : (
      <CommitLineComposer
        repoPath="/repo"
        sha={"abcdef0123".repeat(4)}
        path="f.txt"
        side="new"
        line={2}
        provider="gitlab"
        fileSection={SECTION}
        onClose={onClose}
        lens="origin"
        patchOnly={false}
      />
    );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <KeptRow
        keep={keep}
        kind="widget"
        side="new"
        line={2}
        file={FILE}
        record="rec-1"
      >
        {composer}
      </KeptRow>
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  return { keep, onClose, user: userEvent.setup() };
}

const editor = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const cancel = () => screen.getByRole("button", { name: "Cancel" });
const prompts = () => screen.queryAllByRole("dialog", { name: /^Discard/ });

async function expectPrompt() {
  await waitFor(() => expect(prompts()).toHaveLength(1));
  expect(prompts()[0]).toHaveTextContent("Discard this comment?");
}

async function answer(
  user: ReturnType<typeof userEvent.setup>,
  label: "Keep editing" | "Discard comment",
) {
  await user.click(await screen.findByRole("button", { name: label }));
  await waitFor(() => expect(prompts()).toHaveLength(0));
}

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  vi.clearAllMocks();
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: false,
  } as unknown as ForgeStatus);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each<Kind>(["review", "commit"])("the %s line composer", (kind) => {
  it("closes an empty or whitespace-only body at once, on Cancel and on Escape", async () => {
    const { onClose, user } = mount(kind);
    await user.click(cancel());
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(editor());
    await user.keyboard("   {Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(prompts()).toHaveLength(0);
  });

  // Control: drop `forget()` from the guarded close; first failure: the
  // record is null.
  it("asks on Cancel; Keep editing keeps text, record and focus; Discard comment closes once", async () => {
    const { keep, onClose, user } = mount(kind);
    await user.click(editor());
    await user.keyboard("kept");
    expect(keep.widgetRecord()).not.toBeNull();
    await user.click(cancel());
    await expectPrompt();
    expect(onClose).not.toHaveBeenCalled();
    await answer(user, "Keep editing");
    expect(editor()).toHaveValue("kept");
    expect(keep.widgetRecord()).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(cancel()));
    await user.click(cancel());
    await expectPrompt();
    await answer(user, "Discard comment");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(keep.widgetRecord()).toBeNull();
  });

  // Control: the Escape arm back to `onClose()`; first failure: onClose
  // not called.
  it("asks on Escape; Keep editing returns focus to the field", async () => {
    const { onClose, user } = mount(kind);
    await user.click(editor());
    await user.keyboard("kept{Escape}");
    await expectPrompt();
    expect(onClose).not.toHaveBeenCalled();
    await answer(user, "Keep editing");
    await waitFor(() => expect(document.activeElement).toBe(editor()));
    expect(editor()).toHaveValue("kept");
    await user.keyboard("{Escape}");
    await expectPrompt();
    await answer(user, "Discard comment");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  // Control: drop the `!e.repeat` gate; first failure on the prompt or
  // onClose count.
  it("owns its Escape: prevented, never bubbled, and a held repeat neither closes nor asks again", async () => {
    const { onClose, user } = mount(kind);
    const box = editor();
    const bubbled = vi.fn();
    window.addEventListener("keydown", bubbled);
    document.addEventListener("keydown", bubbled);
    try {
      expect(fireEvent.keyDown(box, { key: "Escape" })).toBe(false);
      expect(onClose).toHaveBeenCalledTimes(1);
      await user.click(box);
      await user.keyboard("kept");
      bubbled.mockClear();
      expect(fireEvent.keyDown(box, { key: "Escape", repeat: true })).toBe(
        false,
      );
      expect(prompts()).toHaveLength(0);
      expect(fireEvent.keyDown(box, { key: "Escape" })).toBe(false);
      await expectPrompt();
      // The prompt is modal, so the field is out of the accessibility tree.
      fireEvent.keyDown(box, { key: "Escape", repeat: true });
      expect(prompts()).toHaveLength(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(bubbled.mock.calls.filter(([e]) => e.target === box)).toHaveLength(
        0,
      );
    } finally {
      window.removeEventListener("keydown", bubbled);
      document.removeEventListener("keydown", bubbled);
    }
    await answer(user, "Keep editing");
  });
});

describe("the review line composer", () => {
  it("counts an inserted suggestion as text", async () => {
    const { onClose, user } = mount("review");
    await user.click(screen.getByRole("button", { name: "Add suggestion" }));
    expect(editor().value).toContain("```suggestion");
    await user.click(cancel());
    await expectPrompt();
    expect(onClose).not.toHaveBeenCalled();
    await answer(user, "Keep editing");
  });

  it("posts and closes on mod+Enter with no prompt", async () => {
    const { onClose, user } = mount("review");
    await user.click(editor());
    await user.keyboard("kept{Control>}{Enter}{/Control}");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(writes.thread).toHaveBeenCalledTimes(1);
    expect(prompts()).toHaveLength(0);
  });

  // Control: close through `guard.requestClose()` after the post; first
  // failure: onClose not called.
  it("posts and closes on Add single comment with no prompt", async () => {
    const { keep, onClose, user } = mount("review");
    await user.click(editor());
    await user.keyboard("kept");
    await user.click(
      screen.getByRole("button", { name: "Add single comment" }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(writes.thread).toHaveBeenCalledTimes(1);
    expect(keep.widgetRecord()).toBeNull();
    expect(prompts()).toHaveLength(0);
  });

  // Control: close with `onClose()` alone, keeping the record; first failure:
  // the record is not null.
  it("adds and closes on Add to review with no prompt", async () => {
    const { keep, onClose, user } = mount("review", 1);
    await user.click(editor());
    await user.keyboard("kept");
    await user.click(screen.getByRole("button", { name: "Add to review" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(writes.draft).toHaveBeenCalledTimes(1);
    expect(keep.widgetRecord()).toBeNull();
    expect(prompts()).toHaveLength(0);
  });

  // Control: restore the `!pending &&` arm of isDirty; first failure: no
  // prompt.
  it("asks on Escape mid-add; Keep editing, then a failed add keeps the text", async () => {
    let fail: (e: Error) => void = () => undefined;
    writes.draft.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const { keep, onClose, user } = mount("review");
    await user.click(editor());
    await user.keyboard("kept");
    await user.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(writes.draft).toHaveBeenCalled());
    fireEvent.keyDown(editor(), { key: "Escape" });
    await expectPrompt();
    expect(onClose).not.toHaveBeenCalled();
    await answer(user, "Keep editing");
    fail(new Error("add failed"));
    await waitFor(() => expect(editor()).not.toHaveAttribute("readonly"));
    expect(editor()).toHaveValue("kept");
    expect(keep.widgetRecord()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  // Control: drop `readOnly={pending}`; first failure: the field has no
  // readonly attribute.
  it("is read-only mid-add: focus stays, typing and formatting change nothing", async () => {
    writes.draft.mockImplementationOnce(() => new Promise(() => undefined));
    const { user } = mount("review", 1);
    await user.click(editor());
    await user.keyboard("kept{Control>}{Enter}{/Control}");
    await waitFor(() => expect(writes.draft).toHaveBeenCalled());
    // A keyboard submission enters the pending state with focus kept, before
    // any click could put it back.
    expect(document.activeElement).toBe(editor());
    expect(editor()).toHaveAttribute("readonly");
    await user.click(editor());
    expect(document.activeElement).toBe(editor());
    await user.keyboard(" more");
    expect(editor().value).toBe("kept");
    const bold = screen.getByRole("button", { name: /^Bold/ });
    expect(bold).toHaveAttribute("aria-disabled", "true");
    await user.click(bold);
    expect(editor().value).toBe("kept");
    expect(document.activeElement).toBe(editor());
  });
});

describe("the commit line composer", () => {
  it("posts and closes on Comment with no prompt", async () => {
    const { onClose, user } = mount("commit");
    await user.click(editor());
    await user.keyboard("kept");
    await user.click(screen.getByRole("button", { name: "Comment" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(writes.commit).toHaveBeenCalledTimes(1);
    expect(prompts()).toHaveLength(0);
  });
});
