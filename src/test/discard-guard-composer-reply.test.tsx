// A review thread's Reply box: Cancel asks before dropping a typed reply,
// closes an empty one at once, and Escape in the box never closes it.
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
import { ReviewThreadCard } from "@/features/pulls/ReviewThreads";
import { forgeStatus } from "@/lib/git/api";
import type {
  ForgeStatus,
  PrThreadOut,
  ReviewThreadOut,
} from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";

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

const SECTION =
  "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n" +
  "@@ -1,3 +1,3 @@\n line 1\n-line 2\n+line two\n line 3\n";
const FILE = createDiffFile("f.txt", SECTION) as DiffFile;

const row: PrThreadOut = {
  author: "someone",
  authorAvatarUrl: "",
  state: "",
  body: "Look at this line",
  date: "2026-01-01T00:00:00Z",
  id: "N_1",
  url: "",
  viewerDidAuthor: false,
  isMinimized: false,
  minimizedReason: "",
  reviewId: "",
};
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
  comments: [row],
};

/** The card bare, or in a kept anchor row on line 2 whose key `remount`
 *  changes, as a rebuild of the diff rows would. */
function mount(anchored: boolean) {
  const keep: EditorKeep = createEditorKeep();
  const onReply = vi.fn(async () => undefined);
  const client = new QueryClient();
  const ui = (n: string) => {
    const card = (
      <ReviewThreadCard
        thread={thread}
        expanded
        onToggleExpand={() => undefined}
        onReply={onReply}
      />
    );
    return (
      <QueryClientProvider client={client}>
        {anchored ? (
          <KeptRow
            key={n}
            keep={keep}
            kind="anchor"
            side="new"
            line={2}
            file={FILE}
            record="rec-1"
          >
            {card}
          </KeptRow>
        ) : (
          card
        )}
        <ConfirmDialogHost />
      </QueryClientProvider>
    );
  };
  const view = render(ui("1"));
  return {
    onReply,
    user: userEvent.setup(),
    remount: (n: string) => view.rerender(ui(n)),
  };
}

const box = () =>
  screen.queryByRole<HTMLTextAreaElement>("textbox", {
    name: "Reply to review thread",
    hidden: true,
  });
const cancel = () => screen.getByRole("button", { name: "Cancel" });
const prompts = () => screen.queryAllByRole("dialog", { name: /^Discard/ });

async function openReply(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Reply…" }));
  const field = box();
  expect(field).not.toBeNull();
  return field as HTMLTextAreaElement;
}

describe.each([true, false])("a thread Reply, anchored: %s", (anchored) => {
  it("closes an empty or whitespace-only reply on Cancel with no prompt", async () => {
    const { user, onReply } = mount(anchored);
    await openReply(user);
    await user.click(cancel());
    expect(prompts()).toHaveLength(0);
    expect(box()).toBeNull();
    const field = await openReply(user);
    await user.type(field, "   ");
    await user.click(cancel());
    expect(prompts()).toHaveLength(0);
    expect(box()).toBeNull();
    expect(onReply).not.toHaveBeenCalled();
  });

  it("asks before dropping a typed reply; Keep editing leaves the box, its text and focus on Cancel", async () => {
    const { user, onReply } = mount(anchored);
    const field = await openReply(user);
    await user.type(field, "On second thought");
    const cancelButton = cancel();
    await user.click(cancelButton);
    await waitFor(() => expect(prompts()).toHaveLength(1));
    expect(prompts()[0]).toHaveTextContent("Discard this comment?");
    expect(
      screen.getByRole("button", { name: "Discard comment" }),
    ).toBeTruthy();
    expect(box()).toBe(field);
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(prompts()).toHaveLength(0));
    expect(box()).toBe(field);
    expect(field).toHaveValue("On second thought");
    await waitFor(() => expect(document.activeElement).toBe(cancelButton));
    expect(onReply).not.toHaveBeenCalled();
  });

  it("Discard comment closes the box, and a reopened Reply is empty", async () => {
    const { user, onReply } = mount(anchored);
    const field = await openReply(user);
    await user.type(field, "On second thought");
    await user.click(cancel());
    await user.click(
      await screen.findByRole("button", { name: "Discard comment" }),
    );
    await waitFor(() => expect(box()).toBeNull());
    expect(prompts()).toHaveLength(0);
    expect(await openReply(user)).toHaveValue("");
    expect(onReply).not.toHaveBeenCalled();
  });

  it("Escape in the box neither prompts nor closes it", async () => {
    const { user } = mount(anchored);
    const field = await openReply(user);
    await user.type(field, "Still writing");
    fireEvent.keyDown(field, { key: "Escape" });
    await user.keyboard("{Escape}");
    expect(prompts()).toHaveLength(0);
    expect(box()).toBe(field);
    expect(field).toHaveValue("Still writing");
  });

  // Control: drop `readOnly={replyBusy}`; first failure: the field has no
  // readonly attribute.
  it("is read-only while the reply posts, so nothing typed meanwhile is lost", async () => {
    const { user, onReply } = mount(anchored);
    let fail: (e: Error) => void = () => undefined;
    onReply.mockImplementationOnce(
      () =>
        new Promise<undefined>((_, reject) => {
          fail = reject;
        }),
    );
    const field = await openReply(user);
    await user.type(field, "Sent");
    await user.click(screen.getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(onReply).toHaveBeenCalledTimes(1));
    expect(field).toHaveAttribute("readonly");
    await user.type(field, " more");
    expect(field).toHaveValue("Sent");
    fail(new Error("reply failed"));
    await waitFor(() => expect(field).not.toHaveAttribute("readonly"));
    expect(box()).toBe(field);
    expect(field).toHaveValue("Sent");
  });
});

