// Discussion reply box: Cancel and the Reply toggles ask before dropping typed
// text, the own post holds every close, and focus lands on the comment's Reply.
// The Delete confirm deletes only the discussion it was opened on.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { DiscussionView } from "@/features/discussions/DiscussionView";
import {
  ghDiscussionAddComment,
  ghDiscussionDelete,
  ghDiscussionReactions,
  ghDiscussionView,
} from "@/lib/git/api";
import type { DiscussionComment, DiscussionDetails } from "@/lib/git/types";
import { COMMENT_POST_PENDING_REASON } from "@/lib/offline-writes";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  ghDiscussionView: vi.fn(),
  ghDiscussionReactions: vi.fn(),
  ghDiscussionAddComment: vi.fn(),
  ghDiscussionDelete: vi.fn(),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

// jsdom has no layout: the editors scroll themselves into view on focus.
Element.prototype.scrollIntoView = vi.fn();

const realAsk = useConfirm.getState().ask;

const comment = (id: string, body: string): DiscussionComment => ({
  id,
  author: "someone",
  body,
  date: "2026-01-01T00:00:00Z",
  url: "",
  viewerDidAuthor: false,
  isMinimized: false,
  minimizedReason: "",
  upvoteCount: 0,
  viewerHasUpvoted: false,
  isAnswer: false,
  replies: [],
});

const discussion = (n: number): DiscussionDetails => ({
  id: `D_${n}`,
  number: n,
  title: `Discussion ${n}`,
  body: "Opening post",
  url: "",
  author: "someone",
  createdAt: "2026-01-01T00:00:00Z",
  categoryName: "General",
  categoryEmoji: "",
  isAnswerable: false,
  isAnswered: false,
  upvoteCount: 0,
  viewerHasUpvoted: false,
  locked: false,
  activeLockReason: null,
  closed: false,
  stateReason: null,
  labels: [],
  comments: [
    comment(`c${n}a`, `First comment of ${n}`),
    comment(`c${n}b`, `Second comment of ${n}`),
  ],
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (n: number) => (
    <QueryClientProvider client={client}>
      <DiscussionView repoPath="C:/repo" number={n} />
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
  const view = render(ui(7));
  return {
    user: userEvent.setup(),
    show: (n: number) => view.rerender(ui(n)),
  };
}

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(ghDiscussionView).mockImplementation(async (_repo, n) =>
    discussion(n),
  );
  vi.mocked(ghDiscussionReactions).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(ghDiscussionAddComment).mockReset();
  // A delete stays in flight unless a case settles it.
  vi.mocked(ghDiscussionDelete)
    .mockReset()
    .mockImplementation(() => new Promise(() => undefined));
});

/** Each comment's Reply toggle, read before any box opens (its own submit is
 *  also named Reply); the toggles never unmount. */
async function toggles(n = 7) {
  await screen.findByText(`Second comment of ${n}`);
  const [first, second] = screen.getAllByRole("button", { name: "Reply" });
  return { first, second };
}
const box = () =>
  screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Write a reply" });
const cancel = () => screen.getByRole("button", { name: "Cancel" });
const prompts = () => screen.queryAllByRole("dialog", { name: /^Discard/ });
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

/** A key meant for the prompt reaches it only once it holds focus. */
async function promptTakesFocus() {
  const prompt = await screen.findByRole("dialog", {
    name: "Discard this comment?",
  });
  await waitFor(() =>
    expect(prompt).toContainElement(document.activeElement as HTMLElement),
  );
  return prompt;
}
const answer = async (
  user: ReturnType<typeof userEvent.setup>,
  name: "Keep editing" | "Discard comment",
) => {
  const prompt = await promptTakesFocus();
  await user.click(within(prompt).getByRole("button", { name }));
  await waitFor(() => expect(prompts()).toHaveLength(0));
};
/** Whether the open box sits after `toggle` in document order. */
const boxFollows = (toggle: HTMLElement) =>
  (toggle.compareDocumentPosition(box() as Node) &
    Node.DOCUMENT_POSITION_FOLLOWING) !==
  0;

