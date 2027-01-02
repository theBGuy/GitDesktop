// The two hoisted create dialogs as an agent session opens them: over the Agent
// tab, for a branch of its own, with a title and a description handed in, and
// without leaving the session. The host below wires them as RepositoryView does
// (create-pr-hoist.test.tsx holds it to that).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { toast } from "sonner";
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
import { LocalPrCreateHost } from "@/features/pulls/CreateLocalPrDialog";
import {
  CreatePrDialog,
  ForgePrCreateHost,
} from "@/features/pulls/CreatePrDialog";
import { TabPanel } from "@/features/repository/TabPanel";
import { createAiClient } from "@/lib/ai/client";
import { track } from "@/lib/analytics";
import { attachmentDiscard, attachmentStage } from "@/lib/attachments/api";
import {
  forgePrComment,
  forgeStatus,
  gitBranchAhead,
  gitBranchDiff,
  gitBranches,
  gitDefaultBranch,
  gitFetchRemote,
  gitRemoteBranches,
  gitRemotes,
  gitStatus,
} from "@/lib/git/api";
import {
  branchesOptions,
  forgeStatusOptions,
  remotesOptions,
} from "@/lib/git/queries";
import type {
  Branch,
  CommitSummary,
  ForgeStatus,
  RemoteBranch,
  RepoStatus,
} from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { createLocalPr } from "@/lib/pulls/local";
import { reviewNoteKey } from "@/lib/review-notes/queries";
import { getReviewNote } from "@/lib/review-notes/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { consumeLastFailed, usePrCreateStore } from "@/lib/stores/pr-create";
import { type ForgePrSeed, useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
  resolveModel: vi.fn(async () => ({})),
}));
// The create's push api is spied, never imported: only useCreatePr may name it
// (scripts/publish-hold-routes.test.mjs).
const { forgePrCreate, wrapper } = vi.hoisted(() => ({
  forgePrCreate: vi.fn(),
  // The real wrapper, for the case that reads what reaches the backend.
  wrapper: { send: null as ((...args: never[]) => unknown) | null },
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return { ...actual, invoke: vi.fn(actual.invoke) };
});
vi.mock("@/lib/git/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git/api")>();
  wrapper.send = actual.forgePrCreate;
  return {
    ...actual,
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
    gitRemoteUrl: vi.fn(() => new Promise(() => undefined)),
    forgeRepoWriteAccess: vi.fn(() => new Promise(() => undefined)),
  };
});
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
  repoIdentityUnmemoized: async (p: string) => p,
}));
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
vi.mock("@/lib/attachments/api", () => ({
  attachmentStage: vi.fn(),
  attachmentDiscard: vi.fn(async () => undefined),
}));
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
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  createLocalPr: vi.fn(),
}));
vi.mock("@/lib/automations/runner", () => ({ triggerAutomations: vi.fn() }));
vi.mock("@/lib/stores/pr-create-handoff", () => ({
  armPrCreateHandOff: vi.fn(),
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

const FEAT: ForgePrSeed = {
  head: "feat",
  base: "main",
  title: "Parse dates",
  body: "Reads every format.",
  creates: true,
};
const DEV: ForgePrSeed = {
  head: "dev",
  base: "main",
  title: "Dev words",
  body: "Dev body.",
  creates: true,
};

const branch = (name: string, over: Partial<Branch> = {}) =>
  ({
    name,
    archived: false,
    upstream: null,
    upstreamGone: false,
    ...over,
  }) as Branch;

const ui = () => useUiStore.getState();
const goTo = async (root: string) => {
  act(() => ui().openRepo({ root, name: root.slice("C:/".length) }));
  await settle();
};
const settle = (ms = 50) => act(() => new Promise((r) => setTimeout(r, ms)));

const setRepoTab = vi.fn();
const selectPrWithAlign = vi.fn();
const real = {
  setRepoTab: ui().setRepoTab,
  selectPrWithAlign: ui().selectPrWithAlign,
};

/** Flips what the page beside the dialogs shows; set by the mounted Page. */
let page: (next: { visible?: boolean; opener?: boolean }) => void;

function Page({ marked }: { marked: boolean }) {
  const [shown, setShown] = useState({ visible: true, opener: true });
  page = (next) => act(() => setShown((s) => ({ ...s, ...next })));
  const repoPath = useUiStore((s) => s.repoPath) ?? REPO;
  return (
    <>
      <div style={{ display: "none" }}>
        {marked ? (
          <textarea aria-label="Hidden box" data-create-pr-return="" />
        ) : null}
      </div>
      {shown.opener ? <button type="button">Create PR</button> : null}
      {marked ? (
        // A box that takes focus itself, over a control that could.
        <section aria-label="Session" tabIndex={-1} data-create-pr-return="">
          <button type="button">In the session</button>
        </section>
      ) : null}
      <TabPanel active={shown.visible}>
        <LocalPrCreateHost repoPath={repoPath} />
        <ForgePrCreateHost repoPath={repoPath} />
      </TabPanel>
      <ConfirmDialogHost />
    </>
  );
}

async function mount(opts: { marked?: boolean } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Page marked={opts.marked ?? false} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(gitBranches).toHaveBeenCalled());
  await settle();
  return { client, user: userEvent.setup() };
}

type User = ReturnType<typeof userEvent.setup>;

const dialog = () =>
  screen.queryByRole("dialog", { name: /pull request$/, hidden: true });
const inDialog = () => within(dialog() as HTMLElement);
const titleBox = () => screen.getByLabelText("Title") as HTMLInputElement;
const bodyBox = () =>
  inDialog().getByRole("textbox", { name: "Description", hidden: true });
const createButton = () => inDialog().getByRole("button", { name: /^Create / });
/** The app holds a button by `aria-disabled` as well, which `toBeEnabled` doesn't look at. */
function expectFree(button: HTMLElement) {
  expect(button).toBeEnabled();
  expect(button).not.toHaveAttribute("aria-disabled", "true");
}
const canCreate = () => waitFor(() => expectFree(createButton()));
const generateButton = () =>
  inDialog().getByRole("button", { name: "Generate" });
const canGenerate = () => waitFor(() => expectFree(generateButton()));
const prompt = () => screen.queryByRole("dialog", { name: /^Discard/ });

async function open(how: () => void) {
  act(how);
  await settle();
  expect(dialog()).not.toBeNull();
}
const openForge = (seed: ForgePrSeed) =>
  open(() => ui().openForgePrCreate(seed));
async function close(user: User) {
  await user.click(inDialog().getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(dialog()).toBeNull());
}
async function pickHead(user: User, name: string) {
  await user.click(screen.getByRole("combobox", { name: "Merge" }));
  await user.click(await screen.findByRole("option", { name }));
}
async function create(user: User) {
  await canCreate();
  await user.click(createButton());
}
const sentCreates = (call = 0) => forgePrCreate.mock.calls[call][11];

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A generation whose draft waits for `finish`. */
function heldDraft() {
  const gate = deferred<void>();
  vi.mocked(createAiClient).mockResolvedValue({
    stream: () =>
      (async function* () {
        await gate.promise;
        yield "Written words\n\nWritten body";
      })(),
    testConnection: async () => ({ ok: true }),
  } as never);
  return () => act(async () => gate.resolve());
}

/** Starts a generation, closes over it and lets it land: the draft waits. */
async function draftWaits(user: User) {
  const finish = heldDraft();
  await canGenerate();
  await user.click(inDialog().getByRole("button", { name: "Generate" }));
  await waitFor(() =>
    expect(inDialog().getAllByRole("button", { name: "Cancel" })).toHaveLength(
      2,
    ),
  );
  const buttons = inDialog().getAllByRole("button", { name: "Cancel" });
  await user.click(buttons[buttons.length - 1]);
  await waitFor(() => expect(dialog()).toBeNull());
  await finish();
  await settle();
}

type ToastCall = [string, { action?: { label: string; onClick: () => void } }];
const readyView = () => {
  const call = vi
    .mocked(toast.success)
    .mock.calls.findLast(([t]) => String(t).endsWith("ready")) as
    | ToastCall
    | undefined;
  if (!call?.[1].action) throw new Error("no ready toast with a View");
  return call[1].action.onClick;
};

/** A reviewer note for `feat` in one repository, which the page has read before. */
function noteWaitsIn(client: QueryClient, root: string) {
  const note = {
    body: "Words of the other one",
    savedAt: new Date().toISOString(),
  };
  vi.mocked(getReviewNote).mockImplementation(
    async (repo) => (repo === root ? note : null) as never,
  );
  client.setQueryData(reviewNoteKey(root, "feat"), note as never);
}

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(toast, "success");
  vi.spyOn(toast, "error");
  vi.spyOn(toast, "info");
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  useUiStore.setState({
    view: "repo",
    repoPath: REPO,
    repoName: "repo",
    localPrCreate: null,
    forgePrCreate: null,
    setRepoTab,
    selectPrWithAlign,
  });
  usePrCreateStore.setState({ byRepo: {} });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(getReviewNote).mockResolvedValue(null);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main" },
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranches).mockResolvedValue(
    ["feat", "dev", "main"].map((name) => branch(name)),
  );
  vi.mocked(gitRemoteBranches).mockResolvedValue([
    { name: "main", remote: "origin", lastCommitDate: "" },
  ] as RemoteBranch[]);
  vi.mocked(gitBranchAhead).mockResolvedValue([COMMIT]);
  vi.mocked(gitBranchDiff).mockResolvedValue(DIFF as never);
  vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  forgePrCreate.mockReset();
  forgePrCreate.mockResolvedValue({
    number: 7,
    url: "https://github.com/me/project/pull/7",
  });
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
  // The page is still mounted here.
  act(() => useUiStore.setState(real));
  for (const head of ["feat", "dev"]) consumeLastFailed(REPO, head);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("the forge dialog's seeded words", () => {
  it("start the title and the description, and an untouched close asks nothing", async () => {
    const { user } = await mount();
    expect(dialog()).toBeNull();
    await openForge(FEAT);
    expect(titleBox()).toHaveValue("Parse dates");
    expect(bodyBox()).toHaveValue("Reads every format.");
    expect(screen.getByRole("combobox", { name: "Merge" })).toHaveTextContent(
      "feat",
    );
    await user.click(inDialog().getByRole("button", { name: "Cancel" }));
    await settle();
    expect(prompt()).toBeNull();
    expect(ui().forgePrCreate).toBeNull();
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it("ask after an edit, and a confirmed discard starts from them again", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await user.type(titleBox(), " again");
    await user.click(inDialog().getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(prompt()).not.toBeNull());
    expect(ui().forgePrCreate).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(dialog()).toBeNull());
    await openForge(FEAT);
    expect(titleBox()).toHaveValue("Parse dates");
  });

  it("are left out by an opener that hands none in", async () => {
    await mount();
    await openForge({ head: "feat" });
    expect(titleBox()).toHaveValue("");
    expect(bodyBox()).toHaveValue("");
  });

  it("survive a hide and a show of the page, edits included", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await user.type(titleBox(), " again");
    page({ visible: false });
    await settle();
    page({ visible: true });
    await settle();
    expect(titleBox()).toHaveValue("Parse dates again");
  });
});

