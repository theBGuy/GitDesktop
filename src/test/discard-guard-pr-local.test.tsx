// New local pull request: a user close of a draft holding typed or generated
// text asks first; an untouched draft, and a close during the dialog's own
// send, never do. Each case's negative control is named beside it.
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
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CreateLocalPrDialog } from "@/features/pulls/CreateLocalPrDialog";
import { createAiClient } from "@/lib/ai/client";
import {
  forgeStatus,
  gitBranchAhead,
  gitBranchDiff,
  gitBranches,
  gitDefaultBranch,
  gitStatus,
} from "@/lib/git/api";
import type {
  Branch,
  CommitSummary,
  ForgeStatus,
  RepoStatus,
} from "@/lib/git/types";
import { createLocalPr, updateLocalPr } from "@/lib/pulls/local";
import { getReviewNote } from "@/lib/review-notes/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchAhead: vi.fn(),
  gitBranchDiff: vi.fn(),
  gitStatus: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitBranches: vi.fn(),
  forgeStatus: vi.fn(),
  forgeIssueList: vi.fn(async () => []),
  readRepoInstructions: vi.fn(async () => null),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  createLocalPr: vi.fn(),
  updateLocalPr: vi.fn(async () => undefined),
}));
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: vi.fn(),
}));
vi.mock("@/lib/review-notes/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/review-notes/store")>()),
  getReviewNote: vi.fn(async () => null),
  deleteReviewNote: vi.fn(async () => undefined),
}));

const REPO = "C:/repo";

const COMMIT = {
  hash: "a".repeat(40),
  shortHash: "aaaaaaa",
  subject: "feature work",
} as unknown as CommitSummary;

const GITHUB = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "me/project",
  host: "github.com",
  login: "me",
  capabilities: {},
  implemented: { issues: true },
} as unknown as ForgeStatus;

const DIFF = {
  text: "diff --git a/a.ts b/a.ts\n+x\n",
  truncated: false,
  files: [{ path: "a.ts", additions: 1, deletions: 0 }],
  excludedFiles: 0,
  unreadableFiles: 0,
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The run's stream waits on `gate` when one is set, else yields at once. */
let gate: ReturnType<typeof deferred<void>> | null = null;

const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));

const hostChange = vi.fn();
const closes = () => hostChange.mock.calls.filter(([o]) => o === false);

/** A stateful host: a close really closes and the next Open reseeds. */
function Host({
  client,
  repoPath,
  defaultHead,
}: {
  client: QueryClient;
  repoPath: string;
  defaultHead?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <QueryClientProvider client={client}>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CreateLocalPrDialog
        repoPath={repoPath}
        defaultHead={defaultHead}
        open={open}
        onOpenChange={(next) => {
          hostChange(next);
          setOpen(next);
        }}
      />
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
}

async function mount(props: { defaultHead?: string } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <Host client={client} repoPath={REPO} defaultHead={props.defaultHead} />,
  );
  await waitFor(() => expect(gitBranches).toHaveBeenCalled());
  await settle();
  const user = userEvent.setup();
  await reopen(user);
  const switchRepo = (repoPath: string) =>
    view.rerender(<Host client={client} repoPath={repoPath} />);
  return { user, switchRepo };
}

async function reopen(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Open" }));
  await settle();
  expect(dialog()).not.toBeNull();
}

const dialog = () =>
  screen.queryByRole("dialog", {
    name: "New local pull request",
    hidden: true,
  });
const inDialog = () => within(dialog() as HTMLElement);
const promptDialog = () => screen.queryByRole("dialog", { name: /^Discard/ });
const titleBox = () => screen.getByLabelText("Title") as HTMLInputElement;
const bodyBox = () =>
  inDialog().getByRole("textbox", { name: "Description", hidden: true });

function overlay(): HTMLElement {
  const els = document.querySelectorAll<HTMLElement>(
    '[data-slot="dialog-overlay"]',
  );
  if (els.length === 0) throw new Error("no backdrop");
  return els[0];
}

type User = ReturnType<typeof userEvent.setup>;
const ROUTES: { name: string; close: (user: User) => Promise<void> }[] = [
  {
    name: "Escape",
    close: async (user) => {
      act(() => titleBox().focus());
      await user.keyboard("{Escape}");
    },
  },
  {
    name: "the corner X",
    close: (user) =>
      user.click(
        inDialog().getByRole("button", { name: "Close", hidden: true }),
      ),
  },
  { name: "a backdrop click", close: (user) => user.click(overlay()) },
  {
    name: "Cancel",
    close: (user) =>
      user.click(
        inDialog().getByRole("button", { name: "Cancel", hidden: true }),
      ),
  },
];
const pressEscape = ROUTES[0].close;

