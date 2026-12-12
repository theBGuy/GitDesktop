// Previous reviews, trim: Cancel and any row header ask before an edited trim is
// discarded, the trim holds from the press of its save to the settle, and a
// Cancel close lands focus on the row's "Trim before re-running".
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { ReviewHistory } from "@/features/pulls/ReviewHistory";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import {
  type PersistedReview,
  updateReviewText,
} from "@/lib/pulls/reviews-history";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

const state = vi.hoisted(() => ({ done: [] as PersistedReview[] }));

vi.mock("@/lib/pulls/reviews-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/reviews-history")>()),
  listReviews: vi.fn(async () => state.done),
  listPartialReviews: vi.fn(async () => []),
  updateReviewText: vi.fn(),
  deleteReview: vi.fn(async () => undefined),
  clearReviewsFor: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const REPO = "C:/repos/demo";
const BODY = "The review keeps its current findings.";

function rec(id: string, finishedAt: number): PersistedReview {
  return {
    schemaVersion: 1,
    id,
    kind: "remote",
    ref: "7",
    lens: "origin",
    mode: "general",
    model: `model-${id}`,
    title: "A PR",
    text: `Findings of ${id}.`,
    headSha: "abc",
    startedAt: finishedAt - 1000,
    finishedAt,
  };
}

