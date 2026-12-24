// Create pull request: a user close of a draft holding typed or generated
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
import { generateText } from "ai";
import { useState } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import {
  CreatePrDialog,
  type CreatePrPreset,
} from "@/features/pulls/CreatePrDialog";
import { createAiClient } from "@/lib/ai/client";
import { attachmentDiscard, attachmentStage } from "@/lib/attachments/api";
import { endDraftAttachments } from "@/lib/attachments/store";
import {
  forgePrComment,
  forgePrsForBranch,
  forgeRepoLabels,
  forgeStatus,
  gitBranchAhead,
  gitBranchDiff,
  gitBranches,
  gitDefaultBranch,
  gitRemoteBranches,
  gitRemotes,
  gitStatus,
} from "@/lib/git/api";
import { runRemoteWrite } from "@/lib/git/queries";
import type {
  Branch,
  CommitSummary,
  ForgeStatus,
  RemoteBranch,
  RepoStatus,
} from "@/lib/git/types";
import { getReviewNote } from "@/lib/review-notes/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import {
  consumeLastFailed,
  hasLastFailed,
  settlePrCreate,
  startPrCreate,
  usePrCreateStore,
} from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
  resolveModel: vi.fn(async () => ({})),
}));
// The structured label pick's one model call.
vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: vi.fn(),
}));
// The create's push api is spied, never imported: only useCreatePr may name it
// (scripts/publish-hold-routes.test.mjs).
const forgePrCreate = vi.hoisted(() =>
  vi.fn(async () => ({
    number: 7,
    url: "https://github.com/me/project/pull/7",
  })),
);
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchAhead: vi.fn(),
  gitBranchDiff: vi.fn(),
  gitBranches: vi.fn(),
  gitRemotes: vi.fn(),
  forgeStatus: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitStatus: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitFetchRemote: vi.fn(async () => undefined),
  forgePrCreate,
  forgePrComment: vi.fn(async () => ({ failedAttachments: [] })),
  gitRemoteDefaultBranch: vi.fn(async () => "main"),
  forgePrsForBranch: vi.fn(async () => []),
  forgeIssueList: vi.fn(async () => []),
  forgeRepoLabels: vi.fn(async () => []),
  readRepoInstructions: vi.fn(async () => null),
  pathIsDir: vi.fn(async () => true),
  // Shell reads the dialog makes that these cases never need answered.
  gitRemoteUrl: vi.fn(() => new Promise(() => undefined)),
  forgeRepoWriteAccess: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
}));
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
vi.mock("@/lib/attachments/api", () => ({
  attachmentStage: vi.fn(),
  attachmentDiscard: vi.fn(async () => undefined),
}));
// Staging needs the full attachment harness, so the close-edge discard is read
// off the store's own export.
vi.mock("@/lib/attachments/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/attachments/store")>();
  return { ...actual, endDraftAttachments: vi.fn(actual.endDraftAttachments) };
});
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(async () => "origin"),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(async () => null),
}));
vi.mock("@/lib/review-notes/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/review-notes/store")>()),
  getReviewNote: vi.fn(async () => null),
  deleteReviewNote: vi.fn(async () => undefined),
}));
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: vi.fn(),
}));

const REPO = "C:/repo";
const REPO_B = "C:/repo-b";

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
  implemented: {},
} as unknown as ForgeStatus;

const DIFF = {
  text: "diff --git a/a.ts b/a.ts\n+x\n",
  truncated: false,
  files: [{ path: "a.ts", additions: 1, deletions: 0 }],
  excludedFiles: 0,
  unreadableFiles: 0,
};

const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));

const hostChange = vi.fn();
const closes = () => hostChange.mock.calls.filter(([o]) => o === false);

/** A stateful host: a close really closes and the next Open reseeds.
 *  `followRepo` serves the store's repository, as RepositoryView does. */