async function expectClosedWithoutPrompt() {
  await settle();
  expect(promptDialog()).toBeNull();
  expect(closes()).toHaveLength(1);
  await waitFor(() => expect(dialog()).toBeNull());
}

/** `prior`: closes the host saw before this one. */
async function expectPrompt(prior = 0) {
  await waitFor(() => expect(promptDialog()).not.toBeNull());
  expect(promptDialog()).toHaveTextContent("Discard this draft?");
  expect(closes()).toHaveLength(prior);
  expect(dialog()).not.toBeNull();
}

async function answer(user: User, label: "Keep editing" | "Discard draft") {
  await user.click(
    within(promptDialog() as HTMLElement).getByRole("button", { name: label }),
  );
  await waitFor(() => expect(promptDialog()).toBeNull());
}

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  vi.clearAllMocks();
  gate = null;
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  useUiStore.setState({ repoPath: REPO });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "feat" },
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranches).mockResolvedValue(
    ["feat", "main"].map((name) => ({ name, archived: false }) as Branch),
  );
  vi.mocked(gitBranchAhead).mockResolvedValue([COMMIT]);
  vi.mocked(gitBranchDiff).mockResolvedValue(DIFF as never);
  vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
  vi.mocked(getReviewNote).mockResolvedValue(null);
  vi.mocked(createAiClient).mockResolvedValue({
    stream: () =>
      (async function* () {
        if (gate) await gate.promise;
        yield "Parser fix\n\nBody text";
      })(),
    testConnection: async () => ({ ok: true }),
  } as never);
  vi.mocked(createLocalPr).mockImplementation(async (_repo, input) => ({
    id: "pr-1",
    ...input,
    status: "open",
    approved: false,
    labels: [],
    comments: [],
    createdAt: new Date().toISOString(),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("New local pull request: an untouched draft closes at once", () => {
  it.each(ROUTES)("$name closes with no prompt", async ({ close }) => {
    const { user } = await mount();
    await close(user);
    await expectClosedWithoutPrompt();
  });

  it("closes a branch open (defaultHead) with no prompt", async () => {
    const { user } = await mount({ defaultHead: "feat" });
    await pressEscape(user);
    await expectClosedWithoutPrompt();
  });

  it("treats whitespace-only typing as untouched", async () => {
    const { user } = await mount();
    await user.type(titleBox(), "   ");
    await user.type(bodyBox(), "  ");
    await pressEscape(user);
    await expectClosedWithoutPrompt();
  });

  // Control: judge notes by `v.notes.trim() !== ""`; first failure: no
  // prompt is shown.
  it("leaves deposit-filled notes out of the answer", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const { user } = await mount();
    expect(await screen.findByDisplayValue("Deposited note")).toBeTruthy();
    await pressEscape(user);
    await expectClosedWithoutPrompt();
  });

  it("closes with no prompt after Clear empties the notes", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const { user } = await mount();
    expect(await screen.findByDisplayValue("Deposited note")).toBeTruthy();
    await user.click(inDialog().getByRole("button", { name: "Clear" }));
    expect(screen.queryByDisplayValue("Deposited note")).toBeNull();
    await pressEscape(user);
    await expectClosedWithoutPrompt();
  });

  // Control: judge owned notes by `v.notes.trim() !== ""`; first failure: no
  // prompt is shown.
  it("closes deposit-filled notes typed into and restored, with no prompt", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const { user } = await mount();
    const notes = await screen.findByDisplayValue("Deposited note");
    await user.type(notes, "x");
    expect(notes).toHaveValue("Deposited notex");
    await user.type(notes, "{Backspace}");
    expect(notes).toHaveValue("Deposited note");
    await pressEscape(user);
    await expectClosedWithoutPrompt();
  });
});

