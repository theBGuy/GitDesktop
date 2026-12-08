import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import { CreateLocalPrDialog } from "@/features/pulls/CreateLocalPrDialog";
import { CreatePrDialog } from "@/features/pulls/CreatePrDialog";
import { createAiClient } from "@/lib/ai/client";
import { aiExcludePatterns } from "@/lib/ai/ignore";
import {
  forgeIssueList,
  forgeRepoLabels,
  forgeRepoWriteAccess,
  forgeStatus,
  gitBranchAhead,
  gitBranchDiff,
  gitBranches,
  gitDefaultBranch,
  gitRemoteBranches,
  gitRemoteDefaultBranch,
  gitRemotes,
  gitRemoteUrl,
  gitStatus,
} from "@/lib/git/api";
import { remotesOptions } from "@/lib/git/queries";
import type {
  Branch,
  CommitSummary,
  ForgeStatus,
  IssueInfo,
  RemoteBranch,
  RemoteLens,
  RepoLabel,
  RepoStatus,
} from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { loadRepoLens } from "@/lib/repo-lens/store";
import { reviewNoteOptions } from "@/lib/review-notes/queries";
import { getReviewNote } from "@/lib/review-notes/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { usePrCreateStore } from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

/** Shell reads these cases never need answered. Each stays pending through its
 *  test and answers an inert value at teardown, so no read outlives a test. */
const shell = vi.hoisted(() => {
  const answers: (() => void)[] = [];
  let settled = 0;
  return {
    held<T>(value: T) {
      return () =>
        new Promise<T>((resolve) => {
          answers.push(() => resolve(value));
        }).finally(() => {
          settled += 1;
        });
    },
    drain: () => {
      for (const answer of answers.splice(0)) answer();
    },
    settled: () => settled,
    reset: () => {
      settled = 0;
    },
  };
});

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
  gitBranches: vi.fn(),
  gitRemotes: vi.fn(),
  forgeStatus: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitStatus: vi.fn(),
  gitDefaultBranch: vi.fn(),
  forgeIssueList: vi.fn(),
  forgeRepoLabels: vi.fn(),
  gitFetchRemote: vi.fn(async () => undefined),
  gitRemoteDefaultBranch: vi.fn(async () => "main"),
  forgePrsForBranch: vi.fn(async () => []),
  readRepoInstructions: vi.fn(async () => null),
  pathIsDir: vi.fn(async () => true),
  getSecret: vi.fn(async () => null),
  gitRemoteUrl: vi.fn(shell.held("")),
  forgeRepoWriteAccess: vi.fn(shell.held(null)),
}));
// The linked-issue cluster keys its state on the repo identity.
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
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(shell.held([])),
}));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(shell.held("origin")),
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
const PARENT_BASE = "refs/remotes/upstream/main";

const GITHUB = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "me/project",
  host: "github.com",
  login: "me",
  capabilities: {},
  implemented: { issues: true, mrLabels: true },
} as unknown as ForgeStatus;

const commit = (n: number, subject: string) =>
  ({
    hash: String(n).repeat(40),
    shortHash: String(n).repeat(7),
    subject,
  }) as unknown as CommitSummary;

/** The fork-side range has one commit; the parent's base has two others. */
const FORK_COMMITS = [commit(1, "fork only tweak")];
const UPSTREAM_COMMITS = [
  commit(2, "upstream parser fix"),
  commit(3, "upstream crash guard"),
];

const label = (name: string) =>
  ({ id: `L_${name}`, name, color: "ededed" }) as RepoLabel;

const issue = (number: number, title: string): IssueInfo => ({
  number,
  url: `https://github.com/o/r/issues/${number}`,
  title,
  state: "OPEN",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  author: null,
  labels: [],
});

