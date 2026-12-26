import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createContext, useContext, useState } from "react";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { pinReviewNotes } from "@/features/pulls/pr-generate-inputs";
import { ReviewerNotesField } from "@/features/pulls/ReviewerNotesField";
import { startInputWait } from "@/lib/ai/generate-inputs";
import {
  consumeReviewNote,
  hasCachedReviewNote,
  reviewNoteOptions,
} from "@/lib/review-notes/queries";
import { deleteReviewNote, getReviewNote } from "@/lib/review-notes/store";
import { unmockedCommands } from "./setup";

const SIBLING = "C:/repo-wt";
const OTHER_REPO = "C:/other";
const UNRESOLVED = "C:/unresolved";
// The identities this session resolved; UNRESOLVED never resolved one.
const IDENTITIES = vi.hoisted(
  (): Record<string, string> => ({
    "C:/repo": "C:/repo/.git",
    "C:/repo-wt": "C:/repo/.git",
    "C:/other": "C:/other/.git",
  }),
);

vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => IDENTITIES[path],
}));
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
  it("seeds a deposit whose first read failed, once it can be read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    vi.mocked(getReviewNote).mockRejectedValue(new Error("held"));
    mount();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(notesValue()).toBe("");
    vi.mocked(getReviewNote).mockResolvedValue(SEEDED as never);
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(notesValue()).toBe("Seeded note");
  });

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

  const rejectOther = async (_repo: string, branch: string) => {
    if (branch === "other") throw new Error("sharing violation");
    return byHead(branch);
  };

  // Control: seed nothing on a read that failed with no data; first failure
  // A1.
  it("empties a seed from the old head when the new head's read fails", async () => {
    vi.mocked(getReviewNote).mockImplementation(rejectOther);
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Note for feat"));
    view.switchHead("other");
    await waitFor(() =>
      expect(getReviewNote).toHaveBeenCalledWith(REPO, "other"),
    );
    await macrotask();
    // A1
    expect(notesValue()).toBe("");
    expect(view.owned.current).toBe(false);
    expect(await view.prompt("")).toBeUndefined();
  });

  it("keeps typed text when the new head's read fails", async () => {
    vi.mocked(getReviewNote).mockImplementation(rejectOther);
    const user = userEvent.setup();
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Note for feat"));
    await user.type(screen.getByLabelText("Reviewer notes"), " typed");
    view.switchHead("other");
    await waitFor(() =>
      expect(getReviewNote).toHaveBeenCalledWith(REPO, "other"),
    );
    await macrotask();
    expect(notesValue()).toBe("Note for feat typed");
    expect(view.owned.current).toBe(true);
  });

  // Control: seed only on `isSuccess` or a data-less failure; first failure
  // A1.
  it("seeds a new head's cached note whose refetch failed", async () => {
    let failOther = false;
    vi.mocked(getReviewNote).mockImplementation(async (_repo, branch) => {
      if (branch === "other" && failOther) throw new Error("sharing violation");
      return byHead(branch);
    });
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Note for feat"));
    const other = reviewNoteOptions(REPO, "other");
    await view.client.fetchQuery(other);
    failOther = true;
    await view.client
      .fetchQuery({ ...other, staleTime: 0 })
      .catch(() => undefined);
    expect(view.client.getQueryState(other.queryKey)).toMatchObject({
      status: "error",
      data: byHead("other"),
    });
    view.switchHead("other");
    await macrotask();
    // A1
    expect(notesValue()).toBe("Note for other");
    expect(view.owned.current).toBe(false);
  });

  // Controls: gate the row on a truthy `seededAt`, first failure A1; drop the
  // phrase's `parseableDate` check, first failure A2.
  it("offers Clear for a seeded note whose saved time is empty", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Seeded note",
      savedAt: "",
    } as never);
    const user = userEvent.setup();
    mount();
    await waitFor(() => expect(notesValue()).toBe("Seeded note"));
    // A1
    const clear = screen.getByRole("button", { name: "Clear" });
    // A2
    expect(screen.queryByText(/Prefilled from a note saved/)).toBeNull();
    await user.click(clear);
    expect(notesValue()).toBe("");
    expect(deleteReviewNote).toHaveBeenCalledWith(REPO, "feat");
  });

  // Control: drop the row's seeded-head check; first failure A1.
  it("offers no Clear for an old head's seed while the new head's read is pending", async () => {
    vi.mocked(getReviewNote).mockImplementation((_repo, branch) =>
      branch === "feat"
        ? Promise.resolve(byHead(branch))
        : new Promise(() => undefined),
    );
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Note for feat"));
    expect(screen.getByRole("button", { name: "Clear" })).toBeInTheDocument();
    view.switchHead("other");
    await waitFor(() =>
      expect(getReviewNote).toHaveBeenCalledWith(REPO, "other"),
    );
    await macrotask();
    expect(notesValue()).toBe("Note for feat");
    // A1
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    expect(deleteReviewNote).not.toHaveBeenCalled();
  });

  // Control: depend on `note.isError` instead of a data-less failure; first
  // failure A1.
  it("keeps a collapsed seeded field closed when a refetch fails over it", async () => {
    vi.mocked(getReviewNote).mockResolvedValueOnce(SEEDED as never);
    const user = userEvent.setup();
    const view = mount();
    await waitFor(() => expect(notesValue()).toBe("Seeded note"));
    const toggle = screen.getByRole("button", { name: "Notes for reviewers" });
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    vi.mocked(getReviewNote).mockRejectedValue(new Error("sharing violation"));
    const { queryKey } = reviewNoteOptions(REPO, "feat");
    await act(() => view.client.refetchQueries({ queryKey }));
    expect(view.client.getQueryState(queryKey)).toMatchObject({
      status: "error",
      data: SEEDED,
    });
    await macrotask();
    // A1
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(notesValue()).toBe("Seeded note");
  });
});