describe("New local pull request: a dirty draft asks first", () => {
  // Controls: the Dialog's onOpenChange back to the host's, and Cancel back
  // to `onOpenChange(false)`; first failure: the prompt title is in the
  // document.
  it.each(ROUTES)(
    "$name asks; Keep editing keeps it, Discard draft closes and the reopen is blank",
    async ({ close }) => {
      const { user } = await mount();
      await user.type(titleBox(), "My title");
      await close(user);
      await expectPrompt();
      expect(titleBox()).toHaveValue("My title");
      await answer(user, "Keep editing");
      expect(closes()).toHaveLength(0);
      expect(titleBox()).toHaveValue("My title");
      await close(user);
      await expectPrompt();
      await answer(user, "Discard draft");
      await waitFor(() => expect(closes()).toHaveLength(1));
      await waitFor(() => expect(dialog()).toBeNull());
      await reopen(user);
      expect(titleBox()).toHaveValue("");
    },
  );

  it("asks for a typed description alone", async () => {
    const { user } = await mount();
    await user.type(bodyBox(), "Some body");
    await pressEscape(user);
    await expectPrompt();
  });

  it("asks once deposit-filled notes are edited", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const { user } = await mount();
    const notes = await screen.findByDisplayValue("Deposited note");
    await user.type(notes, " and more");
    await pressEscape(user);
    await expectPrompt();
  });

  it("asks for generated text the user never touched", async () => {
    const { user } = await mount();
    await user.click(inDialog().getByRole("button", { name: "Generate" }));
    await waitFor(() => expect(titleBox()).toHaveValue("Parser fix"));
    // Settled: the run's own Cancel is gone, the footer's remains.
    await waitFor(() =>
      expect(
        inDialog().getAllByRole("button", { name: "Cancel", hidden: true }),
      ).toHaveLength(1),
    );
    await pressEscape(user);
    await expectPrompt();
  });
});

describe("New local pull request: notes emptied", () => {
  // Control: return false from `notesTyped` for empty notes; first failure:
  // no prompt is shown.
  it("asks once deposit-filled notes are deleted to empty", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const { user } = await mount();
    const notes = await screen.findByDisplayValue("Deposited note");
    await user.clear(notes);
    await pressEscape(user);
    await expectPrompt();
  });
});

describe("New local pull request: only its own send skips the prompt", () => {
  // Control: return false from `isDirty` while `generating`; first failure:
  // no prompt is shown.
  it("asks while a generation runs", async () => {
    gate = deferred<void>();
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(inDialog().getByRole("button", { name: "Generate" }));
    await waitFor(() => expect(createAiClient).toHaveBeenCalled());
    await pressEscape(user);
    await expectPrompt();
    await act(async () => gate?.reject(new Error("model down")));
  });

  // Control: drop the own-send skip from `isDirty`; first failure: no prompt
  // is shown.
  it("closes with no prompt while its create runs", async () => {
    vi.mocked(createLocalPr).mockReturnValue(new Promise(() => undefined));
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    fireEvent.click(
      inDialog().getByRole("button", { name: /Create local PR/, hidden: true }),
    );
    await waitFor(() => expect(createLocalPr).toHaveBeenCalled());
    await pressEscape(user);
    await expectClosedWithoutPrompt();
  });

  // Controls: drop `readOnly={readOnly}` from ReviewerNotesField's
  // MarkdownField; first failure: the notes read "Deposited note more". Drop
  // Clear's `disabled={readOnly}`; first failure: no element shows "Deposited note".
  it("holds the reviewer notes read-only, Clear included, while its create runs", async () => {
    vi.mocked(createLocalPr).mockReturnValue(new Promise(() => undefined));
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const { user } = await mount();
    const notes = await screen.findByDisplayValue("Deposited note");
    await user.type(titleBox(), "My title");
    fireEvent.click(
      inDialog().getByRole("button", { name: /Create local PR/, hidden: true }),
    );
    await waitFor(() => expect(createLocalPr).toHaveBeenCalled());
    await user.type(notes, " more");
    expect(notes).toHaveValue("Deposited note");
    await user.click(
      inDialog().getByRole("button", { name: "Clear", hidden: true }),
    );
    // A Clear that ran collapses the field, leaving no notes box to find.
    expect(screen.getByDisplayValue("Deposited note")).toBe(notes);
  });

  it("closes with no prompt once its create succeeds", async () => {
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    fireEvent.click(
      inDialog().getByRole("button", { name: /Create local PR/, hidden: true }),
    );
    await waitFor(() => expect(createLocalPr).toHaveBeenCalled());
    await expectClosedWithoutPrompt();
  });

  it("closes and withdraws a live prompt on a repository switch", async () => {
    const { user, switchRepo } = await mount();
    await user.type(titleBox(), "My title");
    await pressEscape(user);
    await expectPrompt();
    switchRepo("C:/other");
    await waitFor(() => expect(promptDialog()).toBeNull());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(closes()).toHaveLength(1);
  });
});