describe("a kept thread Reply across a rebuild of its rows", () => {
  it("Keep editing keeps its record: the rebuilt row reopens it with the text", async () => {
    const { user, remount } = mount(true);
    const field = await openReply(user);
    await user.type(field, "Kept through it");
    await user.click(cancel());
    await user.click(
      await screen.findByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(prompts()).toHaveLength(0));
    remount("2");
    await waitFor(() => expect(box()).not.toBeNull());
    expect(box()).not.toBe(field);
    expect(box()).toHaveValue("Kept through it");
  });

  it("rebuilt under its prompt, the box takes focus back and keeps it", async () => {
    const { user, remount } = mount(true);
    const field = await openReply(user);
    await user.type(field, "Kept through it");
    // The prompt is asked with focus still in the field.
    fireEvent.click(cancel());
    await waitFor(() =>
      expect(prompts()[0]?.contains(document.activeElement)).toBe(true),
    );
    remount("2");
    const rebuilt = box();
    expect(rebuilt).not.toBe(field);
    expect(rebuilt).toHaveFocus();
    expect(rebuilt?.selectionStart).toBe("Kept through it".length);
    await waitFor(() => expect(prompts()).toHaveLength(0));
    expect(rebuilt).toHaveFocus();
    expect(rebuilt).toHaveValue("Kept through it");
  });

  it("rebuilt under its prompt, a labelled control that had focus takes it back", async () => {
    const { user, remount } = mount(true);
    await user.type(await openReply(user), "Kept through it");
    const bold = screen.getByRole("button", { name: /^Bold/ });
    bold.focus();
    fireEvent.click(cancel());
    await waitFor(() =>
      expect(prompts()[0]?.contains(document.activeElement)).toBe(true),
    );
    remount("2");
    await waitFor(() => expect(prompts()).toHaveLength(0));
    const twin = screen.getByRole("button", { name: /^Bold/ });
    expect(twin).not.toBe(bold);
    expect(twin).toHaveFocus();
  });

  it("Discard comment forgets its record: the rebuilt row shows no Reply box", async () => {
    const { user, remount } = mount(true);
    const field = await openReply(user);
    await user.type(field, "Gone after this");
    await user.click(cancel());
    await user.click(
      await screen.findByRole("button", { name: "Discard comment" }),
    );
    await waitFor(() => expect(box()).toBeNull());
    remount("2");
    expect(box()).toBeNull();
    expect(screen.getByRole("button", { name: "Reply…" })).toBeTruthy();
  });
});