function deferred() {
  let resolve: () => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mount(user: ReturnType<typeof userEvent.setup>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ReviewHistory repoPath={REPO} lens="origin" prKind="remote" prRef="7" />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  await user.click(
    await screen.findByRole("button", { name: /Previous reviews/ }),
  );
}

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  state.done = [rec("r1", 1_700_000_200_000), rec("r2", 1_700_000_100_000)];
  vi.mocked(updateReviewText).mockReset();
  vi.mocked(updateReviewText).mockImplementation(async (_repo, id, text) => {
    state.done = state.done.map((r) => (r.id === id ? { ...r, text } : r));
  });
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

const header = (id: string) =>
  document.querySelector<HTMLButtonElement>(
    `[data-row="${id}"]`,
  ) as HTMLButtonElement;
const box = () =>
  screen.queryByRole("textbox", {
    name: "Edit the previous review's findings",
  });
const trimButton = () =>
  screen.getByRole("button", { name: "Trim before re-running" });
const cancelButton = () => screen.getByRole("button", { name: "Cancel" });
const prompt = () =>
  screen.queryByRole("dialog", { name: "Discard your changes?" });

async function promptTakesFocus() {
  const dialog = await screen.findByRole("dialog", {
    name: "Discard your changes?",
  });
  await waitFor(() =>
    expect(dialog).toContainElement(document.activeElement as HTMLElement),
  );
  return dialog;
}

async function answer(
  user: ReturnType<typeof userEvent.setup>,
  label: "Keep editing" | RegExp,
) {
  await promptTakesFocus();
  await user.click(screen.getByRole("button", { name: label }));
  await waitFor(() => expect(prompt()).toBeNull());
}

/** Expands r1 and opens its trim with " extra" typed after the stored text. */
async function dirtyTrim(user: ReturnType<typeof userEvent.setup>) {
  await mount(user);
  await user.click(header("r1"));
  await user.click(trimButton());
  await user.type(box() as HTMLElement, " extra");
}

describe("trim", () => {
  // Control: `isDirty: () => false`; red: promptTakesFocus's findByRole.
  it("a dirty Cancel asks with the review sentence; a clean one closes", async () => {
    const user = userEvent.setup();
    await dirtyTrim(user);
    await user.click(cancelButton());
    expect(await promptTakesFocus()).toHaveTextContent(BODY);
    await answer(user, "Keep editing");
    expect(box()).toHaveValue("Findings of r1. extra");

    await user.clear(box() as HTMLElement);
    await user.type(box() as HTMLElement, "  Findings of r1.  ");
    await user.click(cancelButton());
    expect(prompt()).toBeNull();
    expect(box()).toBeNull();
  });

  // Controls: toggleExpand closes and expands directly; red: promptTakesFocus's
  // findByRole. Blur before the ask; red: focus back on the r1 header.
  it("the trimmed row's own header asks; Keep editing keeps it, Discard collapses the row", async () => {
    const user = userEvent.setup();
    await dirtyTrim(user);
    await user.click(header("r1"));
    await promptTakesFocus();
    await answer(user, "Keep editing");
    expect(box()).toHaveValue("Findings of r1. extra");
    expect(header("r1")).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(document.activeElement).toBe(header("r1")));

    await user.click(header("r1"));
    await answer(user, /Discard changes/);
    await waitFor(() =>
      expect(header("r1")).toHaveAttribute("aria-expanded", "false"),
    );
    expect(box()).toBeNull();
  });

  // Control: drop the trim close's follow-up (`then?.()`); red: r2's
  // aria-expanded "true".
  it("another row's header asks; Discard expands that row and focus stays on its header", async () => {
    const user = userEvent.setup();
    await dirtyTrim(user);
    await user.click(header("r2"));
    await answer(user, /Discard changes/);
    await waitFor(() =>
      expect(header("r2")).toHaveAttribute("aria-expanded", "true"),
    );
    expect(header("r1")).toHaveAttribute("aria-expanded", "false");
    expect(box()).toBeNull();
    expect(document.activeElement).toBe(header("r2"));
  });

  // Control: blur before the ask; red: focus back on Cancel.
  it("Keep editing after Cancel returns focus to Cancel", async () => {
    const user = userEvent.setup();
    await dirtyTrim(user);
    await user.click(cancelButton());
    await answer(user, "Keep editing");
    await waitFor(() => expect(document.activeElement).toBe(cancelButton()));
  });

  // No control run.
  it("collapsing Previous reviews keeps the trim and its text, with no prompt", async () => {
    const user = userEvent.setup();
    await dirtyTrim(user);
    const outer = screen.getByRole("button", { name: /Previous reviews/ });
    await user.click(outer);
    expect(prompt()).toBeNull();
    expect(box()).toBeNull();
    await user.click(outer);
    expect(box()).toHaveValue("Findings of r1. extra");
  });

  // Controls: drop the Textarea's `readOnly`; red: the readonly assertion.
  // Drop toggleExpand's `if (trimSending) return;`; red: `prompt()` null. The
  // `ownSave` term is a pin: cannot go red in jsdom (observer pending lands in
  // the same act).
  it("holds from the press of a save to its settle", async () => {
    const user = userEvent.setup();
    const save = deferred();
    vi.mocked(updateReviewText).mockReturnValue(save.promise);
    await dirtyTrim(user);
    // Synchronous press: nothing after it has run yet.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(box()).toHaveAttribute("readonly");
    expect(cancelButton()).toHaveAttribute("aria-disabled", "true");
    expect(cancelButton()).toHaveAccessibleDescription(ACT_PENDING_REASON);
    for (const id of ["r1", "r2"]) {
      expect(header(id)).toHaveAttribute("aria-disabled", "true");
      expect(header(id)).toHaveAccessibleDescription(ACT_PENDING_REASON);
    }
    fireEvent.click(header("r1"));
    fireEvent.click(header("r2"));
    expect(prompt()).toBeNull();
    expect(header("r1")).toHaveAttribute("aria-expanded", "true");
    expect(header("r2")).toHaveAttribute("aria-expanded", "false");
    await act(async () => save.resolve());
    // The save's own settle closes the trim, with no prompt.
    await waitFor(() => expect(box()).toBeNull());
    expect(prompt()).toBeNull();
    expect(header("r1")).not.toHaveAttribute("aria-disabled");
  });

  // No control run.
  it("after Discard, Trim on the same row shows the stored text", async () => {
    const user = userEvent.setup();
    await dirtyTrim(user);
    await user.click(cancelButton());
    await answer(user, /Discard changes/);
    await waitFor(() => expect(box()).toBeNull());
    await user.click(trimButton());
    expect(box()).toHaveValue("Findings of r1.");
  });

  // Control: drop the box's swap ref; red: the focus-in-the-box assertion.
  it("opening the trim puts focus in its box", async () => {
    const user = userEvent.setup();
    await mount(user);
    await user.click(header("r1"));
    await user.click(trimButton());
    await waitFor(() => expect(document.activeElement).toBe(box()));
  });

  // Controls: drop Trim's swap ref, or the editor's `key="trim"`; red: the
  // first focus-on-Trim assertion.
  it("focus lands on Trim before re-running after a clean Cancel, a Discard and a save", async () => {
    const user = userEvent.setup();
    await mount(user);
    await user.click(header("r1"));
    await user.click(trimButton());
    await user.click(cancelButton());
    await waitFor(() => expect(document.activeElement).toBe(trimButton()));

    await user.click(trimButton());
    await user.type(box() as HTMLElement, " more");
    await user.click(cancelButton());
    await answer(user, /Discard changes/);
    await waitFor(() => expect(document.activeElement).toBe(trimButton()));

    // The save's own settle closes the trim with focus on Save.
    await user.click(trimButton());
    await user.type(box() as HTMLElement, " saved");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(box()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trimButton()));
  });

  // No control run.
  it("a rejected save leaves the trim open and editable, and Cancel still asks", async () => {
    const user = userEvent.setup();
    vi.mocked(updateReviewText).mockRejectedValue(new Error("disk"));
    await dirtyTrim(user);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(box()).not.toHaveAttribute("readonly"));
    expect(box()).toHaveValue("Findings of r1. extra");
    await user.click(cancelButton());
    expect(await promptTakesFocus()).toHaveTextContent(BODY);
  });
});