describe("the forge dialog's claim on a new branch", () => {
  it("goes out for the seeded, unpublished branch", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(sentCreates()).toBe(true);
  });

  it.each([
    [true, true],
    [undefined, false],
  ])("creates %s reaches the backend as %s", async (asked, sent) => {
    if (wrapper.send === null) throw new Error("no wrapper");
    forgePrCreate.mockImplementationOnce(wrapper.send);
    vi.mocked(invoke).mockResolvedValueOnce({ number: 7, url: "" });
    const { user } = await mount();
    await openForge({ ...FEAT, creates: asked });
    const before = vi.mocked(invoke).mock.calls.length;
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(vi.mocked(invoke).mock.calls[before]).toEqual([
      "forge_pr_create",
      {
        repoPath: REPO,
        base: "main",
        head: "feat",
        title: "Parse dates",
        body: "Reads every format.",
        draft: false,
        reviewers: null,
        labels: null,
        assignees: null,
        lens: "origin",
        attachments: null,
        creates: sent,
      },
    ]);
  });

  it("another head picked in the dialog sends no creates", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await pickHead(user, "dev");
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(forgePrCreate.mock.calls[0][2]).toBe("dev");
    expect(sentCreates()).toBeUndefined();
  });

  it("an opener that doesn't ask for it sends no creates", async () => {
    const { user } = await mount();
    await openForge({ ...FEAT, creates: false });
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(sentCreates()).toBeUndefined();
  });

  it("a retry after the branch was pushed sends no creates", async () => {
    forgePrCreate.mockRejectedValueOnce(new Error("create failed"));
    const { user } = await mount();
    await openForge(FEAT);
    vi.mocked(gitBranches).mockResolvedValue([
      branch("feat", { upstream: "origin/feat" }),
      branch("main"),
    ]);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(sentCreates(0)).toBe(true);
    await settle();
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(2));
    expect(sentCreates(1)).toBeUndefined();
  });

  it("a branch renamed here alone sends creates, and a retry after its push doesn't", async () => {
    vi.mocked(gitBranches).mockResolvedValue([
      branch("feat", {
        upstream: "origin/old",
        upstreamRemoteRef: "refs/heads/old",
        renamedFromUpstream: true,
      }),
      branch("main"),
    ]);
    forgePrCreate.mockRejectedValueOnce(new Error("create failed"));
    const { user } = await mount();
    await openForge(FEAT);
    vi.mocked(gitBranches).mockResolvedValue([
      branch("feat", {
        upstream: "origin/feat",
        upstreamRemoteRef: "refs/heads/feat",
      }),
      branch("main"),
    ]);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(sentCreates(0)).toBe(true);
    await settle();
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(2));
    expect(sentCreates(1)).toBeUndefined();
  });

  it("a branch that only tracks another one sends no creates", async () => {
    vi.mocked(gitBranches).mockResolvedValue([
      branch("feat", {
        upstream: "origin/main",
        upstreamRemoteRef: "refs/heads/main",
        renamedFromUpstream: false,
      }),
      branch("main"),
    ]);
    const { user } = await mount();
    await openForge(FEAT);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledOnce());
    expect(sentCreates(0)).toBeUndefined();
  });

  it("a branch whose upstream is gone still sends creates", async () => {
    vi.mocked(gitBranches).mockResolvedValue([
      branch("feat", { upstream: "origin/feat", upstreamGone: true }),
      branch("main"),
    ]);
    const { user } = await mount();
    await openForge(FEAT);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(sentCreates()).toBe(true);
  });

  it("a branch the list doesn't hold still sends creates", async () => {
    vi.mocked(gitBranches).mockResolvedValue([branch("dev"), branch("main")]);
    const { user } = await mount();
    await openForge(FEAT);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(sentCreates()).toBe(true);
  });
});