/** Per lens, so the prompt tells which target a run read. */
const LABELS: Record<RemoteLens, RepoLabel[]> = {
  upstream: [label("parent-area"), label("bug")],
  origin: [label("fork-only"), label("bug")],
};
const ISSUES: Record<RemoteLens, IssueInfo[]> = {
  upstream: [issue(31, "Parent parser crash")],
  origin: [issue(77, "Fork chore")],
};

const DIFF = {
  text: "diff --git a/a.ts b/a.ts\n+x\n",
  truncated: false,
  files: [{ path: "a.ts", additions: 1, deletions: 0 }],
  excludedFiles: 0,
  unreadableFiles: 0,
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const macrotask = () => act(() => new Promise((r) => setTimeout(r, 0)));
const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));

let prompts: string[] = [];
/** What each stream answers. */
let draft = "Parser fix\n\nBody text";

function setRepo() {
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "feat" },
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranches).mockResolvedValue(
    ["aaa-old", "feat", "main"].map(
      (name) => ({ name, archived: false }) as Branch,
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  prompts = [];
  draft = "Parser fix\n\nBody text";
  useUiStore.setState({ repoPath: REPO });
  usePrCreateStore.setState({ byRepo: {} });
  setRepo();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitRemoteBranches).mockResolvedValue([
    { name: "main", remote: "upstream", lastCommitDate: "" },
  ] as RemoteBranch[]);
  vi.mocked(gitBranchAhead).mockImplementation(async (_repo, base) =>
    base === PARENT_BASE ? UPSTREAM_COMMITS : FORK_COMMITS,
  );
  vi.mocked(gitBranchDiff).mockResolvedValue(DIFF as never);
  vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(forgeRepoLabels).mockImplementation(
    async (_repo, lens) => LABELS[lens],
  );
  vi.mocked(forgeIssueList).mockImplementation(
    async (_repo, _state, _limit, lens) => ISSUES[lens],
  );
  vi.mocked(createAiClient).mockResolvedValue({
    // Labels and issue candidates ride the system part, so both are kept.
    stream: (req: { system?: string; prompt: string }) => {
      prompts.push(`${req.system ?? ""}\n${req.prompt}`);
      return (async function* () {
        yield draft;
      })();
    },
    testConnection: async () => ({ ok: true }),
  } as never);
});