function Host({
  client,
  preset,
  defaultHead,
  followRepo,
}: {
  client: QueryClient;
  preset?: CreatePrPreset;
  defaultHead?: string;
  followRepo?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const live = useUiStore((s) => s.repoPath);
  return (
    <QueryClientProvider client={client}>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CreatePrDialog
        repoPath={followRepo && live ? live : REPO}
        defaultHead={defaultHead}
        preset={preset}
        open={open}
        onOpenChange={(next) => {
          hostChange(next);
          setOpen(next);
        }}
        host="pull-requests"
      />
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
}

type User = ReturnType<typeof userEvent.setup>;

async function mount(
  props: {
    preset?: CreatePrPreset;
    defaultHead?: string;
    followRepo?: boolean;
  } = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(<Host client={client} {...props} />);
  await waitFor(() => expect(gitBranches).toHaveBeenCalled());
  await settle();
  const user = userEvent.setup();
  await reopen(user);
  expect(await screen.findByText("1 commit to merge.")).toBeTruthy();
  return { user, client };
}

async function reopen(user: User) {
  await user.click(screen.getByRole("button", { name: "Open" }));
  await settle();
  expect(dialog()).not.toBeNull();
}

const dialog = () =>
  screen.queryByRole("dialog", { name: "Create pull request", hidden: true });
const inDialog = () => within(dialog() as HTMLElement);
const promptDialog = () => screen.queryByRole("dialog", { name: /^Discard/ });
const titleBox = () => screen.getByLabelText("Title") as HTMLInputElement;
const bodyBox = () =>
  inDialog().getByRole("textbox", { name: "Description", hidden: true });
const createButton = () =>
  inDialog().getByRole("button", { name: "Create pull request", hidden: true });

function overlay(): HTMLElement {
  const el = document.querySelector<HTMLElement>(
    '[data-slot="dialog-overlay"]',
  );
  if (el === null) throw new Error("no backdrop");
  return el;
}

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

async function expectClosedWithoutPrompt(prior = 0) {
  await settle();
  expect(promptDialog()).toBeNull();
  expect(closes()).toHaveLength(prior + 1);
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
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  useUiStore.setState({ repoPath: REPO });
  usePrCreateStore.setState({ byRepo: {} });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "feat" },
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranches).mockResolvedValue(
    ["feat", "main"].map((name) => ({ name, archived: false }) as Branch),
  );
  vi.mocked(gitRemoteBranches).mockResolvedValue([
    { name: "main", remote: "origin", lastCommitDate: "" },
  ] as RemoteBranch[]);
  vi.mocked(gitBranchAhead).mockResolvedValue([COMMIT]);
  vi.mocked(gitBranchDiff).mockResolvedValue(DIFF as never);
  vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(getReviewNote).mockResolvedValue(null);
  vi.mocked(createAiClient).mockResolvedValue({
    stream: () =>
      (async function* () {
        yield "Parser fix\n\nBody text";
      })(),
    testConnection: async () => ({ ok: true }),
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  // The failed-create latch is module state no store reset reaches.
  consumeLastFailed(REPO, "feat");
});

/** An open pull request from `feat` into `main`, in this repository. */
const DUPLICATE = {
  number: 5,
  url: "https://github.com/me/project/pull/5",
  title: "Earlier",
  state: "OPEN",
  headRefName: "feat",
  baseRefName: "main",
  crossRepository: false,
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("Create pull request: an untouched draft closes at once", () => {
  it.each(ROUTES)("$name closes with no prompt", async ({ close }) => {
    const { user } = await mount();
    await close(user);
    await expectClosedWithoutPrompt();
  });

  it("closes a preset open with the draft box toggled, with no prompt", async () => {
    const { user } = await mount({
      preset: { target: "origin", base: "main" },
      defaultHead: "feat",
    });
    await user.click(
      inDialog().getByRole("checkbox", { name: "Create as draft" }),
    );
    await user.type(titleBox(), "  ");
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

describe("Create pull request: a dirty draft asks first", () => {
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

  it("ends staged images only once the discard is confirmed", async () => {
    const { user } = await mount();
    const atOpen = vi.mocked(endDraftAttachments).mock.calls.length;
    // A staged image's reference is body text.
    await user.type(bodyBox(), "![shot](attachment.png)");
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Keep editing");
    expect(endDraftAttachments).toHaveBeenCalledTimes(atOpen);
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(endDraftAttachments).toHaveBeenCalledTimes(atOpen + 1);
  });
});

describe("Create pull request: only its own send skips the prompt", () => {
  // Control: return false from `isDirty` while `generating`; first failure:
  // no prompt is shown.
  it("asks while a generation runs", async () => {
    vi.mocked(createAiClient).mockResolvedValue({
      stream: () =>
        (async function* () {
          await new Promise(() => undefined);
          yield "";
        })(),
      testConnection: async () => ({ ok: true }),
    } as never);
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(inDialog().getByRole("button", { name: "Generate" }));
    // Running: the run's own Cancel sits beside the footer's.
    await waitFor(() =>
      expect(
        inDialog().getAllByRole("button", { name: "Cancel", hidden: true }),
      ).toHaveLength(2),
    );
    await pressEscape(user);
    await expectPrompt();
  });

  // Control: drop `readOnly={isSubmitting}` from Title; first failure: the
  // title reads "My title more".
  it("holds the title read-only while its create runs", async () => {
    forgePrCreate.mockImplementationOnce(() => new Promise(() => undefined));
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
    await user.type(titleBox(), " more");
    expect(titleBox()).toHaveValue("My title");
  });

  // Control: drop the repo-switch return's `keepEndedSend()`; first failure:
  // the reopened title is empty.
  it("keeps a draft whose submit a repo switch aborted after the dialog closed", async () => {
    const probe = deferred<never[]>();
    vi.mocked(forgePrsForBranch).mockImplementationOnce(() => probe.promise);
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await settle();
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    act(() => useUiStore.setState({ repoPath: "C:/other" }));
    await act(async () => probe.resolve([]));
    await settle();
    act(() => useUiStore.setState({ repoPath: REPO }));
    expect(forgePrCreate).not.toHaveBeenCalled();
    await reopen(user);
    expect(titleBox()).toHaveValue("My title");
  });

  // Control: drop the lane refusal's `keepEndedSend()`; first failure: the
  // reopened title is empty.
  it("keeps a draft another mount's lane refused after the dialog closed, through that create's success", async () => {
    const probe = deferred<never[]>();
    vi.mocked(forgePrsForBranch).mockImplementationOnce(() => probe.promise);
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await settle();
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    // The Compare panel claims the same head's lane first, and its create
    // then succeeds, which clears that head's shared latches.
    act(() => {
      startPrCreate(REPO, "feat", "main", {
        title: "Other",
        draft: false,
        lens: "origin",
        noun: "pull request",
      });
    });
    await act(async () => probe.resolve([]));
    await settle();
    expect(forgePrCreate).not.toHaveBeenCalled();
    act(() => settlePrCreate(REPO, "feat", "success"));
    await reopen(user);
    expect(titleBox()).toHaveValue("My title");
  });

  // Control: drop `createdGenRef.current = submitGen`; first failure: the
  // reopened title reads "My title".
  it("starts a fresh draft on a reopen during the create's follow-ups, which the success leaves open", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const comment = deferred<never>();
    vi.mocked(forgePrComment).mockImplementationOnce(() => comment.promise);
    const { user } = await mount();
    await screen.findByDisplayValue("Deposited note");
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrComment).toHaveBeenCalled());
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    await reopen(user);
    expect(titleBox()).toHaveValue("");
    await act(async () => comment.resolve({ failedAttachments: [] } as never));
    await settle();
    expect(closes()).toHaveLength(1);
    expect(dialog()).not.toBeNull();
  });
});

describe("Create pull request: only the dialog's own send skips the prompt", () => {
  // Control: drop the `consumeLastFailed` call from `onDiscard`; first failure:
  // `hasLastFailed` still reads true after the discard.
  it("asks after a failed create, and Discard draft spends its latch for a fresh reopen", async () => {
    forgePrCreate.mockImplementationOnce(async () => {
      throw new Error("create boom");
    });
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
    await settle();
    expect(dialog()).not.toBeNull();
    expect(hasLastFailed(REPO, "feat")).toBe(true);
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(hasLastFailed(REPO, "feat")).toBe(false);
    await reopen(user);
    expect(titleBox()).toHaveValue("");
  });

  it("asks once a failed create's head is changed, since the seed won't keep it", async () => {
    vi.mocked(gitBranches).mockResolvedValue(
      ["feat", "dev", "main"].map(
        (name) => ({ name, archived: false }) as Branch,
      ),
    );
    forgePrCreate.mockImplementationOnce(async () => {
      throw new Error("create boom");
    });
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
    await settle();
    const merge = () =>
      inDialog().getByRole("combobox", { name: "Merge", hidden: true });
    await user.click(merge());
    await user.click(await screen.findByRole("option", { name: /^dev/ }));
    await waitFor(() => expect(merge()).toHaveTextContent("dev"));
    await user.type(titleBox(), " again");
    await pressEscape(user);
    await expectPrompt();
  });

  // Control: drop the own-send skip from `isDirty`; first failure: no prompt
  // is shown.
  it("closes with no prompt while its create runs", async () => {
    forgePrCreate.mockImplementationOnce(() => new Promise(() => undefined));
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
    await pressEscape(user);
    await expectClosedWithoutPrompt();
  });

  // The dialog is one instance across repositories: a create left running in
  // one, then another repository's draft sent, then the first one settling.
  // Control: read form-core's `isSubmitting` for the hold; first failure: the
  // second repository's Title is not read-only.
  it("holds the next repository's send after the left repository's create settles", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Deposited note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const createA = deferred<never>();
    forgePrCreate
      .mockImplementationOnce(() => createA.promise)
      .mockImplementationOnce(() => new Promise(() => undefined));
    const { user } = await mount({ followRepo: true });
    await user.type(titleBox(), "A title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    act(() => useUiStore.setState({ repoPath: REPO_B }));
    await reopen(user);
    expect(await inDialog().findByText("1 commit to merge.")).toBeTruthy();
    expect(titleBox()).toHaveValue("");
    await user.type(titleBox(), "B title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(2));
    await act(async () =>
      createA.resolve({
        number: 8,
        url: "https://github.com/me/project/pull/8",
      } as never),
    );
    await settle();
    expect(titleBox()).toHaveAttribute("readonly");
    expect(bodyBox()).toHaveAttribute("readonly");
    expect(screen.getByDisplayValue("Deposited note")).toHaveAttribute(
      "readonly",
    );
    await pressEscape(user);
    await expectClosedWithoutPrompt(1);
    await reopen(user);
    expect(titleBox()).toHaveValue("B title");
  });

  // Control: drop the generation from the failure's `draftAlive`; first
  // failure: `hasLastFailed(REPO, "feat")` reads true.
  it("latches no failure over a draft a return to its repository reseeded", async () => {
    let failA!: (e: Error) => void;
    forgePrCreate.mockImplementationOnce(
      () =>
        new Promise<never>((_, reject) => {
          failA = reject;
        }),
    );
    const { user } = await mount({ followRepo: true });
    await user.type(titleBox(), "A title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    act(() => useUiStore.setState({ repoPath: REPO_B }));
    await reopen(user);
    await pressEscape(user);
    await expectClosedWithoutPrompt(1);
    act(() => useUiStore.setState({ repoPath: REPO }));
    await reopen(user);
    expect(titleBox()).toHaveValue("");
    await user.type(titleBox(), "Newer");
    await act(async () => failA(new Error("create boom")));
    await settle();
    expect(hasLastFailed(REPO, "feat")).toBe(false);
    expect(titleBox()).toHaveValue("Newer");
  });

  // Control: drop the `consumeLastFailed` call from `onDiscard`; first
  // failure: `hasLastFailed(REPO, "feat")` still reads true (the close-edge
  // read ends the images on any confirmed discard).
  it("Discard draft over another mount's failed latch ends the images and reopens fresh", async () => {
    let n = 0;
    vi.mocked(attachmentStage).mockImplementation(async (session) => {
      n += 1;
      return {
        session: session ?? "0".repeat(32),
        name: `image-${n}.png`,
        mime: "image/png",
        size: 2,
        width: 1,
        height: 1,
      };
    });
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    fireEvent.paste(bodyBox(), {
      clipboardData: {
        files: [
          new File([new Uint8Array([1, 2])], "shot.png", { type: "image/png" }),
        ],
        types: ["Files"],
        getData: () => "",
      },
    });
    await waitFor(() =>
      expect((bodyBox() as HTMLTextAreaElement).value).toContain(
        "](image-1.png)",
      ),
    );
    // The Compare panel's create on the same repo and head failed.
    settlePrCreate(REPO, "feat", "error");
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(attachmentDiscard).toHaveBeenCalled());
    expect(hasLastFailed(REPO, "feat")).toBe(false);
    await reopen(user);
    expect(titleBox()).toHaveValue("");
    expect((bodyBox() as HTMLTextAreaElement).value).not.toContain(
      "](image-1.png)",
    );
    expect(
      [...document.querySelectorAll("li")].some((li) =>
        (li.textContent ?? "").includes("image-1.png"),
      ),
    ).toBe(false);
  });

  // Control: key `retainedHead` on the form's head alone; first failure: the
  // latch under "feat" is still armed after the discard.
  it("Discard draft spends a failed latch under the head an open would seed while Merge is empty", async () => {
    // On the default branch, an open names no head.
    vi.mocked(gitStatus).mockResolvedValue({
      branch: { name: "main" },
      entries: [],
    } as unknown as RepoStatus);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(<Host client={client} />);
    await waitFor(() => expect(gitBranches).toHaveBeenCalled());
    await settle();
    const user = userEvent.setup();
    await reopen(user);
    const merge = inDialog().getByRole("combobox", {
      name: "Merge",
      hidden: true,
    });
    expect(merge).not.toHaveTextContent("feat");
    await user.type(titleBox(), "My title");
    // The opener now hands a head; the form's Merge stays empty.
    view.rerender(<Host client={client} defaultHead="feat" />);
    await settle();
    expect(merge).not.toHaveTextContent("feat");
    settlePrCreate(REPO, "feat", "error");
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(consumeLastFailed(REPO, "feat")).toBe(false);
    await reopen(user);
    expect(titleBox()).toHaveValue("");
  });

  // Control: drop `ownSendKeeps()` from `keepsDraft`; first failure: the
  // reopened title is empty.
  it("keeps a draft whose submit is still re-checking for a duplicate", async () => {
    const probe = deferred<never[]>();
    // The open's probe read hangs, so the submit joins it before its lane claim.
    vi.mocked(forgePrsForBranch).mockImplementationOnce(() => probe.promise);
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await settle();
    // Still before the lane claim: nothing was created yet.
    expect(forgePrCreate).not.toHaveBeenCalled();
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    await reopen(user);
    expect(titleBox()).toHaveValue("My title");
    // The re-check answers; the submit creates and closes its own draft.
    await act(async () => probe.resolve([]));
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
    await waitFor(() => expect(closes()).toHaveLength(2));
  });

  // Control: drop the duplicate arm's `keepEndedSend()`; first failure: the
  // reopened title is empty.
  it("keeps a draft whose re-check finds a duplicate after the dialog closed", async () => {
    const probe = deferred<never[]>();
    vi.mocked(forgePrsForBranch).mockImplementationOnce(() => probe.promise);
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await settle();
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    await act(async () => probe.resolve([DUPLICATE] as never[]));
    await settle();
    expect(forgePrCreate).not.toHaveBeenCalled();
    await reopen(user);
    expect(titleBox()).toHaveValue("My title");
  });

  // Control: drop `!openRef.current` from `keepEndedSend`; first failure: the
  // reopened title reads "My title".
  it("keeps nothing when the duplicate lands with the dialog open", async () => {
    const probe = deferred<never[]>();
    vi.mocked(forgePrsForBranch).mockImplementationOnce(() => probe.promise);
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await settle();
    await act(async () => probe.resolve([DUPLICATE] as never[]));
    await settle();
    expect(forgePrCreate).not.toHaveBeenCalled();
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    await reopen(user);
    expect(titleBox()).toHaveValue("");
  });
});

describe("Create pull request: a duplicate re-check cancelled after the dialog closed", () => {
  const LOOKUPS = { queryKey: ["repo", REPO, "prs"] };
  const refresh = async (client: QueryClient) => {
    await client.cancelQueries(LOOKUPS);
    await client.invalidateQueries(LOOKUPS);
  };
  const CANCELS: [string, (client: QueryClient) => Promise<unknown>][] = [
    ["the list's Refresh", refresh],
    [
      "the background poll",
      async (client) => {
        void client.cancelQueries(LOOKUPS, { silent: true });
        void client.invalidateQueries(LOOKUPS);
      },
    ],
    [
      "a remote write",
      (client) => runRemoteWrite(client, REPO, async () => undefined),
    ],
  ];

  /** A submit held on the open's first probe read, its dialog then closed. */
  async function closedMidRecheck() {
    vi.mocked(forgePrsForBranch).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    const refused = vi.spyOn(toast, "error");
    const { user, client } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await settle();
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    expect(forgePrsForBranch).toHaveBeenCalledTimes(1);
    return { user, client, refused };
  }

  // Control: drop the ask-again loop; first failure: the lookup is asked once.
  it.each(CANCELS)(
    "asks again after %s, so a request on the forge still stops the create",
    async (_, cancel) => {
      const { user, client, refused } = await closedMidRecheck();
      const replacement = deferred<never[]>();
      vi.mocked(forgePrsForBranch).mockImplementationOnce(
        () => replacement.promise,
      );
      await act(() => cancel(client));
      await settle();
      expect(forgePrsForBranch).toHaveBeenCalledTimes(2);
      expect(forgePrCreate).not.toHaveBeenCalled();
      await act(async () => replacement.resolve([DUPLICATE] as never[]));
      await settle();
      expect(refused).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("already exists"),
        expect.anything(),
      );
      expect(forgePrCreate).not.toHaveBeenCalled();
      expect(forgePrsForBranch).toHaveBeenCalledTimes(2);
      await reopen(user);
      expect(titleBox()).toHaveValue("My title");
    },
  );

  // Control: drop the `dataUpdatedAt` test from the loop; first failure: the
  // lookup isn't asked a third time.
  it.each(CANCELS.slice(0, 2))(
    "asks again after %s cancels the re-read of a stale answer, whose rows are no verdict",
    async (_, cancel) => {
      const refused = vi.spyOn(toast, "error");
      const { user, client } = await mount();
      await user.type(titleBox(), "My title");
      vi.mocked(forgePrsForBranch).mockImplementationOnce(
        () => new Promise(() => undefined),
      );
      act(() => void client.invalidateQueries(LOOKUPS));
      await settle();
      await user.click(createButton());
      await settle();
      await pressEscape(user);
      await expectClosedWithoutPrompt();
      expect(forgePrsForBranch).toHaveBeenCalledTimes(2);
      const replacement = deferred<never[]>();
      vi.mocked(forgePrsForBranch).mockImplementationOnce(
        () => replacement.promise,
      );
      await act(() => cancel(client));
      await settle();
      expect(forgePrsForBranch).toHaveBeenCalledTimes(3);
      await act(async () => replacement.resolve([DUPLICATE] as never[]));
      await settle();
      expect(refused).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("already exists"),
        expect.anything(),
      );
      expect(forgePrCreate).not.toHaveBeenCalled();
      expect(forgePrsForBranch).toHaveBeenCalledTimes(3);
    },
  );

  // Control: end the loop on `recheck.isError`; first failure, for the
  // Refresh: the lookup isn't asked a third time.
  it.each(CANCELS.slice(0, 2))(
    "asks again after %s cancels the re-read of a failed one, whose old error is no verdict",
    async (_, cancel) => {
      const refused = vi.spyOn(toast, "error");
      vi.mocked(forgePrsForBranch)
        .mockRejectedValueOnce({ kind: "gh", message: "down" })
        .mockImplementationOnce(() => new Promise(() => undefined));
      const { user, client } = await mount();
      await user.type(titleBox(), "My title");
      expect(forgePrsForBranch).toHaveBeenCalledTimes(1);
      await user.click(createButton());
      await settle();
      await pressEscape(user);
      await expectClosedWithoutPrompt();
      expect(forgePrsForBranch).toHaveBeenCalledTimes(2);
      vi.mocked(forgePrsForBranch).mockResolvedValueOnce([
        DUPLICATE,
      ] as never[]);
      await act(() => cancel(client));
      await settle();
      expect(forgePrsForBranch).toHaveBeenCalledTimes(3);
      expect(refused).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("already exists"),
        expect.anything(),
      );
      expect(forgePrCreate).not.toHaveBeenCalled();
    },
  );

  it("creates when the replacement read fails", async () => {
    const { client } = await closedMidRecheck();
    vi.mocked(forgePrsForBranch).mockRejectedValueOnce({
      kind: "gh",
      message: "down",
    });
    await act(() => refresh(client));
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(forgePrsForBranch).toHaveBeenCalledTimes(2);
  });

  // Control: drop `stillHere()` from the loop; first failure: the lookup is
  // asked a third time.
  it("stops asking once the repository switched, and creates nothing", async () => {
    const { user, client, refused } = await closedMidRecheck();
    vi.mocked(forgePrsForBranch).mockImplementationOnce(
      () => new Promise(() => undefined),
    );
    await act(() => refresh(client));
    await settle();
    expect(forgePrsForBranch).toHaveBeenCalledTimes(2);
    act(() => useUiStore.setState({ repoPath: "C:/other" }));
    await act(() => refresh(client));
    await settle();
    expect(forgePrsForBranch).toHaveBeenCalledTimes(2);
    expect(forgePrCreate).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();
    act(() => useUiStore.setState({ repoPath: REPO }));
    await reopen(user);
    expect(titleBox()).toHaveValue("My title");
  });
});

/** A generation whose stream waits on `gate`; `seen` holds its abort signal. */
function heldStream() {
  const gate = deferred<void>();
  const seen: { signal?: AbortSignal } = {};
  vi.mocked(createAiClient).mockResolvedValue({
    stream: (req: { abortSignal?: AbortSignal }) => {
      seen.signal = req.abortSignal;
      return (async function* () {
        await gate.promise;
        yield "Parser fix\n\nBody text";
      })();
    },
    testConnection: async () => ({ ok: true }),
  } as never);
  return { gate, seen };
}

async function startGeneration(user: User) {
  await user.click(inDialog().getByRole("button", { name: "Generate" }));
  // Running: the run's own Cancel sits beside the footer's.
  await waitFor(() =>
    expect(
      inDialog().getAllByRole("button", { name: "Cancel", hidden: true }),
    ).toHaveLength(2),
  );
}

async function stageImage() {
  vi.mocked(attachmentStage).mockImplementation(async (session) => ({
    session: session ?? "0".repeat(32),
    name: "image-1.png",
    mime: "image/png",
    size: 2,
    width: 1,
    height: 1,
  }));
  fireEvent.paste(bodyBox(), {
    clipboardData: {
      files: [
        new File([new Uint8Array([1, 2])], "shot.png", { type: "image/png" }),
      ],
      types: ["Files"],
      getData: () => "",
    },
  });
  await waitFor(() =>
    expect((bodyBox() as HTMLTextAreaElement).value).toContain(
      "](image-1.png)",
    ),
  );
}

const readyToasts = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([title]) => String(title).endsWith("ready"));