describe("the forge dialog's kept draft", () => {
  it("an open for another head has its own, and the kept one still waits", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await draftWaits(user);
    await openForge(DEV);
    expect(titleBox()).toHaveValue("Dev words");
    expect(screen.getByRole("combobox", { name: "Merge" })).toHaveTextContent(
      "dev",
    );
    await close(user);
    await openForge(FEAT);
    expect(titleBox()).toHaveValue("Written words");
    expect(screen.getByRole("combobox", { name: "Merge" })).toHaveTextContent(
      "feat",
    );
  });

  it("an open for the same head keeps it whole, over the seeded words", async () => {
    const { user } = await mount();
    await openForge({ ...FEAT, base: "dev" });
    await user.click(screen.getByRole("combobox", { name: "Base" }));
    await user.click(await screen.findByRole("option", { name: "main" }));
    await draftWaits(user);
    await openForge({ ...FEAT, base: "dev" });
    expect(titleBox()).toHaveValue("Written words");
    expect(screen.getByRole("combobox", { name: "Base" })).toHaveTextContent(
      "main",
    );
  });

  it("View shows the draft that was generated for another head", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await pickHead(user, "dev");
    await draftWaits(user);
    await open(readyView());
    expect(titleBox()).toHaveValue("Written words");
    expect(screen.getByRole("combobox", { name: "Merge" })).toHaveTextContent(
      "dev",
    );
  });

  it("a press for the seeded head shows the draft of the head picked since", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await pickHead(user, "dev");
    await draftWaits(user);
    await openForge(FEAT);
    expect(titleBox()).toHaveValue("Written words");
  });

  it("View opens nothing in another repository, and the draft waits in its own", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await draftWaits(user);
    const view = readyView();
    act(() => ui().openRepo({ root: REPO_B, name: "repo-b" }));
    await settle();
    act(view);
    await settle();
    expect(ui().forgePrCreate).toBeNull();
    expect(toast.info).toHaveBeenCalledWith(
      "Waiting in repo — switch back to see it.",
    );
    act(() => ui().openRepo({ root: REPO, name: "repo" }));
    await settle();
    await open(view);
    expect(titleBox()).toHaveValue("Written words");
  });
});

describe("the forge dialog over a running create", () => {
  const PR = { number: 7, url: "https://github.com/me/project/pull/7" };

  it("gives another head its own draft, which the first create's end leaves alone", async () => {
    const first = deferred<typeof PR>();
    forgePrCreate.mockReturnValueOnce(first.promise);
    const { user } = await mount();
    await openForge(FEAT);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    await close(user);
    await openForge(DEV);
    expect(titleBox()).toHaveValue("Dev words");
    await canCreate();
    await user.type(titleBox(), " more");
    await act(async () => first.resolve(PR));
    await settle();
    expect(ui().forgePrCreate).toEqual(DEV);
    expect(titleBox()).toHaveValue("Dev words more");
    expectFree(createButton());
  });

  it("counts a written description for the draft it sent, not the one that took the form", async () => {
    const first = deferred<typeof PR>();
    forgePrCreate.mockReturnValueOnce(first.promise);
    const { user } = await mount();
    await openForge(FEAT);
    await draftWaits(user);
    await open(readyView());
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    await close(user);
    await openForge(DEV);
    await act(async () => first.resolve(PR));
    await settle();
    const sent = vi
      .mocked(track)
      .mock.calls.find(([event]) => event.name === "pull_request_created");
    expect(sent?.[0]).toMatchObject({
      properties: { has_ai_description: true },
    });
  });

  it("closes on success without moving the tab or the selection", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await create(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(ui().forgePrCreate).toBeNull();
    expect(setRepoTab).not.toHaveBeenCalled();
    expect(selectPrWithAlign).not.toHaveBeenCalled();
  });

  it("writes nothing of the repository switched to, and its toast names the first", async () => {
    const first = deferred<typeof PR>();
    forgePrCreate.mockReturnValueOnce(first.promise);
    const { user } = await mount();
    await openForge(FEAT);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    act(() => ui().openRepo({ root: REPO_B, name: "repo-b" }));
    await settle();
    expect(ui().forgePrCreate).toBeNull();
    await openForge(DEV);
    expect(titleBox()).toHaveValue("Dev words");
    const epoch = ui().interactionEpoch;
    await act(async () => first.resolve(PR));
    await settle();
    expect(ui().forgePrCreate).toEqual(DEV);
    expect(titleBox()).toHaveValue("Dev words");
    expect(ui().interactionEpoch).toBe(epoch);
    expect(
      vi.mocked(toast.success).mock.calls.map(([title]) => title),
    ).toContain("Opened pull request #7 in repo");
  });
});