describe("close paths", () => {
  // Control: Cancel empties the box without asking; the prompt lookup fails.
  it("Cancel over typed text asks; Keep editing keeps it; Discard removes the box", async () => {
    const { user } = mount();
    const { first } = await toggles();
    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    await user.click(cancel());
    await answer(user, "Keep editing");
    expect(box()?.value).toBe("Draft");
    await waitFor(() => expect(document.activeElement).toBe(cancel()));
    await user.click(cancel());
    await answer(user, "Discard comment");
    await waitFor(() => expect(box()).toBeNull());
  });

  // Control: `isDirty` always true; `prompts()` has length 1.
  it("Cancel over an empty or whitespace-only box closes with no prompt", async () => {
    const { user } = mount();
    const { first } = await toggles();
    await user.click(first);
    await user.click(cancel());
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(box()).toBeNull();
    await user.click(first);
    await user.type(box() as HTMLElement, "   ");
    await user.click(cancel());
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(box()).toBeNull();
  });

  // Control: the Reply toggle swaps the box without asking; the prompt lookup
  // fails.
  it("the same comment's Reply over typed text asks; Discard closes", async () => {
    const { user } = mount();
    const { first } = await toggles();
    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    await user.click(first);
    await answer(user, "Discard comment");
    await waitFor(() => expect(box()).toBeNull());
  });

  // Controls: the toggle swaps without asking (prompt lookup fails); a Discard
  // that closes instead of moving reds `boxFollows` (no box).
  it("another comment's Reply asks, then moves an empty box under it", async () => {
    const { user } = mount();
    const { first, second } = await toggles();
    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    await user.click(second);
    await answer(user, "Keep editing");
    expect(box()?.value).toBe("Draft");
    expect(boxFollows(second)).toBe(false);
    await user.click(second);
    await answer(user, "Discard comment");
    await waitFor(() => expect(boxFollows(second)).toBe(true));
    expect(box()?.value).toBe("");
    // Over an empty box the move is at once.
    await user.click(first);
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(boxFollows(second)).toBe(false);
    expect(box()).not.toBeNull();
  });

  // Control: an Escape handler on the box that asks; `prompts()` has length 1.
  it("Escape in the box neither closes nor asks", async () => {
    const { user } = mount();
    const { first } = await toggles();
    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    await user.keyboard("{Escape}");
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(box()?.value).toBe("Draft");
  });
});

describe("own post", () => {
  // Control: `readOnly` dropped from the box; the typed text lands
  // ("Draft more").
  it("holds the box while posting; a landed post removes it, a failed one keeps it", async () => {
    let settle: { resolve: () => void; reject: (e: unknown) => void } = {
      resolve: () => undefined,
      reject: () => undefined,
    };
    vi.mocked(ghDiscussionAddComment).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle = { resolve: () => resolve(undefined as never), reject };
        }),
    );
    const { user } = mount();
    const { first } = await toggles();
    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    await user.keyboard("{Control>}{Enter}{/Control}");
    await user.type(box() as HTMLElement, " more");
    expect(box()?.value).toBe("Draft");
    expect(cancel()).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getAllByText(COMMENT_POST_PENDING_REASON).length,
    ).toBeGreaterThan(0);
    await act(async () => settle.reject({ kind: "network", message: "boom" }));
    await waitFor(() =>
      expect(cancel()).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(box()?.value).toBe("Draft");
    await user.click(cancel());
    await answer(user, "Keep editing");

    await user.click(box() as HTMLElement);
    await user.keyboard("{Control>}{Enter}{/Control}");
    await act(async () => settle.resolve());
    await waitFor(() => expect(box()).toBeNull());
    expect(prompts()).toHaveLength(0);
  });

  // Controls: `submitReply`'s in-flight check ignores the discussion and the
  // target (`if (inFlight !== null) return;`); the second reply never posts.
  // Send B's reply to A's target; the second call names the wrong ids.
  it("a post on one discussion holds nothing on another, and its reply posts", async () => {
    vi.mocked(ghDiscussionAddComment).mockImplementation(
      () => new Promise(() => undefined),
    );
    const { user, show } = mount();
    const { first } = await toggles();
    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    await user.keyboard("{Control>}{Enter}{/Control}");
    show(8);
    const other = await toggles(8);
    await user.click(other.first);
    await user.type(box() as HTMLElement, "Hi");
    expect(box()?.value).toBe("Hi");
    expect(cancel()).not.toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() =>
      expect(ghDiscussionAddComment).toHaveBeenCalledTimes(2),
    );
    expect(vi.mocked(ghDiscussionAddComment).mock.calls[1]).toEqual([
      "C:/repo",
      "D_8",
      "Hi",
      "c8a",
    ]);
  });
});