/** A draft with no Labels line over a repo with labels, so the run ends in
 *  the structured label pick, held until its abort; `seen` holds that signal.
 *  The abort rejects a task later, as a network call's does, so the pick
 *  settles after the dialog has closed. */
function heldLabelPick() {
  vi.mocked(forgeStatus).mockResolvedValue({
    ...GITHUB,
    implemented: { mrLabels: true },
  } as ForgeStatus);
  vi.mocked(forgeRepoLabels).mockResolvedValue([
    { name: "bug", color: "d73a4a", description: "" },
  ] as never);
  const seen: { signal?: AbortSignal } = {};
  vi.mocked(generateText).mockImplementation(((req: {
    abortSignal?: AbortSignal;
  }) => {
    seen.signal = req.abortSignal;
    return new Promise((_, reject) => {
      req.abortSignal?.addEventListener(
        "abort",
        () =>
          setTimeout(
            () => reject(new DOMException("aborted", "AbortError")),
            10,
          ),
        { once: true },
      );
    });
  }) as never);
  return seen;
}

describe("Create pull request: Discard draft really discards", () => {
  // Control: read the seed's discarded marker as false AND drop the hook
  // `discard`'s flag arming; first failure: the reopened title reads
  // "My title".
  it("cancels a running generation, and a reopen while it still runs is fresh", async () => {
    const ready = vi.spyOn(toast, "success");
    const held = heldStream();
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await startGeneration(user);
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(held.seen.signal?.aborted).toBe(true);
    await reopen(user);
    expect(titleBox()).toHaveValue("");
    await act(async () => held.gate.resolve());
    await settle();
    expect(titleBox()).toHaveValue("");
    expect(readyToasts(ready)).toEqual([]);
  });

  // The aborted stream ends with no draft, so the hook's swallow alone is not
  // what keeps the toast away here (the label pick's non-null cancel is).
  // Control: drop both the flag arming and `opts.cancel()` from the hook's
  // `discard`; first failure: the ready toast fired.
  it("a cancelled run settling while closed toasts nothing, and the reopen is fresh", async () => {
    const ready = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    const held = heldStream();
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await startGeneration(user);
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => held.gate.resolve());
    await settle();
    expect(readyToasts(ready)).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    await reopen(user);
    expect(titleBox()).toHaveValue("");
  });

  // The aborted pick still resolves the streamed draft, so only the hook's
  // swallow keeps this settle from latching. Control: drop the flag arming
  // from the hook's `discard`; first failure: the ready toast fired.
  it("a Discard during the label pick aborts it, toasts nothing, and the reopen is fresh", async () => {
    const ready = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    const pick = heldLabelPick();
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(inDialog().getByRole("button", { name: "Generate" }));
    await waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
    expect(titleBox()).toHaveValue("Parser fix");
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(pick.signal?.aborted).toBe(true);
    await settle();
    expect(readyToasts(ready)).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    await reopen(user);
    expect(titleBox()).toHaveValue("");
    expect(bodyBox()).toHaveValue("");
  });

  // Control: read the seed's discarded marker as false; first failure: the
  // reopened title reads "My title".
  it("reopens fresh while another create holds the head's lane", async () => {
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    act(() => {
      startPrCreate(REPO, "feat", "main", {
        title: "Other",
        draft: false,
        lens: "origin",
        noun: "pull request",
      });
    });
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    await reopen(user);
    expect(titleBox()).toHaveValue("");
  });

  // Control: drop `!discardedRef.current && ` from the close-edge image read;
  // first failure: `attachmentDiscard` is never called.
  it("ends staged images at the close while a generation runs, once", async () => {
    heldStream();
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await stageImage();
    await startGeneration(user);
    const before = vi.mocked(endDraftAttachments).mock.calls.length;
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(attachmentDiscard).toHaveBeenCalled());
    expect(endDraftAttachments).toHaveBeenCalledTimes(before + 1);
  });
});