describe("New local pull request: Discard draft really discards", () => {
  // Control: read the seed's discarded marker as false AND drop the hook
  // `discard`'s flag arming; first failure: the reopened title reads
  // "My title".
  it("cancels a running generation, and a reopen while it still runs is fresh", async () => {
    gate = deferred<void>();
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(inDialog().getByRole("button", { name: "Generate" }));
    await waitFor(() => expect(createAiClient).toHaveBeenCalled());
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    await reopen(user);
    expect(titleBox()).toHaveValue("");
    await act(async () => gate?.resolve());
    await settle();
    expect(titleBox()).toHaveValue("");
  });
});

describe("New local pull request: a created draft stays created", () => {
  // Control: put back `createdGenRef.current = run.gen;`; first failure: the
  // reopened title reads "Second".
  const closedWithoutPrompt = async () => {
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  };

  it("an older create settling after a newer one leaves the newer draft created", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const first = deferred<never>();
    const second = deferred<never>();
    vi.mocked(createLocalPr)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const append = deferred<undefined>();
    const { user, switchRepo } = await mount();
    await screen.findByDisplayValue("Deposited note");
    await user.type(titleBox(), "First");
    const create = () =>
      inDialog().getByRole("button", { name: /Create local PR/, hidden: true });
    fireEvent.click(create());
    await waitFor(() => expect(createLocalPr).toHaveBeenCalledTimes(1));
    await pressEscape(user);
    await closedWithoutPrompt();
    // An open in another repo, then back: the form takes a newer draft.
    switchRepo("C:/other");
    await reopen(user);
    await pressEscape(user);
    await closedWithoutPrompt();
    switchRepo(REPO);
    await reopen(user);
    expect(titleBox()).toHaveValue("");
    await screen.findByDisplayValue("Deposited note");
    await user.type(titleBox(), "Second");
    fireEvent.click(create());
    await waitFor(() => expect(createLocalPr).toHaveBeenCalledTimes(2));
    // The newer create lands first and holds in its notes append; the older
    // one lands after it.
    vi.mocked(updateLocalPr).mockImplementationOnce(
      () => append.promise as never,
    );
    await act(async () => second.resolve({ id: "pr-2" } as never));
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    await act(async () => first.resolve({ id: "pr-1" } as never));
    await settle();
    await pressEscape(user);
    await closedWithoutPrompt();
    await reopen(user);
    expect(titleBox()).toHaveValue("");
    await act(async () => append.resolve(undefined));
    await settle();
  });
});

describe("New local pull request: Preview of a description the AI is still writing", () => {
  const FENCE = "```";
  const partial = `Parser fix\n\nIntro.\n\n${FENCE}mermaid\nflowchart LR\n  A --> B\n${FENCE}\n\nMore.`;
  const preview = () =>
    (dialog() as HTMLElement).querySelector(".markdown-body") as HTMLElement;

  // Control: drop `streaming={generating}` from the Description field; first
  // failure: the diagram's note shows while the run still writes.
  it("holds a diagram fence as code until the run settles", async () => {
    const held = deferred<void>();
    vi.mocked(createAiClient).mockResolvedValue({
      stream: () =>
        (async function* () {
          yield partial;
          await held.promise;
        })(),
      testConnection: async () => ({ ok: true }),
    } as never);
    const { user } = await mount();
    await user.click(inDialog().getByRole("button", { name: "Generate" }));
    await waitFor(() =>
      expect((bodyBox() as HTMLTextAreaElement).value).toContain("More."),
    );
    await user.click(
      inDialog().getAllByRole("button", { name: "Preview", hidden: true })[0],
    );
    expect(preview().textContent).toContain("Intro.");
    expect(preview().querySelector("pre[data-mermaid-source]")).not.toBeNull();
    // Past the quiet period, still paused: the fence stays code with no note.
    await act(() => new Promise((r) => setTimeout(r, 400)));
    expect(preview().querySelector("[data-mermaid-note]")).toBeNull();
    expect(preview().querySelector("img")).toBeNull();
    // No palette tokens in this document: a finished text settles at once as
    // a diagram that couldn't be drawn, which is the hold's end made visible.
    await act(async () => held.resolve());
    await waitFor(() =>
      expect(preview().querySelector("[data-mermaid-note]")).not.toBeNull(),
    );
  });
});