describe("hasCachedReviewNote: what a create may consume", () => {
  // Control: answer true for any cached entry; first failure A1.
  it("is false for a failed or pending first read", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(getReviewNote)
      .mockRejectedValueOnce(new Error("sharing violation"))
      .mockImplementation(() => new Promise(() => undefined));
    await client
      .fetchQuery(reviewNoteOptions(REPO, "feat"))
      .catch(() => undefined);
    void client
      .fetchQuery(reviewNoteOptions(REPO, "other"))
      .catch(() => undefined);
    // A1
    expect(hasCachedReviewNote(client, REPO, "feat")).toBe(false);
    expect(hasCachedReviewNote(client, REPO, "other")).toBe(false);
    expect(hasCachedReviewNote(client, REPO, "never")).toBe(false);
  });

  // Control: count a cached "no note" as read; first failure A1.
  it("is true for a cached note, under a failed refetch too, and false for none", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(getReviewNote).mockImplementation(async (_repo, branch) =>
      branch === "feat" ? (SEEDED as never) : null,
    );
    await client.fetchQuery(reviewNoteOptions(REPO, "feat"));
    await client.fetchQuery(reviewNoteOptions(REPO, "other"));
    expect(hasCachedReviewNote(client, REPO, "feat")).toBe(true);
    // A1
    expect(hasCachedReviewNote(client, REPO, "other")).toBe(false);
    vi.mocked(getReviewNote).mockRejectedValue(new Error("sharing violation"));
    await client
      .fetchQuery({ ...reviewNoteOptions(REPO, "feat"), staleTime: 0 })
      .catch(() => undefined);
    expect(hasCachedReviewNote(client, REPO, "feat")).toBe(true);
  });
});

describe("consumeReviewNote: every cached checkout of the repo", () => {
  // Control: drop the sibling-path loop; first failure A1.
  it("empties the branch under each path known to share the identity", () => {
    const client = new QueryClient();
    const seed = (path: string, branch: string) =>
      client.setQueryData(reviewNoteOptions(path, branch).queryKey, SEEDED);
    const read = (path: string, branch: string) =>
      client.getQueryData(reviewNoteOptions(path, branch).queryKey);
    for (const path of [REPO, SIBLING, OTHER_REPO, UNRESOLVED]) {
      seed(path, "feat");
      seed(path, "other");
    }
    consumeReviewNote(client, REPO, "feat");
    expect(deleteReviewNote).toHaveBeenCalledTimes(1);
    expect(read(REPO, "feat")).toBeNull();
    // A1
    expect(read(SIBLING, "feat")).toBeNull();
    expect(read(OTHER_REPO, "feat")).toEqual(SEEDED);
    expect(read(UNRESOLVED, "feat")).toEqual(SEEDED);
    for (const path of [REPO, SIBLING, OTHER_REPO, UNRESOLVED])
      expect(read(path, "other")).toEqual(SEEDED);
  });

  it("empties only its own path when its identity is unresolved", () => {
    const client = new QueryClient();
    for (const path of [REPO, UNRESOLVED])
      client.setQueryData(reviewNoteOptions(path, "feat").queryKey, SEEDED);
    consumeReviewNote(client, UNRESOLVED, "feat");
    expect(
      client.getQueryData(reviewNoteOptions(UNRESOLVED, "feat").queryKey),
    ).toBeNull();
    expect(
      client.getQueryData(reviewNoteOptions(REPO, "feat").queryKey),
    ).toEqual(SEEDED);
  });
});