describe("Create pull request: a clean close and Keep editing discard nothing", () => {
  // Control: have the guard's clean close call `onDiscard`; first failure:
  // the run's signal reads aborted.
  it("a clean close leaves a running generation going, and its draft waits", async () => {
    const ready = vi.spyOn(toast, "success");
    const held = heldStream();
    const { user } = await mount();
    await startGeneration(user);
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    expect(held.seen.signal?.aborted).toBe(false);
    await act(async () => held.gate.resolve());
    await settle();
    expect(readyToasts(ready)).toHaveLength(1);
    await reopen(user);
    expect(titleBox()).toHaveValue("Parser fix");
  });

  // Control: have the guard's clean close call `onDiscard`; first failure:
  // `hasLastFailed` reads false.
  it("a clean close spends no other mount's failed latch", async () => {
    const { user } = await mount();
    settlePrCreate(REPO, "feat", "error");
    await pressEscape(user);
    await expectClosedWithoutPrompt();
    expect(hasLastFailed(REPO, "feat")).toBe(true);
  });

  // Control: have Keep editing call `onDiscard`; first failure:
  // `hasLastFailed` reads false.
  it("Keep editing spends nothing", async () => {
    const held = heldStream();
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await stageImage();
    settlePrCreate(REPO, "feat", "error");
    await startGeneration(user);
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Keep editing");
    await settle();
    expect(hasLastFailed(REPO, "feat")).toBe(true);
    expect(held.seen.signal?.aborted).toBe(false);
    expect(attachmentDiscard).not.toHaveBeenCalled();
    expect(titleBox()).toHaveValue("My title");
  });
});