// Unmounts first, so no consumer renders the inert answers.
afterEach(async () => {
  cleanup();
  await act(async () => shell.drain());
  const calls = [
    gitRemoteUrl,
    forgeRepoWriteAccess,
    listUserWorktrees,
    loadRepoLens,
  ].reduce((n, m) => n + vi.mocked(m).mock.calls.length, 0);
  expect(shell.settled()).toBe(calls);
  shell.reset();
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

/** Mounts closed, lets the shell reads answer, then opens. */
async function openCreate() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (open: boolean) => (
    <QueryClientProvider client={client}>
      <CreatePrDialog
        repoPath={REPO}
        open={open}
        onOpenChange={() => undefined}
        host="pull-requests"
      />
    </QueryClientProvider>
  );
  const view = render(ui(false));
  await waitFor(() => expect(gitBranches).toHaveBeenCalled());
  await settle();
  view.rerender(ui(true));
  await settle();
  return client;
}

const generateButton = () => screen.getByRole("button", { name: "Generate" });
const findGenerate = () => screen.findByRole("button", { name: "Generate" });
/** The run's Cancel, present only while it runs; it renders before the
 *  dialog footer's. */
const runCancel = () => {
  const cancels = screen.getAllByRole("button", { name: "Cancel" });
  expect(cancels).toHaveLength(2);
  return cancels[0];
};
const targetButton = (name: "Parent" | "Fork") =>
  screen.getByRole("button", { name });
const issueChip = (n: number) =>
  screen.queryByRole("button", { name: `Remove #${n}` });
const lensCalls = (mock: Mock, lensArg: number) =>
  mock.mock.calls.map((args) => args[lensArg]);

type Press = "button" | "chord";
async function press(user: ReturnType<typeof userEvent.setup>, how: Press) {
  if (how === "button") {
    await user.click(generateButton());
    return;
  }
  screen.getByLabelText("Title").focus();
  await user.keyboard("{Control>}g{/Control}");
}

/** The run is past its stream and its settle. */
async function runSettled() {
  await findGenerate();
  await settle();
}

const PRESSES: Press[] = ["button", "chord"];

describe.each(PRESSES)("CreatePrDialog input wait (%s)", (how) => {
  // Controls: make `runFromDiff` build the prompt without awaiting `inputs`,
  // first failure A1; make the run read the issue page without awaiting it,
  // first failure A1b in the labels-first case; make it read the labels
  // without awaiting them, first failure A1b in the page-first case.
  it.each([
    ["labels", "issue page"],
    ["issue page", "labels"],
  ] as const)(
    "streams once the %s, then the %s answer (a)",
    async (first, second) => {
      const labels = deferred<RepoLabel[]>();
      const page = deferred<IssueInfo[]>();
      vi.mocked(forgeRepoLabels).mockReturnValue(labels.promise);
      vi.mocked(forgeIssueList).mockReturnValue(page.promise);
      const answer = {
        labels: () => labels.resolve([label("area-parse")]),
        "issue page": () => page.resolve([issue(12, "Parser crash on save")]),
      };
      const user = userEvent.setup();
      await openCreate();
      expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
      await press(user, how);
      await waitFor(() => expect(gitBranchDiff).toHaveBeenCalled());
      await macrotask();
      // A1
      expect(runCancel()).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Generate" })).toBeNull();
      expect(createAiClient).not.toHaveBeenCalled();
      await act(async () => answer[first]());
      await macrotask();
      // A1b: the other list still holds the run.
      expect(runCancel()).toBeInTheDocument();
      expect(createAiClient).not.toHaveBeenCalled();
      await act(async () => answer[second]());
      // A2
      await waitFor(() => expect(prompts).toHaveLength(1));
      expect(createAiClient).toHaveBeenCalledTimes(1);
      // A3, A4
      expect(prompts[0]).toContain("## Labels");
      expect(prompts[0]).toContain("area-parse");
      // A candidate line; the prompt's own examples spell `#123`.
      expect(prompts[0]).toMatch(/^- #12 /m);
      expect(prompts[0]).toContain("Parser crash on save");
      await runSettled();
    },
  );

  // Control: map a rejected read to a pending one in `awaitQueryInput`; first
  // failure: the wait for the stream call.
  it("streams without labels when the label read failed (b)", async () => {
    vi.mocked(forgeRepoLabels).mockRejectedValue(new Error("labels boom"));
    const user = userEvent.setup();
    await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await press(user, how);
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(prompts[0]).not.toContain("## Labels");
    await runSettled();
  });

  // Control: drop the abort arm of `startInputWait`; first failure: the query
  // for the Generate button.
  it("ends the wait on Cancel without a stream (c)", async () => {
    const labels = deferred<RepoLabel[]>();
    vi.mocked(forgeRepoLabels).mockReturnValue(labels.promise);
    const user = userEvent.setup();
    await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await press(user, how);
    await waitFor(() => expect(runCancel()).toBeInTheDocument());
    await user.click(runCancel());
    expect(await findGenerate()).toBeInTheDocument();
    expect(createAiClient).not.toHaveBeenCalled();
    await act(async () => labels.resolve(LABELS.origin));
    await settle();
    expect(createAiClient).not.toHaveBeenCalled();
  });

  // Control: drop the supplier's `signal.aborted` check after the range
  // await; first failure A1 (the run then waits on the held ignore read).
  it("starts no diff after a Cancel during the lens gate (c, gate pending)", async () => {
    const status = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(status.promise);
    const ignore = deferred<string[]>();
    vi.mocked(aiExcludePatterns).mockReturnValueOnce(ignore.promise);
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    const user = userEvent.setup();
    await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await press(user, how);
    await waitFor(() => expect(runCancel()).toBeInTheDocument());
    await user.click(runCancel());
    // A1
    expect(await findGenerate()).toBeInTheDocument();
    // A2
    expect(gitBranchDiff).not.toHaveBeenCalled();
    await act(async () => status.resolve(GITHUB));
    await act(async () => ignore.resolve([]));
    await settle();
    // A3
    expect(gitBranchDiff).not.toHaveBeenCalled();
    expect(createAiClient).not.toHaveBeenCalled();
  });

  // Control: inside the resolver, take the run's target from the dialog's
  // live lens in place of `runTarget`; first failure A1.
  it("keeps the pressed target's inputs across a flip to Fork (d)", async () => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    draft = "Parser fix\n\nBody text\n\nLabels: bug\nCloses: #31";
    const user = userEvent.setup();
    await openCreate();
    await waitFor(() =>
      expect(targetButton("Parent")).toHaveAttribute("aria-pressed", "true"),
    );
    expect(await screen.findByText("2 commits to merge.")).toBeInTheDocument();
    await waitFor(() =>
      expect(lensCalls(forgeIssueList as Mock, 3)).toContain("upstream"),
    );
    await settle();
    const settings = deferred<typeof DEFAULT_SETTINGS>();
    vi.mocked(loadSettings).mockReturnValueOnce(settings.promise);
    const loads = vi.mocked(loadSettings).mock.calls.length;
    await press(user, how);
    // The run's own settings read is the one held.
    expect(vi.mocked(loadSettings).mock.calls.length).toBe(loads + 1);
    await user.click(targetButton("Fork"));
    await waitFor(() =>
      expect(targetButton("Fork")).toHaveAttribute("aria-pressed", "true"),
    );
    await act(async () => settings.resolve(DEFAULT_SETTINGS));
    await waitFor(() => expect(prompts).toHaveLength(1));
    // A1
    expect(prompts[0]).toContain("#31");
    expect(prompts[0]).toContain("Parent parser crash");
    expect(prompts[0]).toContain("parent-area");
    // A2
    expect(prompts[0]).not.toContain("#77");
    expect(prompts[0]).not.toContain("fork-only");
    await runSettled();
    // A3: the flip moved the dialog off the run's identity, so nothing landed.
    expect(screen.getByLabelText("Title")).not.toHaveValue("Parser fix");
    expect(screen.queryByText("bug")).toBeNull();
    expect(issueChip(31)).toBeNull();
    // A4
    await user.click(targetButton("Parent"));
    await settle();
    expect(issueChip(31)).toBeNull();
  });

  // Controls: seed `runTarget` from the press-time `labelTarget` and never
  // assign it, first failure A1; make the dialog's `range` resolver always
  // answer undefined, first failure B1.
  it("reads the parent's inputs and range once the gate answers (e)", async () => {
    const status = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(status.promise);
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    draft = "Parser fix\n\nBody text\n\nCloses: #31";
    const user = userEvent.setup();
    await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await press(user, how);
    await settle();
    // B1
    expect(gitBranchDiff).not.toHaveBeenCalled();
    await act(async () => status.resolve(GITHUB));
    await waitFor(() => expect(prompts).toHaveLength(1));
    // A1
    expect(prompts[0]).toContain("#31");
    expect(prompts[0]).toContain("Parent parser crash");
    expect(prompts[0]).toContain("parent-area");
    expect(prompts[0]).not.toContain("#77");
    expect(prompts[0]).not.toContain("fork-only");
    // B2
    expect(gitBranchDiff).toHaveBeenCalledTimes(1);
    expect(vi.mocked(gitBranchDiff).mock.calls[0][1]).toBe(PARENT_BASE);
    // B3
    expect(prompts[0]).toContain("upstream parser fix");
    expect(prompts[0]).toContain("upstream crash guard");
    expect(prompts[0]).not.toContain("fork only tweak");
    await runSettled();
    // A2
    expect(lensCalls(forgeIssueList as Mock, 3)).not.toContain("origin");
    // A3
    await waitFor(() =>
      expect(targetButton("Parent")).toHaveAttribute("aria-pressed", "true"),
    );
    await waitFor(() => expect(issueChip(31)).not.toBeNull());
  });
});

describe("CreateLocalPrDialog Generate waits for its inputs", () => {
  async function openLocal() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const ui = (open: boolean) => (
      <QueryClientProvider client={client}>
        <CreateLocalPrDialog
          repoPath={REPO}
          open={open}
          onOpenChange={() => undefined}
        />
      </QueryClientProvider>
    );
    const view = render(ui(false));
    await waitFor(() => expect(gitBranches).toHaveBeenCalled());
    await settle();
    view.rerender(ui(true));
    await settle();
  }

  // Control: return a press-time `canLinkIssues` without awaiting forge
  // status; first failure: the candidate assertion.
  it("proposes the issue page once forge status answers (f)", async () => {
    const status = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(status.promise);
    vi.mocked(forgeIssueList).mockResolvedValue([
      issue(12, "Parser crash on save"),
    ]);
    const user = userEvent.setup();
    await openLocal();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await user.click(generateButton());
    await settle();
    await act(async () => status.resolve(GITHUB));
    await waitFor(() => expect(prompts).toHaveLength(1));
    // A candidate line; the prompt's own examples spell `#123`.
    expect(prompts[0]).toMatch(/^- #12 /m);
    expect(prompts[0]).toContain("Parser crash on save");
    await runSettled();
  });
});

describe("Generate delivers only to the pair it ran for", () => {
  // `clearAllMocks` keeps implementations, so the defaults are restored.
  afterEach(() => {
    vi.mocked(gitRemoteDefaultBranch).mockImplementation(async () => "main");
    vi.mocked(getReviewNote).mockImplementation(async () => null);
  });

  /** Holds the run's own settings read, the run's first await. */
  function holdRunSettings() {
    const settings = deferred<typeof DEFAULT_SETTINGS>();
    vi.mocked(loadSettings).mockReturnValueOnce(settings.promise);
    return settings;
  }

  async function pickHead(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("combobox", { name: "Merge" }));
    await user.click(await screen.findByRole("option", { name: /aaa-old/ }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Merge" })).toHaveTextContent(
        "aaa-old",
      ),
    );
  }

  const titleBox = () => screen.getByLabelText("Title");
  const bodyBox = () => screen.getByRole("textbox", { name: "Description" });

  // Control: compare the live pair in `pairMoved` against nothing (always
  // false); first failure A1.
  it("drops a draft once the head moved (Create)", async () => {
    draft = "Parser fix\n\nBody text\n\nLabels: bug";
    const user = userEvent.setup();
    await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    const settings = holdRunSettings();
    await press(user, "button");
    await pickHead(user);
    await act(async () => settings.resolve(DEFAULT_SETTINGS));
    await waitFor(() => expect(prompts).toHaveLength(1));
    await runSettled();
    // A1
    expect(titleBox()).not.toHaveValue("Parser fix");
    expect(bodyBox()).not.toHaveValue("Body text");
    // A2
    expect(screen.queryByText("bug")).toBeNull();
  });

  /** A press on the fork whose gate answers after it, moving the range to the
   *  parent's default `develop`; `release` is another parent branch. */
  async function pressThenOpenGate(user: ReturnType<typeof userEvent.setup>) {
    const status = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(status.promise);
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { name: "develop", remote: "upstream", lastCommitDate: "" },
      { name: "release", remote: "upstream", lastCommitDate: "" },
    ] as RemoteBranch[]);
    vi.mocked(gitRemoteDefaultBranch).mockResolvedValue("develop");
    await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await press(user, "button");
    await settle();
    await act(async () => status.resolve(GITHUB));
  }

  const baseBox = () => screen.getByRole("combobox", { name: "Base" });

  // Control: read the live identity off the rendered form base, without the
  // reconcile; first failure A1.
  it("delivers after the gate moved the base to the parent's", async () => {
    const user = userEvent.setup();
    await pressThenOpenGate(user);
    await waitFor(() => expect(prompts).toHaveLength(1));
    await runSettled();
    await waitFor(() => expect(baseBox()).toHaveTextContent("develop"));
    expect(vi.mocked(gitBranchDiff).mock.calls[0][1]).toBe(
      "refs/remotes/upstream/develop",
    );
    // A1
    expect(titleBox()).toHaveValue("Parser fix");
  });

  // Control: leave the base out of the identity compare; first failure A1.
  it("drops a draft once a third base is picked after the move", async () => {
    const release = deferred<void>();
    const signals: AbortSignal[] = [];
    vi.mocked(createAiClient).mockResolvedValue({
      stream: (req: { abortSignal: AbortSignal }) => {
        signals.push(req.abortSignal);
        prompts.push("");
        return (async function* () {
          await release.promise;
          yield draft;
        })();
      },
      testConnection: async () => ({ ok: true }),
    } as never);
    const user = userEvent.setup();
    await pressThenOpenGate(user);
    await waitFor(() => expect(signals).toHaveLength(1));
    await waitFor(() => expect(baseBox()).toHaveTextContent("develop"));
    await user.click(baseBox());
    await user.click(await screen.findByRole("option", { name: /release/ }));
    await waitFor(() => expect(baseBox()).toHaveTextContent("release"));
    await act(async () => release.resolve());
    await runSettled();
    // A1
    expect(titleBox()).not.toHaveValue("Parser fix");
    expect(bodyBox()).not.toHaveValue("Body text");
    // A2
    expect(signals[0]?.aborted).toBe(true);
  });

  /** Holds every stream until `release`, recording its abort signal. */
  function holdStreams() {
    const release = deferred<void>();
    const signals: AbortSignal[] = [];
    vi.mocked(createAiClient).mockResolvedValue({
      stream: (req: {
        system?: string;
        prompt: string;
        abortSignal: AbortSignal;
      }) => {
        signals.push(req.abortSignal);
        prompts.push(`${req.system ?? ""}\n${req.prompt}`);
        return (async function* () {
          await release.promise;
          yield draft;
        })();
      },
      testConnection: async () => ({ ok: true }),
    } as never);
    return { release, signals };
  }

  // Control: accept the pressed pair again once the range moved; first
  // failure A1.
  it("drops a moved run once Fork is clicked before the first chunk", async () => {
    const { release, signals } = holdStreams();
    const user = userEvent.setup();
    await pressThenOpenGate(user);
    await waitFor(() => expect(signals).toHaveLength(1));
    await waitFor(() => expect(baseBox()).toHaveTextContent("develop"));
    await user.click(targetButton("Fork"));
    await waitFor(() => expect(baseBox()).toHaveTextContent("main"));
    await act(async () => release.resolve());
    await runSettled();
    // A1
    expect(titleBox()).not.toHaveValue("Parser fix");
    expect(bodyBox()).not.toHaveValue("Body text");
    expect(signals[0]?.aborted).toBe(true);
  });

  // Control: compare base names and the head only; first failure A1.
  it("drops later chunks once Fork is clicked over a shared base name", async () => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    const second = deferred<void>();
    const signals: AbortSignal[] = [];
    vi.mocked(createAiClient).mockResolvedValue({
      stream: (req: { abortSignal: AbortSignal }) => {
        signals.push(req.abortSignal);
        prompts.push("");
        return (async function* () {
          yield "Parser fix\n\nBody text";
          await second.promise;
          yield " and more";
        })();
      },
      testConnection: async () => ({ ok: true }),
    } as never);
    const user = userEvent.setup();
    await openCreate();
    await waitFor(() =>
      expect(targetButton("Parent")).toHaveAttribute("aria-pressed", "true"),
    );
    expect(await screen.findByText("2 commits to merge.")).toBeInTheDocument();
    await press(user, "button");
    await waitFor(() => expect(bodyBox()).toHaveValue("Body text"));
    await user.click(targetButton("Fork"));
    await waitFor(() =>
      expect(targetButton("Fork")).toHaveAttribute("aria-pressed", "true"),
    );
    // The fork has its own `main`, so the reconcile keeps the name.
    expect(baseBox()).toHaveTextContent("main");
    await act(async () => second.resolve());
    await runSettled();
    // A1
    expect(bodyBox()).toHaveValue("Body text");
    // A2
    expect(signals[0]?.aborted).toBe(true);
  });

  // Control: keep the pressed range when the run's lens resolves to the fork
  // (the target alone moves); first failure A1.
  it("reads the fork's range and labels together when the gate closes under a parent press", async () => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    const client = await openCreate();
    await waitFor(() =>
      expect(targetButton("Parent")).toHaveAttribute("aria-pressed", "true"),
    );
    expect(await screen.findByText("2 commits to merge.")).toBeInTheDocument();
    vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
    // The cache answers before the dialog renders it, so the press is still
    // the parent's.
    client.setQueryData(remotesOptions(REPO).queryKey, ["origin"]);
    fireEvent.click(generateButton());
    await waitFor(() => expect(prompts).toHaveLength(1));
    await runSettled();
    // A1
    expect(vi.mocked(gitBranchDiff).mock.calls[0][1]).toBe("refs/heads/main");
    expect(prompts[0]).toContain("fork only tweak");
    expect(prompts[0]).not.toContain("upstream parser fix");
    // A2: the labels read the diff's lens.
    expect(prompts[0]).toContain("fork-only");
    expect(prompts[0]).not.toContain("parent-area");
    // A3
    expect(titleBox()).toHaveValue("Parser fix");
  });

  /** The parent's range can't be read, so the run falls back to origin. */
  function failParentRange() {
    vi.mocked(gitBranchAhead).mockImplementation(async (_repo, base) => {
      if (base.startsWith("refs/remotes/upstream/")) throw new Error("no ref");
      return FORK_COMMITS;
    });
  }

  const FELL_BACK =
    "The parent's changes couldn't be read in time. Press Generate again.";

  // Control: land a fell-back run under any identity; first failure A1.
  it("drops a fallback run on the parent and says to press again", async () => {
    failParentRange();
    const toastError = vi.spyOn(toast, "error");
    const { release, signals } = holdStreams();
    const user = userEvent.setup();
    await pressThenOpenGate(user);
    await waitFor(() => expect(signals).toHaveLength(1));
    await waitFor(() => expect(baseBox()).toHaveTextContent("develop"));
    await act(async () => release.resolve());
    await runSettled();
    expect(vi.mocked(gitBranchDiff).mock.calls[0][1]).toBe("main");
    expect(prompts[0]).toContain("fork only tweak");
    // A1
    expect(titleBox()).not.toHaveValue("Parser fix");
    expect(bodyBox()).not.toHaveValue("Body text");
    expect(signals[0]?.aborted).toBe(true);
    // A2
    expect(toastError.mock.calls.filter(([m]) => m === FELL_BACK)).toHaveLength(
      1,
    );
    toastError.mockRestore();
  });

  // Control: drop a fell-back run whatever the dialog shows; first failure A1.
  it("lands a fallback run once the dialog is back on the fork", async () => {
    draft = "Parser fix\n\nBody text\n\nLabels: bug";
    failParentRange();
    const toastError = vi.spyOn(toast, "error");
    const { release, signals } = holdStreams();
    const user = userEvent.setup();
    await pressThenOpenGate(user);
    await waitFor(() => expect(signals).toHaveLength(1));
    await waitFor(() => expect(baseBox()).toHaveTextContent("develop"));
    await user.click(targetButton("Fork"));
    await waitFor(() => expect(baseBox()).toHaveTextContent("main"));
    await act(async () => release.resolve());
    await runSettled();
    // A1
    expect(titleBox()).toHaveValue("Parser fix");
    expect(signals[0]?.aborted).toBe(false);
    expect(toastError).not.toHaveBeenCalledWith(FELL_BACK);
    // A2: the proposal is stamped origin, which the dialog shows.
    expect(await screen.findByText("bug")).toBeInTheDocument();
    toastError.mockRestore();
  });

  // Controls: leave the field unowned on Clear, first failure A1; let a
  // deposit seed an owned empty field, first failure A1.
  it("keeps a cleared note out when a later read still answers it", async () => {
    vi.mocked(getReviewNote).mockResolvedValue({
      body: "Old reviewer note",
      savedAt: "2026-01-01T00:00:00Z",
    });
    const user = userEvent.setup();
    const client = await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Clear" }));
    // The store's delete failed silently, so the re-read answers the note.
    await act(() =>
      client.refetchQueries({
        queryKey: reviewNoteOptions(REPO, "feat").queryKey,
      }),
    );
    await settle();
    await press(user, "button");
    await waitFor(() => expect(prompts).toHaveLength(1));
    // A1
    expect(prompts[0]).not.toContain("Old reviewer note");
    expect(screen.queryByDisplayValue("Old reviewer note")).toBeNull();
    await runSettled();
  });

  // Control: pin the field's value at the press; first failure A1.
  it("takes the pressed head's deposit over another head's seed still shown", async () => {
    const other = deferred<{ body: string; savedAt: string } | null>();
    vi.mocked(getReviewNote).mockImplementation(async (_repo, branch) =>
      branch === "feat"
        ? { body: "Note for feat", savedAt: "2026-01-01T00:00:00Z" }
        : other.promise,
    );
    const user = userEvent.setup();
    await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    expect(
      await screen.findByDisplayValue("Note for feat"),
    ).toBeInTheDocument();
    await pickHead(user);
    await settle();
    await press(user, "button");
    await act(async () =>
      other.resolve({ body: "Note for aaa-old", savedAt: "" }),
    );
    await waitFor(() => expect(prompts).toHaveLength(1));
    // A1
    expect(prompts[0]).not.toContain("Note for feat");
    expect(prompts[0]).toContain("Note for aaa-old");
    await runSettled();
  });

  // Control: pass the pressed field's value alone; first failure A1.
  it("reflects a reviewer-note deposit that answers after the press", async () => {
    const note = deferred<{ body: string; savedAt: string } | null>();
    vi.mocked(getReviewNote).mockReturnValue(note.promise);
    const user = userEvent.setup();
    await openCreate();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await press(user, "button");
    await act(async () =>
      note.resolve({ body: "Deposited reviewer context", savedAt: "" }),
    );
    await waitFor(() => expect(prompts).toHaveLength(1));
    // A1
    expect(prompts[0]).toContain("Deposited reviewer context");
    await runSettled();
  });

  // Control: as the first case, in the local dialog; first failure A1.
  it("drops a draft once the head moved (local)", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const ui = (open: boolean) => (
      <QueryClientProvider client={client}>
        <CreateLocalPrDialog
          repoPath={REPO}
          open={open}
          onOpenChange={() => undefined}
        />
      </QueryClientProvider>
    );
    const view = render(ui(false));
    await waitFor(() => expect(gitBranches).toHaveBeenCalled());
    await settle();
    view.rerender(ui(true));
    await settle();
    const user = userEvent.setup();
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    const settings = holdRunSettings();
    await user.click(generateButton());
    await pickHead(user);
    await act(async () => settings.resolve(DEFAULT_SETTINGS));
    await waitFor(() => expect(prompts).toHaveLength(1));
    await runSettled();
    // A1
    expect(titleBox()).not.toHaveValue("Parser fix");
    expect(bodyBox()).not.toHaveValue("Body text");
  });
});
