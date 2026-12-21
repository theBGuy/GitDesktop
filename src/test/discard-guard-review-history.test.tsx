// Previous reviews, trim: Cancel and any row header ask before an edited trim is
// discarded, the trim holds from the press of its save to the settle, and a
// Cancel close lands focus on the row's "Trim before re-running". Deleting a
// row asks first, and a confirmed delete lands focus as the instant one did.
// While the view still paints another pull request, no write goes through.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { PR_SWITCH_LOADING_REASON } from "@/features/pulls/PrMergeabilityBanner";
import { ReviewHistory } from "@/features/pulls/ReviewHistory";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import {
  clearReviewsFor,
  deleteReview,
  type PersistedReview,
  updateReviewText,
} from "@/lib/pulls/reviews-history";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

const state = vi.hoisted(() => ({
  done: [] as PersistedReview[],
  partials: [] as PersistedReview[],
}));

vi.mock("@/lib/pulls/reviews-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/reviews-history")>()),
  listReviews: vi.fn(async () => state.done),
  listPartialReviews: vi.fn(async () => state.partials),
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
  return client;
}

const realAsk = useConfirm.getState().ask;

/** Counts every prompt asked from here on. */
function countAsks() {
  const asks = { count: 0 };
  useConfirm.setState({
    ask: (...args: Parameters<typeof realAsk>) => {
      asks.count += 1;
      return realAsk(...args);
    },
  });
  return asks;
}

/** Counts the auto-repeated keydowns `target()` receives while `run` runs. */
async function repeatsOn(
  target: () => Element | null,
  run: () => Promise<void>,
) {
  let count = 0;
  const onKey = (e: KeyboardEvent) => {
    if (e.repeat && e.target === target()) count += 1;
  };
  document.addEventListener("keydown", onKey, true);
  try {
    await run();
  } finally {
    document.removeEventListener("keydown", onKey, true);
  }
  return count;
}

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  state.done = [rec("r1", 1_700_000_200_000), rec("r2", 1_700_000_100_000)];
  state.partials = [];
  vi.mocked(deleteReview).mockReset();
  vi.mocked(deleteReview).mockImplementation(async (_repo, id) => {
    state.done = state.done.filter((r) => r.id !== id);
    state.partials = state.partials.filter((r) => r.id !== id);
  });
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

  // Control: drop the box's held-Enter guard; red: the unchanged value.
  it("the Enter held from the Trim press types nothing in the box; a fresh Enter does", async () => {
    const user = userEvent.setup({ delay: 10 });
    await mount(user);
    await user.click(header("r1"));
    act(() => trimButton().focus());
    const repeats = await repeatsOn(box, () => user.keyboard("{Enter>8/}"));
    await waitFor(() => expect(document.activeElement).toBe(box()));
    // The press opened the trim, and its held repeats reached the box.
    expect(repeats).toBeGreaterThan(0);
    expect(box()).toHaveValue("Findings of r1.");
    await user.keyboard("{Enter}");
    const value = (box() as HTMLTextAreaElement).value;
    expect(value.replace("\n", "")).toBe("Findings of r1.");
    expect(value).toHaveLength("Findings of r1.".length + 1);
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

// jsdom lays nothing out: the panel's scroller is a 256 px box over 3000 px of
// content, the edit block sits at content offset 400 and is 212 px tall, and
// its box, 160 px of it, at the block's top.
describe("trim reveal", () => {
  const VIEW = 256;
  const FORM = { at: 400, height: 212 };
  const BOX = { at: 400, height: 160 };
  let scroller: HTMLElement | null = null;

  beforeEach(() => {
    const real = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this === scroller)
          return DOMRect.fromRect({ x: 0, y: 0, width: 400, height: VIEW });
        let shape: { at: number; height: number } | null = null;
        if (this.matches("[data-trim-form]")) shape = FORM;
        if (this.matches("[data-trim-form] textarea")) shape = BOX;
        if (shape === null || scroller === null) return real.call(this);
        return DOMRect.fromRect({
          x: 0,
          y: shape.at - scroller.scrollTop,
          width: 300,
          height: shape.height,
        });
      },
    );
  });
  afterEach(() => {
    scroller = null;
    vi.restoreAllMocks();
  });

  async function mountInScroller(user: ReturnType<typeof userEvent.setup>) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <div data-testid="scroller" style={{ overflowY: "auto" }}>
          <ReviewHistory
            repoPath={REPO}
            lens="origin"
            prKind="remote"
            prRef="7"
          />
        </div>
        <ConfirmDialogHost />
      </QueryClientProvider>,
    );
    const el = screen.getByTestId("scroller");
    for (const [key, value] of Object.entries({
      clientHeight: VIEW,
      scrollHeight: 3000,
      clientTop: 0,
    }))
      Object.defineProperty(el, key, { value, configurable: true });
    Object.defineProperty(el, "scrollTop", {
      value: 0,
      writable: true,
      configurable: true,
    });
    scroller = el;
    await user.click(
      await screen.findByRole("button", { name: /Previous reviews/ }),
    );
    return el;
  }

  /** The edit block's bottom inside the scroller's visible box. */
  const formBottom = (el: HTMLElement) => FORM.at + FORM.height - el.scrollTop;

  // Control: mark only the box's own wrapper as the trim form; red: Save's
  // containment.
  it("opening Trim shows the whole edit block, Save row included", async () => {
    const user = userEvent.setup();
    const el = await mountInScroller(user);
    await user.click(header("r1"));
    await user.click(trimButton());
    await waitFor(() => expect(document.activeElement).toBe(box()));
    expect(formBottom(el)).toBeLessThanOrEqual(VIEW);
    expect(FORM.at - el.scrollTop).toBeGreaterThanOrEqual(0);
    // The measured block is the one that holds Save.
    expect(
      screen.getByRole("button", { name: "Save" }).closest("[data-trim-form]"),
    ).not.toBeNull();
  });

  it("typing in the box never scrolls the block back after the user moved", async () => {
    const user = userEvent.setup();
    const el = await mountInScroller(user);
    await user.click(header("r1"));
    await user.click(trimButton());
    await waitFor(() => expect(formBottom(el)).toBeLessThanOrEqual(VIEW));
    el.scrollTop = 100;
    await user.type(box() as HTMLElement, "x");
    expect(box()).toHaveValue("Findings of r1.x");
    expect(el.scrollTop).toBe(100);
  });
});