describe("Create pull request: Preview of a description the AI is still writing", () => {
  const FENCE = "```";
  const partial = `Parser fix\n\nIntro.\n\n${FENCE}mermaid\nflowchart LR\n  A --> B\n${FENCE}\n\nMore.`;
  const preview = () =>
    (dialog() as HTMLElement).querySelector(".markdown-body") as HTMLElement;

  // Control: drop `streaming={streaming}` from the Description field; first
  // failure: the diagram's note shows while the run still writes.
  it("holds a diagram fence as code until the run settles", async () => {
    const gate = deferred<void>();
    vi.mocked(createAiClient).mockResolvedValue({
      stream: () =>
        (async function* () {
          yield partial;
          await gate.promise;
        })(),
      testConnection: async () => ({ ok: true }),
    } as never);
    const { user } = await mount();
    await startGeneration(user);
    await waitFor(() =>
      expect((bodyBox() as HTMLTextAreaElement).value).toContain("More."),
    );
    await user.click(
      inDialog().getAllByRole("button", { name: "Preview", hidden: true })[0],
    );
    expect(preview().textContent).toContain("Intro.");
    expect(preview().querySelector("pre[data-mermaid-source]")).not.toBeNull();
    // No palette tokens in this document: a text the run no longer writes
    // settles at once as a diagram that couldn't be drawn, so the hold shows
    // as no note while paused and the note once the run settles.
    expect(preview().querySelector("[data-mermaid-note]")).toBeNull();
    expect(preview().querySelector("img")).toBeNull();
    await act(async () => gate.resolve());
    await waitFor(() =>
      expect(preview().querySelector("[data-mermaid-note]")).not.toBeNull(),
    );
  });

  // Control: pass `generating` to the Description field again; first failure:
  // no note while the label pick is still out.
  it("draws once the description is complete, while the label pick is still out", async () => {
    const pick = heldLabelPick();
    vi.mocked(createAiClient).mockResolvedValue({
      stream: () =>
        (async function* () {
          yield partial;
        })(),
      testConnection: async () => ({ ok: true }),
    } as never);
    const { user } = await mount();
    await user.click(inDialog().getByRole("button", { name: "Generate" }));
    await waitFor(() => expect(generateText).toHaveBeenCalledTimes(1));
    expect((bodyBox() as HTMLTextAreaElement).value).toContain("More.");
    await user.click(
      inDialog().getAllByRole("button", { name: "Preview", hidden: true })[0],
    );
    // No palette tokens here: a body the run no longer writes settles at once
    // as a diagram that couldn't be drawn.
    await waitFor(() =>
      expect(preview().querySelector("[data-mermaid-note]")).not.toBeNull(),
    );
    // The run is still out: its own Cancel sits beside the footer's.
    expect(pick.signal?.aborted).toBe(false);
    expect(
      inDialog().getAllByRole("button", { name: "Cancel", hidden: true }),
    ).toHaveLength(2);
  });
});