describe("focus", () => {
  // Control: the close's focus hand-off to the Reply toggle removed; focus
  // lands on <body>.
  it("closing the box lands on its comment's Reply; a retarget lands in the new box", async () => {
    const { user } = mount();
    const { first, second } = await toggles();
    await user.click(first);
    await user.click(cancel());
    await waitFor(() => expect(document.activeElement).toBe(first));

    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    await user.click(cancel());
    await answer(user, "Discard comment");
    await waitFor(() => expect(box()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(first));

    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    await user.click(second);
    await answer(user, "Discard comment");
    await waitFor(() => expect(boxFollows(second)).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(box()));
  });

  // Control: `ignoreHeldEnter` dropped from the toggle; `defaultPrevented` is
  // false.
  it("a held Enter on a Reply toggle is prevented and opens nothing", async () => {
    mount();
    const { first } = await toggles();
    expect(fireEvent.keyDown(first, { key: "Enter", repeat: true })).toBe(
      false,
    );
    await flush();
    expect(box()).toBeNull();
  });
});

describe("double submit", () => {
  // The box's submit button: the chord and the button both enter through
  // `submitReply`, and a button press needs no hand-built modifier flags.
  // Controls: the in-flight check removed, or read from state instead of the
  // ref; the reply posts twice.
  it("two submits in one tick post the reply once", async () => {
    vi.mocked(ghDiscussionAddComment).mockImplementation(
      () => new Promise(() => undefined),
    );
    const { user } = mount();
    const { first, second } = await toggles();
    await user.click(first);
    await user.type(box() as HTMLElement, "Draft");
    const submit = screen
      .getAllByRole("button", { name: "Reply" })
      .find((b) => b !== first && b !== second) as HTMLButtonElement;
    // One act scope: React renders only after both presses, as when two land
    // in the same task.
    act(() => {
      submit.click();
      submit.click();
    });
    await flush();
    expect(ghDiscussionAddComment).toHaveBeenCalledTimes(1);
  });
});

describe("the Delete confirm", () => {
  async function openDelete(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      await screen.findByRole("button", { name: "More actions" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: "Delete discussion" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Delete this discussion?",
    });
    return within(dialog).getByRole("button", { name: "Delete" });
  }
  const closed = () =>
    waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  it("deletes nothing when pressed while it animates out after a switch", async () => {
    const { user, show } = mount();
    // Read already, so the switch back to it paints it at once.
    await toggles(7);
    show(8);
    await toggles(8);
    show(7);
    await toggles(7);
    const confirm = await openDelete(user);
    show(8);
    expect(
      screen.getByRole("heading", { hidden: true, name: /Discussion 8/ }),
    ).toBeInTheDocument();
    expect(confirm.isConnected, "the closing dialog is still up").toBe(true);
    fireEvent.click(confirm);
    await flush();
    expect(ghDiscussionDelete).not.toHaveBeenCalled();
  });

  it("deletes the discussion it was opened on, a failed first try included", async () => {
    vi.mocked(ghDiscussionDelete).mockRejectedValueOnce(new Error("boom"));
    const { user, show } = mount();
    await user.click(await openDelete(user));
    await closed();
    await user.click(await openDelete(user));
    await waitFor(() =>
      expect(vi.mocked(ghDiscussionDelete).mock.calls).toEqual([
        ["C:/repo", "D_7"],
        ["C:/repo", "D_7"],
      ]),
    );
    show(8);
    await toggles(8);
    await closed();
    await user.click(await openDelete(user));
    await waitFor(() =>
      expect(ghDiscussionDelete).toHaveBeenLastCalledWith("C:/repo", "D_8"),
    );
  });
});