describe("delete", () => {
  const PARTIAL_LABEL = "Delete this kept partial output from history";
  const REVIEW_LABEL = "Delete this review from history";
  const ROWS = {
    review: { id: "r1", label: REVIEW_LABEL },
    partial: { id: "p1", label: PARTIAL_LABEL },
  };

  beforeEach(() => {
    // Listed between the two reviews, so either delete has a next row.
    state.partials = [{ ...rec("p1", 1_700_000_150_000), phase: "error" }];
  });

  const trashOf = (id: string, label: string) => {
    const button = document
      .querySelector(`[data-row="${id}"]`)
      ?.closest('[role="listitem"]')
      ?.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    if (!button) throw new Error(`no delete button on ${id}`);
    return button;
  };
  /** The control's assertion: nothing is deleted while the prompt is up. */
  const nothingDeleted = () => vi.mocked(deleteReview).mock.calls.length === 0;

  it.each(Object.entries(ROWS))(
    "a %s row asks first; Cancel deletes nothing and returns focus to its trash",
    async (_kind, { id, label }) => {
      const user = userEvent.setup();
      await mount(user);
      await user.click(trashOf(id, label));
      const dialog = await screen.findByRole("dialog", { name: `${label}?` });
      expect(dialog).toHaveTextContent("This can't be undone.");
      expect(nothingDeleted()).toBe(true);
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: `${label}?` })).toBeNull(),
      );
      await waitFor(() =>
        expect(document.activeElement).toBe(trashOf(id, label)),
      );
      expect(nothingDeleted()).toBe(true);
      expect(document.querySelector(`[data-row="${id}"]`)).not.toBeNull();
    },
  );

  it.each(Object.entries(ROWS))(
    "a %s row is deleted only on Delete, and focus lands on the next row",
    async (_kind, { id, label }) => {
      const user = userEvent.setup();
      await mount(user);
      await user.click(trashOf(id, label));
      await screen.findByRole("dialog", { name: `${label}?` });
      expect(nothingDeleted()).toBe(true);
      await user.click(screen.getByRole("button", { name: "Delete" }));
      await waitFor(() =>
        expect(document.querySelector(`[data-row="${id}"]`)).toBeNull(),
      );
      expect(deleteReview).toHaveBeenCalledWith(REPO, id);
      // r1 sits above p1, and p1 above r2: the row below takes focus.
      const next = id === "r1" ? "p1" : "r2";
      await waitFor(() => expect(document.activeElement).toBe(header(next)));
    },
  );

  // Control: drop deleteRecord's listed check; red: nothingDeleted.
  it("a row a refetch drops under the prompt is not deleted on Delete", async () => {
    const user = userEvent.setup();
    const client = await mount(user);
    await user.click(trashOf("r1", REVIEW_LABEL));
    await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
    const before = useConfirm.getState().closesCompleted;
    state.done = state.done.filter((r) => r.id !== "r1");
    await act(() => client.invalidateQueries());
    await waitFor(() =>
      expect(document.querySelector('[data-row="r1"]')).toBeNull(),
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(useConfirm.getState().closesCompleted).toBeGreaterThan(before),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(nothingDeleted()).toBe(true);
  });

  // Control: drop deleteRecord's dropped-row landing; red: focus on <body>.
  it.each(["Delete", "Cancel"])(
    "a row a refetch drops under the prompt hands focus to the next row on %s",
    async (label) => {
      const user = userEvent.setup();
      const client = await mount(user);
      await user.click(trashOf("r1", REVIEW_LABEL));
      await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
      state.done = state.done.filter((r) => r.id !== "r1");
      await act(() => client.invalidateQueries());
      await waitFor(() =>
        expect(document.querySelector('[data-row="r1"]')).toBeNull(),
      );
      await user.click(screen.getByRole("button", { name: label }));
      await waitFor(() => expect(document.activeElement).toBe(header("p1")));
      expect(nothingDeleted()).toBe(true);
    },
  );

  // Control: land without checking for a newer prompt; red: the header's
  // focusin.
  it("a row a refetch drops under the prompt takes no focus while a newer prompt is open", async () => {
    const user = userEvent.setup();
    const client = await mount(user);
    await user.click(trashOf("r1", REVIEW_LABEL));
    await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
    state.done = state.done.filter((r) => r.id !== "r1");
    await act(() => client.invalidateQueries());
    await waitFor(() =>
      expect(document.querySelector('[data-row="r1"]')).toBeNull(),
    );
    const focused: (string | null)[] = [];
    const onFocusIn = (e: FocusEvent) => {
      const row = (e.target as Element).closest("[data-row]");
      if (row) focused.push(row.getAttribute("data-row"));
    };
    document.addEventListener("focusin", onFocusIn, true);
    try {
      const before = useConfirm.getState().closesCompleted;
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      expect(useConfirm.getState().request).toBeNull();
      expect(useConfirm.getState().closesCompleted).toBe(before);
      act(() => {
        void useConfirm.getState().ask({
          title: "Newer prompt?",
          body: "Asked while the first one closes.",
          confirmLabel: "Go",
        });
      });
      const newer = await screen.findByRole("dialog", {
        name: "Newer prompt?",
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(focused).toEqual([]);
      expect(newer).toContainElement(document.activeElement as HTMLElement);
      expect(nothingDeleted()).toBe(true);
    } finally {
      document.removeEventListener("focusin", onFocusIn, true);
    }
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Newer prompt?" }),
      ).toBeNull(),
    );
  });

  // Control: land only while focus is lost; red: focus stays on r2's trash.
  // With the prompted trash gone, the close gives focus back to an earlier
  // opener that is still mounted.
  it("a row a refetch drops under the prompt hands focus to the next row when the close lands on an earlier opener", async () => {
    const user = userEvent.setup();
    const client = await mount(user);
    await user.click(trashOf("r2", REVIEW_LABEL));
    await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(trashOf("r2", REVIEW_LABEL)),
    );
    await user.click(trashOf("r1", REVIEW_LABEL));
    await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
    state.done = state.done.filter((r) => r.id !== "r1");
    await act(() => client.invalidateQueries());
    await waitFor(() =>
      expect(document.querySelector('[data-row="r1"]')).toBeNull(),
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(document.activeElement).toBe(header("p1")));
    expect(nothingDeleted()).toBe(true);
  });

  // Control: land through the section's fallbacks only (the host arms
  // dropped); red: focus on <body>.
  it.each([
    ["the host's fallback", true],
    ["the host", false],
  ] as const)(
    "the only row a refetch drops under the prompt hands focus to %s",
    async (_where, withFallback) => {
      state.done = [rec("r1", 1_700_000_200_000)];
      state.partials = [];
      const user = userEvent.setup();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={client}>
          <div data-testid="host" data-confirm-host tabIndex={-1}>
            {withFallback && (
              <button type="button" data-confirm-fallback>
                Provider
              </button>
            )}
            <ReviewHistory
              repoPath={REPO}
              lens="origin"
              prKind="remote"
              prRef="7"
            />
          </div>
          <ConfirmDialogHost />
        </QueryClientProvider>,
      );
      await user.click(
        await screen.findByRole("button", { name: /Previous reviews/ }),
      );
      await user.click(trashOf("r1", REVIEW_LABEL));
      await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
      state.done = [];
      await act(() => client.invalidateQueries());
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: /Previous reviews/ }),
        ).toBeNull(),
      );
      await user.click(screen.getByRole("button", { name: "Delete" }));
      const landing = withFallback
        ? screen.getByRole("button", { name: "Provider" })
        : screen.getByTestId("host");
      await waitFor(() => expect(document.activeElement).toBe(landing));
      expect(nothingDeleted()).toBe(true);
    },
  );

  // Control: drop the trash button's ignoreHeldEnter; red: asks.count.
  it("the Enter held from the prompt's Cancel doesn't reopen it from the trash; a fresh Enter does", async () => {
    const user = userEvent.setup({ delay: 20 });
    await mount(user);
    const asks = countAsks();
    const trash = trashOf("r1", REVIEW_LABEL);
    act(() => trash.focus());
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
    expect(asks.count).toBe(1);
    act(() => screen.getByRole("button", { name: "Cancel" }).focus());
    const repeats = await repeatsOn(
      () => trash,
      () => user.keyboard("{Enter>20/}"),
    );
    // The held press cancelled, and its repeats reached the trash.
    expect(repeats).toBeGreaterThan(0);
    expect(asks.count).toBe(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trash);
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
    expect(asks.count).toBe(2);
  });

  // Control: drop landFocus's held-Enter guard; red: the header toggles.
  it("the Enter held from the prompt's Delete doesn't toggle the next row's header; a fresh Enter does", async () => {
    const user = userEvent.setup({ delay: 20 });
    await mount(user);
    await user.click(trashOf("r1", REVIEW_LABEL));
    await screen.findByRole("dialog", { name: `${REVIEW_LABEL}?` });
    act(() => screen.getByRole("button", { name: "Delete" }).focus());
    // Counted, not read from aria-expanded: an even number of toggles would
    // leave it as it was.
    let toggles = 0;
    const onClick = (e: MouseEvent) => {
      if (e.target === header("p1")) toggles += 1;
    };
    document.addEventListener("click", onClick, true);
    const repeats = await repeatsOn(
      () => header("p1"),
      () => user.keyboard("{Enter>20/}"),
    ).finally(() => document.removeEventListener("click", onClick, true));
    expect(deleteReview).toHaveBeenCalledWith(REPO, "r1");
    // The held press deleted, and its repeats reached the successor.
    expect(repeats).toBeGreaterThan(0);
    expect(document.activeElement).toBe(header("p1"));
    expect(toggles).toBe(0);
    expect(header("p1")).toHaveAttribute("aria-expanded", "false");
    await user.keyboard("{Enter}");
    expect(header("p1")).toHaveAttribute("aria-expanded", "true");
  });

  it("control: with the prompt bypassed, the press deletes at once", async () => {
    useConfirm.setState({ ask: async () => true });
    const user = userEvent.setup();
    await mount(user);
    await user.click(trashOf("r1", REVIEW_LABEL));
    await waitFor(() => expect(nothingDeleted()).toBe(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(header("p1")));
  });
});