describe.each(["forge", "local"] as const)(
  "two sessions' drafts in the %s dialog",
  (kind) => {
    const ask = ({ head, base, title, body }: ForgePrSeed) =>
      open(() =>
        kind === "forge"
          ? ui().openForgePrCreate({ head, base, title, body, creates: true })
          : ui().openLocalPrCreate({
              defaultHead: head,
              defaultBase: base,
              title,
              body,
              stays: true,
            }),
      );
    const asked = () =>
      kind === "forge" ? ui().forgePrCreate : ui().localPrCreate;
    const sent = () =>
      kind === "forge" ? forgePrCreate : vi.mocked(createLocalPr);
    const isHeadShown = (name: string) =>
      expect(screen.getByRole("combobox", { name: "Merge" })).toHaveTextContent(
        name,
      );

    /** Presses Create for a create that waits, and closes over it. */
    async function sendAndClose(user: User) {
      const gate = deferred<void>();
      const before = sent().mock.calls.length;
      if (kind === "forge")
        forgePrCreate.mockImplementationOnce(async () => {
          await gate.promise;
          return { number: 7, url: "https://github.com/me/project/pull/7" };
        });
      else {
        const make = vi.mocked(createLocalPr).getMockImplementation();
        vi.mocked(createLocalPr).mockImplementationOnce(async (...args) => {
          await gate.promise;
          if (!make) throw new Error("no create");
          return make(...args);
        });
      }
      await create(user);
      await waitFor(() => expect(sent()).toHaveBeenCalledTimes(before + 1));
      await close(user);
      return {
        land: async () => {
          await act(async () => gate.resolve());
          await settle();
        },
        fail: async () => {
          await act(async () => gate.reject(new Error("push refused")));
          await settle();
        },
      };
    }

    it("a create that fails behind the other's dialog shows its words again", async () => {
      const { user } = await mount();
      await ask(FEAT);
      await user.type(titleBox(), " TYPED");
      await user.type(bodyBox(), " More.");
      const first = await sendAndClose(user);
      await ask(DEV);
      expect(titleBox()).toHaveValue("Dev words");
      await first.fail();
      expect(toast.error).toHaveBeenCalled();
      expect(titleBox()).toHaveValue("Dev words");
      isHeadShown("dev");
      await close(user);
      await ask(FEAT);
      expect(titleBox()).toHaveValue("Parse dates TYPED");
      expect(bodyBox()).toHaveValue("Reads every format. More.");
      isHeadShown("feat");
    });

    it("a running create keeps its draft, with Create held, past the other's dialog", async () => {
      const { user } = await mount();
      await ask(FEAT);
      await user.type(titleBox(), " TYPED");
      const first = await sendAndClose(user);
      await ask(DEV);
      await canCreate();
      await close(user);
      await ask(FEAT);
      expect(titleBox()).toHaveValue("Parse dates TYPED");
      // While its create runs, Create reads as running.
      expect(dialog()?.querySelector('[type="submit"]')).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      await first.fail();
      expect(titleBox()).toHaveValue("Parse dates TYPED");
      await create(user);
      await waitFor(() => expect(sent()).toHaveBeenCalledTimes(2));
      expect(JSON.stringify(sent().mock.calls[1])).toContain(
        "Parse dates TYPED",
      );
    });

    it("a create that went leaves the other's dialog open, and its own next one fresh", async () => {
      const { user } = await mount();
      await ask(FEAT);
      await user.type(titleBox(), " TYPED");
      const first = await sendAndClose(user);
      await ask(DEV);
      await user.type(titleBox(), " too");
      await first.land();
      expect(asked()).not.toBeNull();
      expect(titleBox()).toHaveValue("Dev words too");
      await sendAndClose(user);
      // The created lane holds a second forge create until the list shows it.
      act(() => usePrCreateStore.setState({ byRepo: {} }));
      await ask(FEAT);
      expect(titleBox()).toHaveValue("Parse dates");
      expect(bodyBox()).toHaveValue("Reads every format.");
    });

    it("a generation goes on behind the other's dialog, and View leaves both texts", async () => {
      const { user } = await mount();
      await ask(FEAT);
      const finish = heldDraft();
      await canGenerate();
      await user.click(inDialog().getByRole("button", { name: "Generate" }));
      await waitFor(() =>
        expect(
          inDialog().getAllByRole("button", { name: "Cancel" }),
        ).toHaveLength(2),
      );
      await user.click(
        inDialog().getAllByRole("button", { name: "Cancel" }).at(-1) as Element,
      );
      await waitFor(() => expect(dialog()).toBeNull());
      await ask(DEV);
      await user.type(titleBox(), " too");
      await finish();
      await settle();
      expect(titleBox()).toHaveValue("Dev words too");
      await open(readyView());
      await waitFor(() => isHeadShown("feat"));
      expect(titleBox()).toHaveValue("Written words");
      expect(prompt()).toBeNull();
      // Its text was taken off screen by another dialog, not thrown away.
      act(() =>
        kind === "forge"
          ? ui().closeForgePrCreate()
          : ui().closeLocalPrCreate(),
      );
      await waitFor(() => expect(dialog()).toBeNull());
      await ask(DEV);
      expect(titleBox()).toHaveValue("Dev words too");
    });

    it("only the dialog that is open answers the submit chord", async () => {
      const { user } = await mount();
      await ask(FEAT);
      const first = await sendAndClose(user);
      await first.fail();
      await ask(DEV);
      await canCreate();
      await user.click(titleBox());
      await user.keyboard("{Control>}{Enter}{/Control}");
      await waitFor(() => expect(sent()).toHaveBeenCalledTimes(2));
      await settle();
      expect(sent()).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(sent().mock.calls[1])).toContain("dev");
    });

    it("a failed create waits in its own repository while another one is used", async () => {
      const { user } = await mount();
      await ask(FEAT);
      await user.type(titleBox(), " TYPED");
      const first = await sendAndClose(user);
      act(() => ui().openRepo({ root: REPO_B, name: "repo-b" }));
      await settle();
      await first.fail();
      await ask(FEAT);
      // The same branch name there is another repository's.
      expect(titleBox()).toHaveValue("Parse dates");
      act(() => ui().openRepo({ root: REPO, name: "repo" }));
      await settle();
      await ask(DEV);
      expect(titleBox()).toHaveValue("Dev words");
      await close(user);
      await ask(FEAT);
      expect(titleBox()).toHaveValue("Parse dates TYPED");
    });

    it("typed text waits in its own repository after a switch from the open dialog", async () => {
      const { user } = await mount();
      await ask(FEAT);
      await user.type(titleBox(), " TYPED");
      await goTo(REPO_B);
      expect(dialog()).toBeNull();
      await ask(FEAT);
      expect(titleBox()).toHaveValue("Parse dates");
      await goTo(REPO);
      await ask(FEAT);
      expect(titleBox()).toHaveValue("Parse dates TYPED");
      // It waited for that one opening.
      await user.click(inDialog().getByRole("button", { name: "Cancel" }));
      await user.click(
        await screen.findByRole("button", { name: "Discard draft" }),
      );
      await waitFor(() => expect(dialog()).toBeNull());
      await ask(FEAT);
      expect(titleBox()).toHaveValue("Parse dates");
    });

    it("an untouched dialog leaves on a switch", async () => {
      const { user } = await mount();
      await ask(FEAT);
      await goTo(REPO_B);
      await goTo(REPO);
      await ask({ ...FEAT, title: "Newer words" });
      expect(titleBox()).toHaveValue("Newer words");
      await close(user);
    });

    it("the other repository's reviewer notes stay out of a draft that waits", async () => {
      const { client, user } = await mount();
      noteWaitsIn(client, REPO_B);
      await ask(FEAT);
      const gate = deferred<never>();
      sent().mockReturnValueOnce(gate.promise);
      await create(user);
      await waitFor(() => expect(sent()).toHaveBeenCalledTimes(1));
      await goTo(REPO_B);
      await act(async () => gate.reject(new Error("push refused")));
      await goTo(REPO);
      await ask(FEAT);
      const notes = screen.getByRole("button", { name: "Notes for reviewers" });
      expect(notes).toHaveAttribute("aria-expanded", "false");
      await user.click(notes);
      expect(screen.queryByDisplayValue("Words of the other one")).toBeNull();
    });

    it("a dialog that closed with nothing to keep leaves, and one with a draft stays", async () => {
      const { client, user } = await mount();
      const observers = () =>
        client
          .getQueryCache()
          .find({ queryKey: branchesOptions(REPO).queryKey })
          ?.getObserversCount() ?? 0;
      const none = observers();
      await ask(FEAT);
      expect(observers()).toBeGreaterThan(none);
      await close(user);
      await settle();
      expect(observers()).toBe(none);
      await ask(FEAT);
      const one = observers();
      const first = await sendAndClose(user);
      await settle();
      expect(observers()).toBe(one);
      await first.land();
      expect(observers()).toBe(none);
    });
  },
);

describe("a forge create whose follow-ups still run", () => {
  it("leaves the next dialog of the same branch open when they end", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Look here",
    } as never);
    const posted = deferred<{ failedAttachments: [] }>();
    vi.mocked(forgePrComment).mockReturnValueOnce(posted.promise as never);
    const { user } = await mount();
    await openForge(FEAT);
    await screen.findByDisplayValue("Look here");
    await create(user);
    await waitFor(() => expect(forgePrComment).toHaveBeenCalledTimes(1));
    await close(user);
    await settle();
    await openForge(FEAT);
    await user.type(titleBox(), " again");
    await act(async () => posted.resolve({ failedAttachments: [] }));
    await settle();
    expect(ui().forgePrCreate).toBe(FEAT);
    expect(titleBox()).toHaveValue("Parse dates again");
  });
});

