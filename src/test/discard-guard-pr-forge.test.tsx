// Create pull request: a user close of a draft holding typed or generated
// text asks first; an untouched draft, and a close the next open keeps, never
// does. Each case's negative control is named beside it.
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
  forgeStatus,
  gitBranchAhead,
  gitBranchDiff,
  gitBranches,
  gitDefaultBranch,
  gitRemoteBranches,
  gitRemotes,
  gitStatus,
} from "@/lib/git/api";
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

/** A stateful host: a close really closes and the next Open reseeds. */
function Host({
  client,
  preset,
  defaultHead,
}: {
  client: QueryClient;
  preset?: CreatePrPreset;
  defaultHead?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <QueryClientProvider client={client}>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CreatePrDialog
        repoPath={REPO}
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
  props: { preset?: CreatePrPreset; defaultHead?: string } = {},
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
  return { user };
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

describe("Create pull request: a close the next open keeps never asks", () => {
  // Control: return false from `isDirty` on `hasLastFailed(repoPath, head)`;
  // first failure: no prompt is shown.
  it("asks after a failed create, whose draft the next open still keeps", async () => {
    forgePrCreate.mockImplementationOnce(async () => {
      throw new Error("create boom");
    });
    const { user } = await mount();
    await user.type(titleBox(), "My title");
    await user.click(createButton());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
    await settle();
    expect(dialog()).not.toBeNull();
    await pressEscape(user);
    await expectPrompt();
    await answer(user, "Discard draft");
    await waitFor(() => expect(dialog()).toBeNull());
    await reopen(user);
    expect(titleBox()).toHaveValue("My title");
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

  // Control: drop the keep arm from `isDirty`; first failure: no prompt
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

  // Control: peek the latch through `() => false` in the close-edge image
  // discard's `keepsDraft` read; first failure: the reopened draft's image is
  // no longer staged.
  it("keeps a draft whose head another mount's create failed on, images included", async () => {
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
    await reopen(user);
    expect(titleBox()).toHaveValue("My title");
    expect((bodyBox() as HTMLTextAreaElement).value).toContain(
      "](image-1.png)",
    );
    expect(attachmentDiscard).not.toHaveBeenCalled();
    expect(
      [...document.querySelectorAll("li")].some((li) =>
        (li.textContent ?? "").includes("image-1.png"),
      ),
    ).toBe(true);
  });

  // Control: key `retainedHead` on the form's head alone; first failure: the
  // reopened title is empty.
  it("keys a failed latch on the head an open would seed while Merge is empty", async () => {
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
    await reopen(user);
    expect(titleBox()).toHaveValue("My title");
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