describe("while the view still paints another pull request", () => {
  const LABELS = {
    r1: "Delete this review from history",
    p1: "Delete this kept partial output from history",
  };
  type User = ReturnType<typeof userEvent.setup>;

  beforeEach(() => {
    vi.mocked(clearReviewsFor).mockReset();
    vi.mocked(clearReviewsFor).mockResolvedValue(undefined);
    state.partials = [{ ...rec("p1", 1_700_000_150_000), phase: "error" }];
  });

  /** Mounts the open list; `setStale` moves the hold on and off. */
  async function open(user: User, stale: boolean) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tree = (held: boolean) => (
      <QueryClientProvider client={client}>
        <ReviewHistory
          repoPath={REPO}
          lens="origin"
          prKind="remote"
          prRef="7"
          stale={held}
        />
        <ConfirmDialogHost />
      </QueryClientProvider>
    );
    const view = render(tree(stale));
    await user.click(
      await screen.findByRole("button", { name: /Previous reviews/ }),
    );
    return { client, setStale: (held: boolean) => view.rerender(tree(held)) };
  }

  const trashOf = (id: keyof typeof LABELS) => {
    const button = header(id)
      .closest('[role="listitem"]')
      ?.querySelector<HTMLButtonElement>(`[aria-label="${LABELS[id]}"]`);
    if (!button) throw new Error(`no delete button on ${id}`);
    return button;
  };
  const clearOpener = () =>
    screen.getByRole("button", { name: "Clear history" });
  const saveButton = () => screen.getByRole("button", { name: "Save" });

  function expectHeld(el: HTMLElement, reason = PR_SWITCH_LOADING_REASON) {
    expect(el).toHaveAttribute("aria-disabled", "true");
    expect(el).toHaveAccessibleDescription(reason);
    // Hover reads the wrapper: the held button takes no pointer events.
    expect(el.parentElement).toHaveAttribute("title", reason);
  }

  /** Tabs to `el` from the top, then presses it by key and by pointer. */
  async function reachAndPress(user: User, el: HTMLElement) {
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    for (let i = 0; i < 30 && document.activeElement !== el; i++)
      await user.tab();
    expect(document.activeElement).toBe(el);
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    await user.click(el);
    expect(document.activeElement).toBe(el);
  }

  // Controls: drop deleteRecord's first stale check; red: asks.count. Drop the
  // trash's hold; red: expectHeld.
  it.each(["r1", "p1"] as const)(
    "the trash of %s is held with the reason and deletes nothing",
    async (id) => {
      const user = userEvent.setup();
      const { setStale } = await open(user, true);
      const asks = countAsks();
      const trash = trashOf(id);
      expectHeld(trash);
      await reachAndPress(user, trash);
      expect(asks.count).toBe(0);
      expect(deleteReview).not.toHaveBeenCalled();
      // The same node goes live again, focus kept.
      setStale(false);
      expect(trash).not.toHaveAttribute("aria-disabled");
      expect(document.activeElement).toBe(trash);
      await user.keyboard("{Enter}");
      expect(asks.count).toBe(1);
    },
  );

  // Control: drop deleteRecord's stale check after the prompt; red: the delete.
  it.each(["r1", "p1"] as const)(
    "a delete of %s confirmed after the view fell behind deletes nothing",
    async (id) => {
      const user = userEvent.setup();
      const { setStale } = await open(user, false);
      await user.click(trashOf(id));
      await screen.findByRole("dialog", { name: `${LABELS[id]}?` });
      setStale(true);
      await user.click(screen.getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(deleteReview).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trashOf(id));
    },
  );

  // Control: check `stale` before the dropped row's landing; red: focus.
  it.each(["Delete", "Cancel"])(
    "a row a refetch drops under the prompt still hands focus to the next row on %s",
    async (label) => {
      const user = userEvent.setup();
      const { client, setStale } = await open(user, false);
      await user.click(trashOf("r1"));
      await screen.findByRole("dialog", { name: `${LABELS.r1}?` });
      setStale(true);
      state.done = state.done.filter((r) => r.id !== "r1");
      await act(() => client.invalidateQueries());
      await waitFor(() => expect(header("r1")).toBeNull());
      await user.click(screen.getByRole("button", { name: label }));
      await waitFor(() => expect(document.activeElement).toBe(header("p1")));
      expect(deleteReview).not.toHaveBeenCalled();
    },
  );

  // Control: drop the opener's hold; red: expectHeld.
  it("Clear history is held with the reason and opens no confirm", async () => {
    const user = userEvent.setup();
    const { setStale } = await open(user, true);
    const opener = clearOpener();
    expectHeld(opener);
    expect(opener).toHaveAttribute("data-confirm-fallback");
    await reachAndPress(user, opener);
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    expect(clearReviewsFor).not.toHaveBeenCalled();
    setStale(false);
    expect(document.activeElement).toBe(opener);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(cancelButton()));
  });

  // Control: drop the confirm's heldReason; red: expectHeld. clearHistory's own
  // check is a pin: a held button never reaches it.
  it("a clear confirm already open holds Clear with the reason, and Cancel closes it", async () => {
    const user = userEvent.setup();
    const { setStale } = await open(user, false);
    await user.click(clearOpener());
    const clear = screen.getByRole("button", { name: "Clear" });
    act(() => clear.focus());
    setStale(true);
    expect(document.activeElement).toBe(clear);
    expectHeld(clear);
    await reachAndPress(user, clear);
    expect(clearReviewsFor).not.toHaveBeenCalled();
    expect(cancelButton()).not.toHaveAttribute("aria-disabled");
    await user.click(cancelButton());
    await waitFor(() => expect(document.activeElement).toBe(clearOpener()));
    expectHeld(clearOpener());
  });

  it("a clear already running names itself over the loading reason", async () => {
    const user = userEvent.setup();
    const write = deferred();
    vi.mocked(clearReviewsFor).mockReturnValue(write.promise);
    const { setStale } = await open(user, false);
    await user.click(clearOpener());
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(clearReviewsFor).toHaveBeenCalledTimes(1));
    setStale(true);
    expectHeld(
      screen.getByRole("button", { name: /Clear$/ }),
      ACT_PENDING_REASON,
    );
    await act(async () => write.resolve());
    await waitFor(() => expectHeld(clearOpener()));
  });

  // Control: drop Save's hold; red: expectHeld. saveEdit's own check is a pin: a
  // held button never reaches it.
  it("a trim opens and keeps its draft, and Save is held with the reason", async () => {
    const user = userEvent.setup();
    const { setStale } = await open(user, true);
    await user.click(header("r1"));
    await user.click(trimButton());
    await user.type(box() as HTMLElement, " extra");
    const save = saveButton();
    expectHeld(save);
    await reachAndPress(user, save);
    expect(updateReviewText).not.toHaveBeenCalled();
    expect(box()).toHaveValue("Findings of r1. extra");
    expect(box()).not.toHaveAttribute("readonly");
    expect(cancelButton()).not.toHaveAttribute("aria-disabled");
    setStale(false);
    expect(box()).toHaveValue("Findings of r1. extra");
    await user.click(save);
    await waitFor(() =>
      expect(updateReviewText).toHaveBeenCalledWith(
        REPO,
        "r1",
        "Findings of r1. extra",
      ),
    );
  });

  it("a trim save already running names itself over the loading reason", async () => {
    const user = userEvent.setup();
    const write = deferred();
    vi.mocked(updateReviewText).mockReturnValue(write.promise);
    const { setStale } = await open(user, false);
    await user.click(header("r1"));
    await user.click(trimButton());
    await user.type(box() as HTMLElement, " extra");
    await user.click(saveButton());
    setStale(true);
    expectHeld(saveButton(), ACT_PENDING_REASON);
    await act(async () => write.resolve());
    await waitFor(() => expect(box()).toBeNull());
  });
});