describe("two sessions' images", () => {
  beforeEach(() => {
    const names = new Map<string, number>();
    let sessions = 0;
    vi.mocked(attachmentStage).mockImplementation(async (session) => {
      sessions += session === null ? 1 : 0;
      const own = session ?? `session-${sessions}`;
      const n = (names.get(own) ?? 0) + 1;
      names.set(own, n);
      return {
        session: own,
        name: `image-${n}.png`,
        mime: "image/png",
        size: 1,
        width: 1,
        height: 1,
      };
    });
    vi.mocked(attachmentDiscard).mockResolvedValue(undefined);
    URL.createObjectURL = vi.fn(() => "blob:staged");
    URL.revokeObjectURL = vi.fn();
  });

  const chip = () =>
    screen.queryByRole("button", { name: "Remove image-1.png" });
  async function stageOne() {
    fireEvent.paste(bodyBox(), {
      clipboardData: {
        files: [
          new File([new Uint8Array([1])], "shot.png", { type: "image/png" }),
        ],
        types: ["Files"],
        getData: () => "",
      },
    });
    await waitFor(() => expect(chip()).not.toBeNull());
  }
  async function failClosed(user: User) {
    const gate = deferred<never>();
    const before = forgePrCreate.mock.calls.length;
    forgePrCreate.mockReturnValueOnce(gate.promise);
    await create(user);
    await waitFor(() =>
      expect(forgePrCreate).toHaveBeenCalledTimes(before + 1),
    );
    await close(user);
    await act(async () => gate.reject(new Error("push refused")));
    await settle();
  }
  const discarded = () =>
    vi.mocked(attachmentDiscard).mock.calls.map(([session]) => session);

  it("wait with their own drafts, and go with them", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await stageOne();
    await failClosed(user);
    await openForge(DEV);
    expect(chip()).toBeNull();
    await stageOne();
    await failClosed(user);
    expect(discarded()).toEqual([]);
    await openForge(FEAT);
    expect(chip()).not.toBeNull();
    await user.click(inDialog().getByRole("button", { name: "Cancel" }));
    await user.click(
      await screen.findByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(discarded()).toEqual(["session-1"]));
    await openForge(DEV);
    expect(chip()).not.toBeNull();
    expect(bodyBox()).toHaveValue("Dev body. ![image](image-1.png)");
    expect(discarded()).toEqual(["session-1"]);
  });

  it("stay with the text that View takes off the screen", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await draftWaits(user);
    await openForge(DEV);
    await stageOne();
    vi.mocked(attachmentDiscard).mockClear();
    await open(readyView());
    await waitFor(() => expect(titleBox()).toHaveValue("Written words"));
    act(() => ui().closeForgePrCreate());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(discarded()).toEqual([]);
    await openForge(DEV);
    expect(chip()).not.toBeNull();
  });

  it.each(["typed", "sent"])(
    "stay with a %s draft after a switch from the open dialog",
    async (how) => {
      const { user } = await mount();
      await openForge(FEAT);
      await stageOne();
      vi.mocked(attachmentDiscard).mockClear();
      const gate = deferred<never>();
      if (how === "sent") {
        forgePrCreate.mockReturnValueOnce(gate.promise);
        await create(user);
        await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
      }
      await goTo(REPO_B);
      expect(dialog()).toBeNull();
      if (how === "sent")
        await act(async () => gate.reject(new Error("push refused")));
      await settle();
      expect(discarded()).toEqual([]);
      await goTo(REPO);
      await openForge(FEAT);
      expect(bodyBox()).toHaveValue(
        "Reads every format. ![image](image-1.png)",
      );
      expect(chip()).not.toBeNull();
    },
  );

  it("left behind by a page that is gone end with its next dialog, whichever branch", async () => {
    const first = await mount();
    await openForge(FEAT);
    await stageOne();

    await failClosed(first.user);
    // An earlier test's own leftovers went with this page's first dialog.
    vi.mocked(attachmentDiscard).mockClear();
    cleanup();
    await settle();
    expect(discarded()).toEqual([]);
    await mount();
    await openForge(DEV);
    await waitFor(() => expect(discarded()).toEqual(["session-1"]));
  });
});

describe("a dialog that its panel keeps for good", () => {
  let show: (open: boolean) => void;
  function Panel() {
    const [isOpen, setIsOpen] = useState(false);
    show = setIsOpen;
    return (
      <CreatePrDialog
        repoPath={useUiStore((s) => s.repoPath) ?? REPO}
        defaultHead="feat"
        open={isOpen}
        onOpenChange={setIsOpen}
        host="pull-requests"
      />
    );
  }
  async function mountPanel() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Panel />
      </QueryClientProvider>,
    );
    await settle();
    return { client, user: userEvent.setup() };
  }

  it("takes no reviewer notes of the repository that a switch shows", async () => {
    const { client, user } = await mountPanel();
    noteWaitsIn(client, REPO_B);
    await open(() => show(true));
    await user.type(titleBox(), "Mine");
    const gate = deferred<never>();
    forgePrCreate.mockReturnValueOnce(gate.promise);
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    await goTo(REPO_B);
    expect(dialog()).toBeNull();
    await act(async () => gate.reject(new Error("push refused")));
    await goTo(REPO);
    await open(() => show(true));
    expect(titleBox()).toHaveValue("Mine");
    const notes = screen.getByRole("button", { name: "Notes for reviewers" });
    await user.click(notes);
    expect(screen.queryByDisplayValue("Words of the other one")).toBeNull();
  });

  it("starts anew after a switch over typed text", async () => {
    const { user } = await mountPanel();
    await open(() => show(true));
    await user.type(titleBox(), "Mine");
    await goTo(REPO_B);
    await goTo(REPO);
    await open(() => show(true));
    expect(titleBox()).toHaveValue("");
  });
});

describe("the forge dialog across repositories and forks", () => {
  it("closes on a switch, and the next open there holds none of the text", async () => {
    const { user } = await mount();
    await openForge(FEAT);
    await user.type(titleBox(), " again");
    act(() => ui().openRepo({ root: REPO_B, name: "repo-b" }));
    expect(ui().forgePrCreate).toBeNull();
    await waitFor(() => expect(dialog()).toBeNull());
    expect(prompt()).toBeNull();
    await openForge({ head: "feat" });
    expect(titleBox()).toHaveValue("");
    expect(bodyBox()).toHaveValue("");
  });

  it("starts on the parent with its default base, and takes the handed base on the fork", async () => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { name: "main", remote: "upstream", lastCommitDate: "" },
      { name: "release", remote: "upstream", lastCommitDate: "" },
    ] as RemoteBranch[]);
    const { user } = await mount();
    await openForge({ ...FEAT, base: "dev" });
    expect(screen.getByRole("button", { name: "Parent" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const base = () => screen.getByRole("combobox", { name: "Base" });
    await waitFor(() => expect(base()).toHaveTextContent("main"));
    await user.click(base());
    await user.click(await screen.findByRole("option", { name: "release" }));
    await user.click(screen.getByRole("button", { name: "Fork" }));
    await waitFor(() => expect(base()).toHaveTextContent("dev"));
  });
});

