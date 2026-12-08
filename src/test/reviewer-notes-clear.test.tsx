import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createContext, useContext, useState } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pinReviewNotes } from "@/features/pulls/pr-generate-inputs";
import { ReviewerNotesField } from "@/features/pulls/ReviewerNotesField";
import { startInputWait } from "@/lib/ai/generate-inputs";
import { reviewNoteOptions } from "@/lib/review-notes/queries";
import { deleteReviewNote, getReviewNote } from "@/lib/review-notes/store";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/review-notes/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/review-notes/store")>()),
  getReviewNote: vi.fn(),
  deleteReviewNote: vi.fn(async () => undefined),
}));

const REPO = "C:/repo";
const SEEDED = { body: "Seeded note", savedAt: "2026-01-01T00:00:00Z" };

const macrotask = () => act(() => new Promise((r) => setTimeout(r, 0)));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

const Notes = createContext<{ value: string; set: (v: string) => void }>({
  value: "",
  set: () => undefined,
});

function MarkdownField() {
  const { value, set } = useContext(Notes);
  return (
    <textarea
      aria-label="Reviewer notes"
      value={value}
      onChange={(e) => set(e.target.value)}
    />
  );
}

/** The dialog's notes form: a fresh mount starts empty, as the create
 *  dialogs' open seed resets it, or with a kept draft's value; the ownership
 *  ref outlives the mount. */
function NotesForm({
  owned,
  head,
  kept,
}: {
  owned: { current: boolean };
  head: string;
  kept: string;
}) {
  const [value, setValue] = useState(kept);
  return (
    <Notes.Provider value={{ value, set: setValue }}>
      <ReviewerNotesField
        repoPath={REPO}
        head={head}
        field={{
          MarkdownField,
          state: { value },
          handleChange: setValue,
        }}
        ownedRef={owned}
      />
      <output data-testid="notes-value">{value}</output>
    </Notes.Provider>
  );
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const owned = { current: false };
  let head = "feat";
  const ui = (open: boolean, kept = "") => (
    <QueryClientProvider client={client}>
      {open ? <NotesForm owned={owned} head={head} kept={kept} /> : null}
    </QueryClientProvider>
  );
  const view = render(ui(true));
  return {
    client,
    owned,
    switchHead: (next: string) => {
      head = next;
      view.rerender(ui(true));
    },
    // Two renders, each committed on its own: one batched update would never
    // unmount the field. The open resets ownership, as the dialogs' seed does.
    reopen: () => {
      view.rerender(ui(false));
      expect(screen.queryByTestId("notes-value")).toBeNull();
      owned.current = false;
      view.rerender(ui(true));
    },
    /** A reopen whose draft (and so ownership) the dialog kept. */
    reopenKept: () => {
      const kept = notesValue() ?? "";
      view.rerender(ui(false));
      expect(screen.queryByTestId("notes-value")).toBeNull();
      view.rerender(ui(true, kept));
    },
    /** The notes a Generate pressed now would send. */
    prompt: async (value: string) => {
      const { wait, stop } = startInputWait(new AbortController().signal);
      const notes = await pinReviewNotes(
        client,
        REPO,
        head,
        value,
        owned.current,
      )(wait);
      stop();
      return notes;
    },
  };
}

const notesValue = () => screen.getByTestId("notes-value").textContent;

describe("reviewer notes: an emptied or cleared note stays out", () => {
  // Control: drop the editor's `onInput` ownership mark; first failure A1.
  it("owns a seeded note the user deletes in the editor", async () => {
    vi.mocked(getReviewNote).mockResolvedValue(SEEDED as never);
    const user = userEvent.setup();
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Seeded note"));
    expect(view.owned.current).toBe(false);
    await user.clear(screen.getByLabelText("Reviewer notes"));
    expect(notesValue()).toBe("");
    // A1
    expect(view.owned.current).toBe(true);
    expect(await view.prompt("")).toBeUndefined();
  });

  const byHead = (branch: string) =>
    ({
      body: `Note for ${branch}`,
      savedAt: "2026-01-01T00:00:00Z",
    }) as never;

  // Control: keep ownership across the head change; first failure A1.
  it("seeds a new head's deposit into a field cleared on the old head", async () => {
    vi.mocked(getReviewNote).mockImplementation(async (_repo, branch) =>
      byHead(branch),
    );
    const user = userEvent.setup();
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Note for feat"));
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(view.owned.current).toBe(true);
    view.switchHead("other");
    // A1
    await waitFor(() => expect(notesValue()).toBe("Note for other"));
    expect(view.owned.current).toBe(false);
    expect(await view.prompt("Note for other")).toBe("Note for other");
  });

  // Control: drop the remount rule (the `adoptedRef` effect); first failure
  // A1.
  it("sends what the field shows after a kept-draft reopen and a head change", async () => {
    vi.mocked(getReviewNote).mockImplementation(async (_repo, branch) =>
      byHead(branch),
    );
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Note for feat"));
    view.reopenKept();
    await macrotask();
    expect(notesValue()).toBe("Note for feat");
    view.switchHead("other");
    await waitFor(() =>
      expect(getReviewNote).toHaveBeenCalledWith(REPO, "other"),
    );
    await macrotask();
    // A1
    const shown = notesValue() ?? "";
    expect(await view.prompt(shown)).toBe(shown);
  });

  // Control: unown on every head change, text included; first failure A1.
  it("keeps typed text owned across a head change", async () => {
    vi.mocked(getReviewNote).mockImplementation(async (_repo, branch) =>
      branch === "feat" ? null : byHead(branch),
    );
    const user = userEvent.setup();
    const view = mount();
    await macrotask();
    await user.click(
      screen.getByRole("button", { name: "Notes for reviewers" }),
    );
    await user.type(screen.getByLabelText("Reviewer notes"), "Typed");
    view.switchHead("other");
    await waitFor(() => expect(getReviewNote).toHaveBeenCalledTimes(2));
    await macrotask();
    // A1
    expect(notesValue()).toBe("Typed");
    expect(view.owned.current).toBe(true);
    expect(await view.prompt("Typed")).toBe("Typed");
  });

  // Controls: drop the `cancelQueries` call in `clear`, first failure A2; drop
  // its cache write, first failure A2.
  it("keeps a cleared note out when a read in flight answers with it", async () => {
    const inFlight = deferred<typeof SEEDED>();
    vi.mocked(getReviewNote)
      .mockResolvedValueOnce(SEEDED as never)
      .mockReturnValueOnce(inFlight.promise as never)
      // The reopen's re-read never answers, so only the cache can seed it.
      .mockImplementation(() => new Promise(() => undefined));
    const user = userEvent.setup();
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Seeded note"));
    const { queryKey } = reviewNoteOptions(REPO, "feat");
    void view.client.refetchQueries({ queryKey }).catch(() => undefined);
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(deleteReviewNote).toHaveBeenCalledWith(REPO, "feat");
    await act(async () => inFlight.resolve(SEEDED));
    await macrotask();
    // A1
    expect(notesValue()).toBe("");
    expect(view.owned.current).toBe(true);
    expect(await view.prompt("")).toBeUndefined();
    view.reopen();
    await macrotask();
    // A2
    expect(view.client.getQueryData(queryKey)).toBeNull();
    expect(notesValue()).toBe("");
    expect(await view.prompt("")).toBeUndefined();
  });
});