describe("the forge dialog's base on a fork, by the branch a session started from", () => {
  const onParent = (...names: string[]) => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    vi.mocked(gitRemoteBranches).mockResolvedValue(
      names.map((name) => ({ name, remote: "upstream", lastCommitDate: "" })),
    );
  };
  /** As the session's header leaves them: the host and the remotes are read by then. */
  const mountRead = async () => {
    const mounted = await mount();
    mounted.client.setQueryData(forgeStatusOptions(REPO).queryKey, GITHUB);
    mounted.client.setQueryData(remotesOptions(REPO).queryKey, [
      "origin",
      "upstream",
    ]);
    return mounted;
  };
  const base = () => screen.getByRole("combobox", { name: "Base" });
  /** Without the field's arrow. */
  const shownBase = () =>
    base().querySelector('[data-slot="select-value"]')?.textContent;
  const onFork = { ...FEAT, base: undefined, parentBase: "release" };
  const press = async (user: User, name: "Parent" | "Fork") => {
    await user.click(screen.getByRole("button", { name }));
    return shownBase();
  };
  const pickBase = async (user: User, name: string) => {
    await user.click(base());
    await user.click(await screen.findByRole("option", { name }));
  };

  it.each<[string, string[], ForgePrSeed, string, string]>([
    [
      "the parent has it, though no branch here or on the fork does",
      ["main", "release"],
      onFork,
      "release",
      "main",
    ],
    [
      "the parent has it, and the fork another",
      ["dev", "main", "release"],
      { ...onFork, base: "dev" },
      "release",
      "dev",
    ],
    [
      "the parent doesn't have it, and its default fits the fork too",
      ["dev", "main"],
      { ...onFork, base: "dev", parentBase: "gone" },
      "main",
      "dev",
    ],
  ])(
    "goes by where it is created, back and forth: %s",
    async (_, names, seed, parent, fork) => {
      onParent(...names);
      const { user } = await mountRead();
      await openForge(seed);
      await waitFor(() => expect(base()).toHaveTextContent(parent));
      // Each at once, with no base of the other in between.
      const shown = [
        await press(user, "Fork"),
        await press(user, "Parent"),
        await press(user, "Fork"),
        await press(user, "Parent"),
      ];
      expect(shown).toEqual([fork, parent, fork, parent]);
      await settle();
      expect(base()).toHaveTextContent(parent);
    },
  );

  describe("one that origin has and nobody has here", () => {
    const onOrigin = (...parents: string[]) => {
      const at = (remote: string) => (name: string) => ({
        name,
        remote,
        lastCommitDate: "",
      });
      vi.mocked(gitRemoteBranches).mockResolvedValue([
        ...["main", "release"].map(at("origin")),
        ...parents.map(at("upstream")),
      ]);
    };
    const seed = { ...FEAT, base: "release", parentBase: "release" };
    const offered = async (user: User, label: string) => {
      await user.click(screen.getByRole("combobox", { name: label }));
      await screen.findByRole("option", { name: "main" });
      const names = screen
        .getAllByRole("option")
        .map(({ textContent }) => textContent ?? "");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
      return names;
    };
    const countedAgainst = () =>
      vi.mocked(gitBranchAhead).mock.calls.at(-1)?.slice(1);

    it("is shown, offered as a base alone, and what is counted, described and sent", async () => {
      onOrigin();
      vi.mocked(listUserWorktrees).mockResolvedValueOnce([
        { path: "C:/wt", branch: "release", isMain: false },
        { path: "C:/wt2", branch: "dev", isMain: false },
      ] as never);
      const finish = heldDraft();
      const { user } = await mount();
      await openForge(seed);
      expect(shownBase()).toBe("release");
      const [feat, dev, ...rest] = await offered(user, "Base");
      expect([feat, ...rest]).toEqual(["feat", "main", "release"]);
      // What is checked out under that name here isn't origin's.
      expect(dev).toMatch(/^dev./);
      expect(await offered(user, "Merge")).toEqual(["feat", dev, "main"]);
      await waitFor(() =>
        expect(countedAgainst()).toEqual([
          "refs/remotes/origin/release",
          "refs/heads/feat",
        ]),
      );
      await generate(user);
      await finish();
      await waitFor(() => expect(titleBox()).toHaveValue("Written words"));
      expect(diffedAgainst()).toEqual(["refs/remotes/origin/release"]);
      await create(user);
      await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
      expect(forgePrCreate.mock.calls[0]).toContain("release");
    });

    it("comes back after a look at the parent, which doesn't have it", async () => {
      vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
      onOrigin("main", "next");
      const { user } = await mountRead();
      await openForge(seed);
      await waitFor(() => expect(shownBase()).toBe("main"));
      expect(await offered(user, "Base")).toEqual(["main", "next"]);
      expect(await press(user, "Fork")).toBe("release");
      await settle();
      expect(shownBase()).toBe("release");
      expect(await press(user, "Parent")).toBe("main");
      expect(await press(user, "Fork")).toBe("release");
      await waitFor(() =>
        expect(countedAgainst()?.[0]).toBe("refs/remotes/origin/release"),
      );
    });

    it("gives way to the user's own pick, which stays", async () => {
      vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
      onOrigin("main", "next");
      const { user } = await mountRead();
      await openForge(seed);
      await waitFor(() => expect(shownBase()).toBe("main"));
      expect(await press(user, "Fork")).toBe("release");
      await pickBase(user, "main");
      await settle();
      expect(shownBase()).toBe("main");
      expect(await press(user, "Parent")).toBe("main");
      expect(await press(user, "Fork")).toBe("main");
    });

    it("isn't offered where no start branch was handed in", async () => {
      onOrigin();
      const { user } = await mount();
      await openForge({ ...FEAT, base: undefined, parentBase: undefined });
      expect(shownBase()).toBe("main");
      expect(await offered(user, "Base")).toEqual(["feat", "dev", "main"]);
    });
  });

  it("names none until the parent's branches are read", async () => {
    onParent("main", "release");
    const gate = deferred<undefined>();
    vi.mocked(gitFetchRemote).mockReturnValueOnce(gate.promise);
    const { user } = await mountRead();
    await openForge({ ...onFork, base: "dev" });
    expect(screen.getByText("Fetching upstream branches…")).toBeVisible();
    expect(base()).toBeDisabled();
    expect(shownBase()).toBe("");
    expect(await press(user, "Fork")).toBe("dev");
    expect(await press(user, "Parent")).toBe("");
    await act(async () => gate.resolve(undefined));
    await waitFor(() => expect(base()).toHaveTextContent("release"));
  });

  it("takes it when the host answers only once the dialog is open", async () => {
    onParent("main", "release");
    const gate = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(gate.promise);
    await mount();
    await openForge(onFork);
    expect(base()).toHaveTextContent("main");
    await act(async () => gate.resolve(GITHUB));
    await waitFor(() => expect(base()).toHaveTextContent("release"));
  });

  it.each<[string, string]>([
    ["another", "main"],
    ["the proposed one itself", "dev"],
  ])(
    "stays what the user picked through a later read and a switch: %s",
    async (_, picked) => {
      onParent("dev", "main", "release");
      const { client, user } = await mountRead();
      const seed = { ...onFork, parentBase: "dev" };
      await openForge(picked === "dev" ? seed : { ...seed, base: "dev" });
      await waitFor(() => expect(base()).toHaveTextContent("dev"));
      await pickBase(user, picked);
      onParent("dev", "main");
      await act(() =>
        client.invalidateQueries({
          queryKey: ["repo", REPO, "create-pr-parent-branches"],
        }),
      );
      await settle();
      expect(base()).toHaveTextContent(picked);
      expect(await press(user, "Fork")).toBe(picked);
      expect(await press(user, "Parent")).toBe(picked);
    },
  );

  const generate = async (user: User) => {
    await canGenerate();
    await user.click(generateButton());
    await settle();
  };
  const diffedAgainst = () =>
    vi.mocked(gitBranchDiff).mock.calls.map((call) => call[1]);
  const MOVED =
    "The base branch changed in the meantime. Press Generate again.";

  it("is what a draft describes when the host answers only after Generate", async () => {
    onParent("main", "release");
    const gate = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(gate.promise);
    const finish = heldDraft();
    const { user } = await mount();
    await openForge(onFork);
    await generate(user);
    await act(async () => gate.resolve(GITHUB));
    await waitFor(() => expect(base()).toHaveTextContent("release"));
    await finish();
    await waitFor(() => expect(titleBox()).toHaveValue("Written words"));
    expect(diffedAgainst()).toEqual(["refs/remotes/upstream/release"]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["by itself, and that is said", false],
    ["by the user's hand, without a word", true],
  ])("drops a draft whose base moved %s", async (_, byHand) => {
    const finish = heldDraft();
    const { client, user } = await mount();
    await openForge(onFork);
    await generate(user);
    await waitFor(() => expect(diffedAgainst()).toHaveLength(1));
    if (byHand) await pickBase(user, "dev");
    else {
      onParent("main", "release");
      act(() => {
        client.setQueryData(remotesOptions(REPO).queryKey, [
          "origin",
          "upstream",
        ]);
      });
      await waitFor(() => expect(base()).toHaveTextContent("release"));
    }
    await finish();
    await settle();
    expect(titleBox()).toHaveValue("Parse dates");
    expect(vi.mocked(toast.error).mock.calls).toEqual(byHand ? [] : [[MOVED]]);
  });

  /** Opened while the parent can't be fetched, and its start branch isn't here yet. */
  const openUnfetched = async () => {
    onParent("main", "next");
    vi.mocked(gitFetchRemote).mockRejectedValueOnce(new Error("no network"));
    const mounted = await mountRead();
    await openForge(onFork);
    await screen.findByText(/Couldn't fetch upstream/);
    expect(base()).toHaveTextContent("main");
    return mounted;
  };
  const readAgain = async (client: QueryClient) => {
    onParent("main", "next", "release");
    await act(() =>
      client.invalidateQueries({
        queryKey: ["repo", REPO, "create-pr-parent-branches"],
      }),
    );
    await settle();
  };

  it("is taken once a later fetch brings it", async () => {
    const { client } = await openUnfetched();
    vi.mocked(gitFetchRemote).mockRejectedValueOnce(new Error("no network"));
    await readAgain(client);
    expect(base()).toHaveTextContent("main");
    await readAgain(client);
    expect(base()).toHaveTextContent("release");
    expect(screen.queryByText(/Couldn't fetch upstream/)).toBeNull();
  });

  it.each(["next", "main"])(
    "is not taken over %s, which the user picked meanwhile",
    async (picked) => {
      const { client, user } = await openUnfetched();
      await pickBase(user, picked);
      await readAgain(client);
      expect(base()).toHaveTextContent(picked);
    },
  );

  it("leaves the base that a draft was written for", async () => {
    const finish = heldDraft();
    const { client, user } = await openUnfetched();
    await generate(user);
    await readAgain(client);
    expect(base()).toHaveTextContent("main");
    await finish();
    await waitFor(() => expect(titleBox()).toHaveValue("Written words"));
    await settle();
    expect(base()).toHaveTextContent("main");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("is taken after a generation that wrote nothing", async () => {
    const finish = heldDraft();
    const { client, user } = await openUnfetched();
    await generate(user);
    await readAgain(client);
    expect(base()).toHaveTextContent("main");
    await user.click(inDialog().getAllByRole("button", { name: "Cancel" })[0]);
    await finish();
    await waitFor(() => expect(base()).toHaveTextContent("release"));
    expect(titleBox()).toHaveValue("Parse dates");
  });

  it("leaves the base that a create was sent with, a failed one too", async () => {
    const sent = deferred<never>();
    forgePrCreate.mockReturnValue(sent.promise);
    const { client, user } = await openUnfetched();
    await create(user);
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalled());
    await readAgain(client);
    expect(base()).toHaveTextContent("main");
    await act(async () => sent.reject(new Error("refused")));
    await settle();
    expectFree(createButton());
    expect(base()).toHaveTextContent("main");
  });

  it("gives way where the other side doesn't have what was picked", async () => {
    onParent("main", "release", "next");
    const { user } = await mountRead();
    await openForge({ ...onFork, base: "dev" });
    await waitFor(() => expect(base()).toHaveTextContent("release"));
    await pickBase(user, "next");
    expect(await press(user, "Fork")).toBe("dev");
    expect(await press(user, "Parent")).toBe("release");
  });
});

const SESSION_LOCAL = {
  defaultHead: "feat",
  defaultBase: "main",
  title: "Parse dates",
  body: "Reads every format.",
  stays: true,
};
const COMPARE_LOCAL = { defaultHead: "feat", defaultBase: "main" };

describe("the local dialog's seeds", () => {
  it("leave the title and the description empty where none are handed in", async () => {
    await mount();
    await open(() =>
      ui().openLocalPrCreate({
        ...SESSION_LOCAL,
        title: undefined,
        body: undefined,
      }),
    );
    expect(titleBox()).toHaveValue("");
    expect(bodyBox()).toHaveValue("");
  });

  it("start the title and the description, and only an edit asks", async () => {
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    expect(titleBox()).toHaveValue("Parse dates");
    expect(bodyBox()).toHaveValue("Reads every format.");
    await close(user);
    expect(prompt()).toBeNull();
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await user.type(titleBox(), " again");
    await user.click(inDialog().getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(prompt()).not.toBeNull());
  });

  it("leave the store's field as exactly the object passed", () => {
    ui().openLocalPrCreate(COMPARE_LOCAL);
    expect(ui().localPrCreate).toBe(COMPARE_LOCAL);
    ui().openLocalPrCreate();
    expect(ui().localPrCreate).toEqual({});
  });

  it.each(["dev", "feat"])(
    "an open that stays, for %s, has its own draft, and Compare's still waits",
    async (head) => {
      const { user } = await mount();
      await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
      await draftWaits(user);
      await open(() =>
        ui().openLocalPrCreate({ ...SESSION_LOCAL, defaultHead: head }),
      );
      expect(titleBox()).toHaveValue("Parse dates");
      expect(screen.getByRole("combobox", { name: "Merge" })).toHaveTextContent(
        head,
      );
      await close(user);
      await open(() => ui().openLocalPrCreate());
      expect(titleBox()).toHaveValue("Written words");
    },
  );

  /** Types into the shared dialog, and has View show a session's draft over it. */
  async function takenOff(user: User, seed = {}, pickBase?: string) {
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await draftWaits(user);
    await open(() => ui().openLocalPrCreate(seed));
    await user.type(titleBox(), "Mine");
    await user.type(bodyBox(), "And why");
    if (pickBase) {
      await user.click(screen.getByRole("combobox", { name: "Base" }));
      await user.click(await screen.findByRole("option", { name: pickBase }));
    }
    await open(readyView());
    await waitFor(() => expect(titleBox()).toHaveValue("Written words"));
    act(() => ui().closeLocalPrCreate());
    await waitFor(() => expect(dialog()).toBeNull());
  }
  const isMine = () => {
    expect(titleBox()).toHaveValue("Mine");
    expect(bodyBox()).toHaveValue("And why");
  };

  it.each<[string, object, object, string?]>([
    ["Compare's for the same pair", COMPARE_LOCAL, { ...COMPARE_LOCAL }],
    ["the list's", COMPARE_LOCAL, {}],
    [
      "Compare's, with another base picked since",
      COMPARE_LOCAL,
      { ...COMPARE_LOCAL },
      "dev",
    ],
    [
      "Compare's for the pair picked since",
      COMPARE_LOCAL,
      { defaultHead: "feat", defaultBase: "dev" },
      "dev",
    ],
  ])(
    "text typed in Compare's waits when View shows a session's draft over it, for %s opening",
    async (_, seed, next, pickBase) => {
      const { user } = await mount();
      await takenOff(user, seed, pickBase);
      await open(() => ui().openLocalPrCreate(next));
      isMine();
      // A close asks for it like for any other.
      await user.click(inDialog().getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(prompt()).not.toBeNull());
    },
  );

  it("Compare's opening for another pair is a new one", async () => {
    const { user } = await mount();
    await takenOff(user, COMPARE_LOCAL);
    await open(() =>
      ui().openLocalPrCreate({ defaultHead: "dev", defaultBase: "main" }),
    );
    expect(titleBox()).toHaveValue("");
    expect(bodyBox()).toHaveValue("");
  });

  it("Compare's opening replaces a create that failed while closed", async () => {
    const gate = deferred<never>();
    vi.mocked(createLocalPr).mockReturnValueOnce(gate.promise);
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    await user.type(titleBox(), "Mine");
    await create(user);
    await waitFor(() => expect(createLocalPr).toHaveBeenCalledOnce());
    await close(user);
    await act(async () => gate.reject(new Error("no room")));
    await settle();
    await open(() => ui().openLocalPrCreate({ ...COMPARE_LOCAL }));
    expect(titleBox()).toHaveValue("");
  });

  it("a session's typed text waits when View shows Compare's draft over it", async () => {
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    await draftWaits(user);
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await user.type(titleBox(), " TYPED");
    await open(readyView());
    await waitFor(() => expect(titleBox()).toHaveValue("Written words"));
    act(() => ui().closeLocalPrCreate());
    await waitFor(() => expect(dialog()).toBeNull());
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    expect(titleBox()).toHaveValue("Parse dates TYPED");
  });

  it("Compare's typed text doesn't wait after a switch", async () => {
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    await user.type(titleBox(), "Mine");
    await goTo(REPO_B);
    await goTo(REPO);
    await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    expect(titleBox()).toHaveValue("");
  });

  it("any other open keeps a waiting draft as before", async () => {
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    await draftWaits(user);
    await open(() =>
      ui().openLocalPrCreate({ defaultHead: "dev", defaultBase: "main" }),
    );
    expect(titleBox()).toHaveValue("Written words");
  });
});

describe("where a local create lands", () => {
  const landed = async () => {
    await waitFor(() => expect(createLocalPr).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(dialog()).toBeNull());
  };
  const expectStayed = () => {
    expect(setRepoTab).not.toHaveBeenCalled();
    expect(selectPrWithAlign).not.toHaveBeenCalled();
    expect(vi.mocked(toast.success).mock.lastCall?.[0]).toMatch(
      /^Created local PR: /,
    );
  };
  const expectMoved = () => {
    expect(setRepoTab).toHaveBeenCalledWith("pulls");
    expect(selectPrWithAlign).toHaveBeenCalledWith({
      kind: "local",
      id: "pr-1",
    });
  };

  it("a create that stays leaves the tab and the selection", async () => {
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await create(user);
    await landed();
    expectStayed();
    expect(ui().localPrCreate).toBeNull();
  });

  it("Compare's opening beside a draft that stays moves, and leaves that one", async () => {
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await draftWaits(user);
    await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    expect(titleBox()).toHaveValue("");
    await user.type(titleBox(), "Mine");
    await create(user);
    await landed();
    expectMoved();
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    expect(titleBox()).toHaveValue("Written words");
  });

  it("View's reopen keeps a draft that stays", async () => {
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await draftWaits(user);
    await open(readyView());
    expect(titleBox()).toHaveValue("Written words");
    await create(user);
    await landed();
    expectStayed();
  });

  it("a plain open after a closed one that stayed moves", async () => {
    vi.mocked(gitStatus).mockResolvedValue({
      branch: { name: "feat" },
      entries: [],
    } as unknown as RepoStatus);
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await close(user);
    await open(() => ui().openLocalPrCreate());
    expect(titleBox()).toHaveValue("");
    await user.type(titleBox(), "Mine");
    await create(user);
    await landed();
    expectMoved();
  });

  it("Compare's create that ends late leaves a session's dialog open", async () => {
    const gate = deferred<void>();
    const make = vi.mocked(createLocalPr).getMockImplementation();
    vi.mocked(createLocalPr).mockImplementationOnce(async (...args) => {
      await gate.promise;
      if (!make) throw new Error("no create");
      return make(...args);
    });
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    await user.type(titleBox(), "Mine");
    await create(user);
    await waitFor(() => expect(createLocalPr).toHaveBeenCalledOnce());
    await close(user);
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await user.type(titleBox(), " TYPED");
    await act(async () => gate.resolve());
    await settle();
    expectMoved();
    expect(ui().localPrCreate).toBe(SESSION_LOCAL);
    expect(titleBox()).toHaveValue("Parse dates TYPED");
  });

  it("a later opening doesn't move a create already sent", async () => {
    const sent = deferred<void>();
    const make = vi.mocked(createLocalPr).getMockImplementation();
    vi.mocked(createLocalPr).mockImplementationOnce(async (...args) => {
      await sent.promise;
      if (!make) throw new Error("no create");
      return make(...args);
    });
    const { user } = await mount();
    await open(() => ui().openLocalPrCreate(SESSION_LOCAL));
    await create(user);
    await waitFor(() => expect(createLocalPr).toHaveBeenCalledTimes(1));
    await close(user);
    await open(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    await act(async () => sent.resolve());
    await settle();
    expectStayed();
    expect(ui().localPrCreate).toBe(COMPARE_LOCAL);
  });
});

describe("where focus lands after a close", () => {
  const session = () => screen.getByRole("region", { name: "Session" });
  const opener = () => screen.getByRole("button", { name: "Create PR" });
  const openings = [
    ["the forge dialog", () => ui().openForgePrCreate(FEAT)],
    [
      "the forge dialog, untitled",
      () => ui().openForgePrCreate({ head: "feat" }),
    ],
    ["the local dialog", () => ui().openLocalPrCreate(SESSION_LOCAL)],
  ] as const;

  async function openFrom(how: () => void) {
    act(() => opener().focus());
    await open(how);
    await waitFor(() =>
      expect(dialog()?.contains(document.activeElement)).toBe(true),
    );
  }

  it.each(openings)("%s: on the opener while it is there", async (_, how) => {
    const { user } = await mount({ marked: true });
    await openFrom(how);
    await close(user);
    await settle();
    expect(document.activeElement).toBe(opener());
  });

  // Also the hidden panel's case: its marked box comes first in the document.
  it.each(openings)(
    "%s: on the marked element, past a hidden one, when the opener is gone",
    async (_, how) => {
      const { user } = await mount({ marked: true });
      await openFrom(how);
      page({ opener: false });
      await close(user);
      await settle();
      expect(document.activeElement).toBe(session());
    },
  );

  it("an Enter still held from Cancel presses nothing in the marked element", async () => {
    const { user } = await mount({ marked: true });
    await openFrom(openings[0][1]);
    page({ opener: false });
    act(() => inDialog().getByRole("button", { name: "Cancel" }).focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(session()));
    const held = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    session().dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
  });

  it("on the marked element when nothing had focus at the open", async () => {
    const { user } = await mount({ marked: true });
    expect(document.activeElement).toBe(document.body);
    await open(openings[0][1]);
    await close(user);
    await settle();
    expect(document.activeElement).toBe(session());
  });

  it("stays where it went while the dialog faded", async () => {
    await mount({ marked: true });
    await openFrom(openings[0][1]);
    page({ opener: false });
    const elsewhere = screen.getByText("In the session");
    act(() => ui().closeForgePrCreate());
    act(() => elsewhere.focus());
    expect(dialog()).not.toBeNull();
    await waitFor(() => expect(dialog()).toBeNull());
    await settle();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("Compare's local opening leaves the mark alone", async () => {
    const { user } = await mount({ marked: true });
    await openFrom(() => ui().openLocalPrCreate(COMPARE_LOCAL));
    page({ opener: false });
    await close(user);
    await settle();
    expect(document.activeElement).not.toBe(session());
  });
});
