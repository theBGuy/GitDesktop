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
import { LocalPrView } from "@/features/pulls/LocalPrView";
import { sharedBranchRulesOptions } from "@/lib/branch-rules/queries";
import {
  loadBranchRules,
  loadSharedBranchRules,
} from "@/lib/branch-rules/store";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import { presentError } from "@/lib/error-summary";
import {
  gitAbortLocalPrMerge,
  gitBranchAheadCount,
  gitCompareBranches,
  gitConflictPreview,
  gitDefaultBranch,
  gitDiscardLocalPrUpdate,
  gitFinishLocalPrMerge,
  gitFinishLocalPrUpdate,
  gitLocalPrHeadTip,
  gitMergeAutostash,
  gitMergeLocalPr,
  gitStatus,
  gitUpdateBranchFrom,
  gitUpdateLocalPrHead,
  type LocalPrMergeAbortOutcome,
  type LocalPrMergeOutcome,
  type LocalPrUpdateOutcome,
} from "@/lib/git/api";
import {
  alreadyMergedUnrecordedNote,
  BRANCH_PUSH_ACTIVE_MESSAGE,
  BRANCH_PUSH_ELSEWHERE_MESSAGE,
  conflictPreviewKey,
  MERGE_LANDED_UNRECORDED_NOTE,
  MERGE_UPDATE_ABORT_FAILED_NOTE,
  MERGE_UPDATE_UNFINISHED_MESSAGE,
  repoKeys,
  useMergeLocalPr,
  usePush,
} from "@/lib/git/queries";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import type {
  BranchComparison,
  CommitSummary,
  MergePreview,
  RepoStatus,
} from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import {
  LOCAL_PR_MERGED_REFUSAL,
  type LocalPr,
  listLocalPrs,
  type PendingUpdate,
  readLocalPrFromDisk,
  updateLocalPr,
} from "@/lib/pulls/local";
import { localPrKey } from "@/lib/pulls/queries";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { usePrCreateStore } from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import { HEAD_TIP, named } from "./fixtures/local-pr-approval";
import { unmockedCommands } from "./setup";

// The create's push api is spied, never imported: only useCreatePr may name it
// (scripts/publish-hold-routes.test.mjs).
const forgePrCreate = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
  },
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
  toastErrorWithNote: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// The cleanup of missing worktrees ahead of a write that needs a branch free.
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitConflictPreview: vi.fn(),
  gitCompareBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitStatus: vi.fn(),
  gitUpdateLocalPrHead: vi.fn(),
  gitDiscardLocalPrUpdate: vi.fn(),
  gitLocalPrHeadTip: vi.fn(),
  gitBranchAheadCount: vi.fn(),
  gitFinishLocalPrUpdate: vi.fn(),
  gitMergeLocalPr: vi.fn(),
  gitAbortLocalPrMerge: vi.fn(),
  gitFinishLocalPrMerge: vi.fn(),
  gitUpdateBranchFrom: vi.fn(),
  gitMergeAutostash: vi.fn(),
  gitBranchDiffFiles: vi.fn(async () => []),
  // The Files tab's fork-point read and the Review tab's key read.
  gitMergeBase: vi.fn(() => new Promise(() => undefined)),
  getSecret: vi.fn(async () => null),
  // The closed Promote dialog's Keep local read; never answered.
  gitBranches: vi.fn(() => new Promise(() => undefined)),
  // The forge probe never answers: a local PR needs none of it.
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  forgePrCreate,
  // A push started by PushHarness stays pending for the whole test.
  gitPush: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/notifications/pr-create-failed", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/notifications/pr-create-failed")
  >()),
  notifyPrCreateFailed: vi.fn(),
}));
// usePush keys on the repository identity; it answers without a backend.
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  // C:/repo-wt is another worktree of the same repository.
  peekRepoIdentity: (path: string) =>
    path === "C:/repo" || path === "C:/repo-wt" ? "C:/repo/.git" : undefined,
  repoIdentityStrict: (path: string) =>
    path === "C:/repo" || path === "C:/repo-wt"
      ? Promise.resolve("C:/repo/.git")
      : new Promise<string>(() => undefined),
}));
// Publish renders only for a forge that can open pull requests; the probe above
// never answers, so this one capability is answered here.
vi.mock("@/lib/git/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git/queries")>();
  return {
    ...actual,
    forgeFeatureReady: (...args: Parameters<typeof actual.forgeFeatureReady>) =>
      args[1] === "mrCreate" || actual.forgeFeatureReady(...args),
  };
});
// Plugin-store reads bypass the rejecting transport, so each is mocked here.
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
  readLocalPrFromDisk: vi.fn(),
  updateLocalPr: vi.fn(),
}));
vi.mock("@/lib/branch-rules/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/branch-rules/store")>()),
  loadBranchRules: vi.fn(),
  loadSharedBranchRules: vi.fn(),
}));
// The real ResolveConflictsView renders; only its per-file editors are stubbed.
vi.mock("@/features/repository/ConflictFileView", () => ({
  ConflictFileView: () => <p>file editor</p>,
}));
vi.mock("@/features/repository/ConflictResolveView", () => ({
  ConflictResolveView: () => <p>ai editor</p>,
}));

const REPO = "C:/repo";
/** Another checkout of the repository, where a paused merge's journal entry is filed. */
const JOURNAL_REPO = "C:/repo-main";
const DISCARDED: LocalPrMergeAbortOutcome = { removed: true, closed: true };
const OTHER_REPO = "C:/other";
const WT = "C:/data/gd-resolve-0123456789ab";
const HEADER = "Merging main into feat. Finishing updates feat.";
const PREPARING = "Preparing to resolve conflicts…";
const UNFINISHED = "Finish or discard the unfinished conflict resolution first";
const RESUME = "An unfinished conflict resolution exists for this PR.";
const DIRTY = "Commit or stash your changes to update the current branch";
const CONFLICTS_TOAST =
  "Updating feat from main has conflicts — resolve them to finish";

const commit = (i: number) =>
  ({
    hash: String(i).padStart(40, "0"),
    subject: `commit ${i}`,
    author: "me",
    date: "2026-01-01T00:00:00Z",
  }) as unknown as CommitSummary;

const behindBy = (n: number): BranchComparison => ({
  ahead: [],
  behind: Array.from({ length: n }, (_, i) => commit(i)),
});

const preview = (
  status: MergePreview["status"],
  conflicts: string[] = [],
): MergePreview => ({ status, conflicts });

const UPDATE: PendingUpdate = {
  base: "main",
  head: "feat",
  worktreePath: WT,
  worktreeId: "0123456789ab",
  opId: "op-1",
  journalRepo: REPO,
  startedAt: "2026-01-01T00:00:00Z",
};

const conflictsOutcome: LocalPrUpdateOutcome = {
  status: "conflicts",
  conflicts: ["src/a.ts"],
  headTip: "abc1234",
  worktreePath: WT,
  worktreeId: "0123456789ab",
  opId: "op-1",
  journalRepo: REPO,
};
const updatedOutcome: LocalPrUpdateOutcome = {
  status: "updated",
  conflicts: [],
  headTip: "def5678",
  worktreePath: null,
  worktreeId: null,
  opId: "op-1",
  journalRepo: REPO,
};

function makePr(over: Partial<LocalPr> = {}): LocalPr {
  return named({
    id: "a",
    title: "PR A",
    body: "",
    base: "main",
    head: "feat",
    status: "open",
    approved: false,
    labels: [],
    comments: [],
    createdAt: "2026-01-01T00:00:00Z",
    ...over,
  });
}

function statusOn(branch: string, dirty: boolean): RepoStatus {
  return {
    branch: { name: branch },
    entries: dirty
      ? [{ path: "a.txt", staged: null, unstaged: "modified" }]
      : [],
  } as unknown as RepoStatus;
}
const worktreeStatus = {
  branch: null,
  entries: [{ path: "src/a.ts", staged: null, unstaged: "conflicted" }],
} as unknown as RepoStatus;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}

let records: LocalPr[] = [];
let repoStatus: RepoStatus = statusOn("main", false);

function select(id: string) {
  act(() => useUiStore.setState({ selectedPr: { kind: "local", id } }));
}

function renderView(id = "a") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (pid: string, repo: string) => (
    <QueryClientProvider client={client}>
      <LocalPrView repoPath={repo} id={pid} />
    </QueryClientProvider>
  );
  select(id);
  const result = render(ui(id, REPO));
  return {
    ...result,
    client,
    showPr: (pid: string) => {
      select(pid);
      result.rerender(ui(pid, REPO));
    },
    showRepo: (repo: string, pid = id) => result.rerender(ui(pid, repo)),
    /** Unmounts the view and mounts it again over the same cache, as a local ->
     *  remote -> local hop does. */
    remount: () => {
      result.rerender(<QueryClientProvider client={client} />);
      result.rerender(ui(id, REPO));
    },
    /** The list re-read a second window or a refocus would bring. */
    arrive: async (next: LocalPr[]) => {
      records = next;
      await act(() => client.invalidateQueries({ queryKey: localPrKey(REPO) }));
    },
  };
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));

function strip(): HTMLElement | null {
  const next = document.querySelector("header")?.nextElementSibling;
  return next instanceof HTMLElement && next.getAttribute("tabindex") === "-1"
    ? next
    : null;
}

async function findStrip(text: string | RegExp) {
  await waitFor(() => {
    const s = strip();
    expect(s).not.toBeNull();
    if (typeof text === "string") expect(s).toHaveTextContent(text);
    else expect(s?.textContent).toMatch(text);
  });
  return strip() as HTMLElement;
}

const stripButton = (name: string | RegExp) =>
  within(strip() as HTMLElement).getByRole("button", { name });

const footerButtons = () => [
  screen.getByRole("button", { name: "Merge" }),
  screen.getByRole("button", { name: "Close" }),
  screen.getByRole("button", { name: /^Publish to/ }),
];

/** The merge dialog's confirm, labelled with the strategy it runs. */
async function mergeConfirm(label = "Create a merge commit") {
  const dialog = await screen.findByRole("dialog");
  return within(dialog).getByRole("button", { name: label });
}

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  vi.clearAllMocks();
  records = [makePr()];
  repoStatus = statusOn("main", false);
  useUiStore.setState({ repoPath: REPO, selectedPr: null });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(listLocalPrs).mockImplementation(async (repo) =>
    repo === REPO ? records : [],
  );
  vi.mocked(updateLocalPr).mockImplementation(async (_repo, id, mutate) => {
    records = records.map((p) => (p.id === id ? mutate(p) : p));
    return records.find((p) => p.id === id) as LocalPr;
  });
  vi.mocked(readLocalPrFromDisk).mockImplementation(async (_repo, id) =>
    records.find((p) => p.id === id),
  );
  vi.mocked(gitLocalPrHeadTip).mockResolvedValue(HEAD_TIP);
  vi.mocked(gitBranchAheadCount).mockResolvedValue(0);
  vi.mocked(loadBranchRules).mockResolvedValue(EMPTY_BRANCH_RULES);
  vi.mocked(loadSharedBranchRules).mockResolvedValue(EMPTY_BRANCH_RULES);
  vi.mocked(gitConflictPreview).mockResolvedValue(
    preview("conflict", ["src/a.ts"]),
  );
  vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitStatus).mockImplementation(async (path) =>
    path === WT ? worktreeStatus : repoStatus,
  );
  vi.mocked(gitUpdateLocalPrHead).mockReturnValue(new Promise(() => undefined));
  vi.mocked(gitUpdateBranchFrom).mockReturnValue(new Promise(() => undefined));
  vi.mocked(gitMergeAutostash).mockReturnValue(new Promise(() => undefined));
});

afterEach(() => {
  useConfirm.setState({ ask: realAsk });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

/** One usePush binding per file: the usePush scan reads a second `const push`
 *  as a use of the first. */
function PushHarness({
  branch,
  path,
}: {
  branch: "feat" | "other" | "main";
  path: string;
}) {
  const push = usePush(path);
  return (
    <button
      type="button"
      onClick={() => {
        if (branch === "feat")
          void push.mutateAsync({ setUpstream: false, branch: "feat" });
        else if (branch === "main")
          void push.mutateAsync({ setUpstream: false, branch: "main" });
        else void push.mutateAsync({ setUpstream: false, branch: "other" });
      }}
    >
      start {branch} in {path}
    </button>
  );
}

/** Starts a push of `branch` from `path` (the view's checkout by default) in
 *  the view's own cache, left pending. */
async function startPush(
  client: QueryClient,
  branch: "feat" | "other" | "main",
  path = REPO,
) {
  render(
    <QueryClientProvider client={client}>
      <PushHarness branch={branch} path={path} />
    </QueryClientProvider>,
  );
  // The identity must land first: a push filed without it is path-keyed.
  await waitFor(() =>
    expect(
      client.getQueryData(repoIdentityQueryOptions(path).queryKey),
    ).toBeDefined(),
  );
  await userEvent.click(
    screen.getByRole("button", { name: `start ${branch} in ${path}` }),
  );
  await waitFor(() =>
    expect(
      client.getMutationCache().findAll({ status: "pending" }),
    ).toHaveLength(1),
  );
}

describe("LocalPrView: Update branch while a push runs", () => {
  async function offerUpdate(current: string | RepoStatus) {
    repoStatus =
      typeof current === "string" ? statusOn(current, false) : current;
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    const view = renderView();
    await findStrip("This branch is 3 commits behind main.");
    await settle();
    return view;
  }

  it("a push of the head holds the update", async () => {
    const view = await offerUpdate("main");
    await startPush(view.client, "feat");
    await userEvent.click(stripButton("Update branch"));
    expect(toast.info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE);
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
  });

  it("an unrelated push holds an in-place update of the current head", async () => {
    const view = await offerUpdate("feat");
    await startPush(view.client, "other");
    await userEvent.click(stripButton("Update branch"));
    expect(toast.info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE);
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
  });

  it("a push that starts while the record is read holds the update", async () => {
    const view = await offerUpdate("main");
    const read = deferred<LocalPr | undefined>();
    vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
    await userEvent.click(stripButton("Update branch"));
    await startPush(view.client, "feat");
    expect(toast.info).not.toHaveBeenCalled();
    await act(async () => read.resolve(records[0]));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE),
    );
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
  });

  it("a head checked out while the record is read is held by any push", async () => {
    const view = await offerUpdate("main");
    const read = deferred<LocalPr | undefined>();
    vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
    await startPush(view.client, "other");
    await userEvent.click(stripButton("Update branch"));
    await waitFor(() => expect(readLocalPrFromDisk).toHaveBeenCalled());
    act(() => {
      view.client.setQueryData(repoKeys.status(REPO), statusOn("feat", false));
    });
    await act(async () => read.resolve(records[0]));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE),
    );
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
  });

  it("an unrelated push leaves a head that isn't checked out free", async () => {
    const view = await offerUpdate("main");
    await startPush(view.client, "other");
    await userEvent.click(stripButton("Update branch"));
    await waitFor(() =>
      expect(gitUpdateBranchFrom).toHaveBeenCalledWith(REPO, "feat", "main"),
    );
    expect(toast.info).not.toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE);
  });

  it("an unread status holds the update while any push runs", async () => {
    vi.mocked(gitStatus).mockImplementation((path) =>
      path === WT
        ? Promise.resolve(worktreeStatus)
        : new Promise<RepoStatus>(() => undefined),
    );
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    const view = renderView();
    await findStrip("This branch is 3 commits behind main.");
    await settle();
    await startPush(view.client, "other");
    await userEvent.click(stripButton("Update branch"));
    expect(toast.info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE);
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
  });

  it("a detached HEAD leaves the update free while another branch pushes", async () => {
    const view = await offerUpdate({
      branch: { name: null, detached: true },
      entries: [],
    } as unknown as RepoStatus);
    await startPush(view.client, "other");
    await userEvent.click(stripButton("Update branch"));
    await waitFor(() =>
      expect(gitUpdateBranchFrom).toHaveBeenCalledWith(REPO, "feat", "main"),
    );
    expect(toast.info).not.toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE);
  });
});

describe("LocalPrView: the stash prompt after Update branch", () => {
  const PAUSED_MERGE: LocalPr["pendingMerge"] = {
    ...UPDATE,
    strategy: "merge",
    message: "m",
  };
  const promptConfirm = () =>
    screen.getByRole("button", { name: /Stash and reapply$/ });
  const updateButton = () =>
    screen.getByRole("button", { name: "Update branch" });

  beforeEach(() => {
    repoStatus = statusOn("feat", true);
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    vi.mocked(gitUpdateBranchFrom).mockRejectedValue(
      new Error(
        "error: Your local changes to the following files would be overwritten by merge: a.txt",
      ),
    );
    vi.mocked(gitMergeAutostash).mockResolvedValue({
      kind: "reapplied",
    } as Awaited<ReturnType<typeof gitMergeAutostash>>);
  });

  /** Presses Update branch over a dirty tree, which git refuses. */
  async function refusedUpdate() {
    const view = renderView();
    await findStrip("This branch is 3 commits behind main.");
    await settle();
    await userEvent.click(updateButton());
    return view;
  }

  /** The same, up to the open prompt. */
  async function prompted() {
    const view = await refusedUpdate();
    await screen.findByRole("dialog");
    expect(readLocalPrFromDisk).toHaveBeenCalledTimes(1);
    return view;
  }

  /** Every way the record can stop taking the update, and the refusal's words. */
  const changes: [string, LocalPr[], string][] = [
    [
      "was given another base",
      [makePr({ base: "stable" })],
      "This pull request's branches changed meanwhile, so nothing was updated. Check them, then try again.",
    ],
    [
      "was given another head",
      [makePr({ head: "feat-2" })],
      "This pull request's branches changed meanwhile, so nothing was updated. Check them, then try again.",
    ],
    [
      "was closed",
      [makePr({ status: "closed" })],
      "This pull request is no longer open, so nothing was updated.",
    ],
    [
      "was deleted",
      [],
      "This pull request no longer exists, so nothing was updated.",
    ],
    [
      "was given a paused merge",
      [makePr({ pendingMerge: PAUSED_MERGE })],
      "This pull request has a paused merge, so nothing was updated. Finish or abort it first.",
    ],
    [
      "was given an unfinished resolution",
      [makePr({ pendingUpdate: { ...UPDATE } })],
      "This pull request has an unfinished conflict resolution, so nothing was updated. Finish or discard it first.",
    ],
  ];

  it.each(changes)(
    "a record that %s under the open prompt stashes nothing and says why",
    async (_name, now, refusal) => {
      const view = await prompted();
      records = now;
      const reads = vi.mocked(listLocalPrs).mock.calls.length;
      await userEvent.click(promptConfirm());
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message: refusal }),
      );
      expect(vi.mocked(listLocalPrs).mock.calls.length).toBeGreaterThan(reads);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(gitMergeAutostash).not.toHaveBeenCalled();
      expect(gitUpdateBranchFrom).toHaveBeenCalledTimes(1);
      expect(records).toBe(now);
      // The refused run left nothing held behind it.
      await view.arrive([makePr()]);
      await waitFor(() =>
        expect(updateButton()).not.toHaveAttribute("aria-disabled"),
      );
    },
  );

  it("a failed read stashes nothing, shows its own error and frees the button", async () => {
    await prompted();
    const unread = new Error("store unreadable");
    vi.mocked(readLocalPrFromDisk).mockRejectedValue(unread);
    const reads = vi.mocked(listLocalPrs).mock.calls.length;
    await userEvent.click(promptConfirm());
    await waitFor(() =>
      expect(vi.mocked(toastError).mock.calls).toEqual([[unread]]),
    );
    expect(vi.mocked(listLocalPrs).mock.calls.length).toBeGreaterThan(reads);
    expect(gitMergeAutostash).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(updateButton()).not.toHaveAttribute("aria-disabled"),
    );
  });

  it("a repository switch during the read stashes nothing", async () => {
    await prompted();
    const read = deferred<LocalPr | undefined>();
    vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
    await userEvent.click(promptConfirm());
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    expect(toast.info).not.toHaveBeenCalled();
    await act(async () => read.resolve(records[0]));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        "Didn't update — it was for another repository. Switch back to it and try again.",
      ),
    );
    expect(gitMergeAutostash).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a push that starts during the read keeps the prompt up, and the next Confirm runs once it is over", async () => {
    const view = await prompted();
    const read = deferred<LocalPr | undefined>();
    vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
    await userEvent.click(promptConfirm());
    // Held for a moment without a native disable, which drops focus in a browser.
    expect(promptConfirm()).toHaveAttribute("aria-disabled", "true");
    expect(promptConfirm()).toBeEnabled();
    render(
      <QueryClientProvider client={view.client}>
        <PushHarness branch="other" path={REPO} />
      </QueryClientProvider>,
    );
    await settle();
    await act(async () =>
      screen
        .getByRole("button", { name: `start other in ${REPO}`, hidden: true })
        .click(),
    );
    await settle();
    expect(toast.info).not.toHaveBeenCalled();
    await act(async () => read.resolve(records[0]));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE),
    );
    expect(gitMergeAutostash).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveAttribute("data-open");
    expect(promptConfirm()).not.toHaveAttribute("aria-disabled", "true");
    expect(promptConfirm()).toHaveFocus();

    // The held Confirm ran nothing, so this run still holds the strip until its reads
    // answer.
    await act(async () => view.client.getMutationCache().clear());
    await settle();
    const never = new Promise<never>(() => undefined);
    const compound = deferred<{ kind: "reapplied" }>();
    vi.mocked(gitMergeAutostash).mockReturnValue(compound.promise);
    await act(async () => promptConfirm().click());
    await settle();
    expect(gitMergeAutostash).toHaveBeenCalledTimes(1);
    vi.mocked(gitConflictPreview).mockReturnValue(never);
    vi.mocked(gitCompareBranches).mockReturnValue(never);
    await act(async () => compound.resolve({ kind: "reapplied" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(updateButton()).toHaveAttribute("aria-disabled", "true");
    expect(updateButton()).toHaveAccessibleDescription("Updating this branch…");
  });

  it("an unchanged record stashes and merges once, held from the read to the strip's answer", async () => {
    await prompted();
    const read = deferred<LocalPr | undefined>();
    vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
    const held = () => {
      const button = screen.getByRole("button", {
        name: "Update branch",
        hidden: true,
      });
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toHaveAccessibleDescription("Updating this branch…");
    };
    const confirm = promptConfirm();
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    expect(promptConfirm()).toHaveAttribute("aria-disabled", "true");
    held();
    expect(readLocalPrFromDisk).toHaveBeenCalledTimes(2);
    const previewRead = deferred<MergePreview>();
    const compareRead = deferred<BranchComparison>();
    vi.mocked(gitConflictPreview).mockReturnValue(previewRead.promise);
    vi.mocked(gitCompareBranches).mockReturnValue(compareRead.promise);
    const compound = deferred<{ kind: "reapplied" }>();
    vi.mocked(gitMergeAutostash).mockReturnValue(compound.promise);
    await act(async () => read.resolve(records[0]));
    await settle();
    expect(vi.mocked(gitMergeAutostash).mock.calls).toEqual([
      [REPO, "main", "feat"],
    ]);
    held();
    await act(async () => compound.resolve({ kind: "reapplied" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await settle();
    held();
    await act(async () => {
      previewRead.resolve(preview("clean"));
      compareRead.resolve(behindBy(0));
    });
    await findStrip("No conflicts with main.");
  });

  /** Leaves for the other repository and comes back, the view gone by then: its hooks
   *  rendered the other one last. */
  function awayAndBack(view: ReturnType<typeof renderView>) {
    const { repoVisit } = useUiStore.getState();
    act(() =>
      useUiStore.setState({ repoPath: OTHER_REPO, repoVisit: repoVisit + 1 }),
    );
    view.showRepo(OTHER_REPO);
    view.unmount();
    act(() =>
      useUiStore.setState({ repoPath: REPO, repoVisit: repoVisit + 2 }),
    );
  }

  it("away and back during the check stashes nothing", async () => {
    const view = await prompted();
    const read = deferred<LocalPr | undefined>();
    vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
    await userEvent.click(promptConfirm());
    awayAndBack(view);
    await act(async () => read.resolve(records[0]));
    await settle();
    expect(gitMergeAutostash).not.toHaveBeenCalled();
    expect(vi.mocked(toast.info).mock.calls).toEqual([
      [
        "You switched repositories before the update started — nothing was changed.",
      ],
    ]);
  });

  it("away and back while Update branch reads the record updates nothing", async () => {
    const view = renderView();
    await findStrip("This branch is 3 commits behind main.");
    await settle();
    const read = deferred<LocalPr | undefined>();
    vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
    await userEvent.click(updateButton());
    awayAndBack(view);
    await act(async () => read.resolve(records[0]));
    await settle();
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
    expect(vi.mocked(toast.info).mock.calls).toEqual([
      [
        "You switched repositories before the update started — feat wasn't updated.",
      ],
    ]);
  });

  /** The backend's refusal of a run into a branch that isn't checked out any more. */
  const NOT_CHECKED_OUT = {
    kind: "command",
    message: "feat is no longer checked out, so nothing was updated.",
  };

  it("another branch checked out under the open prompt is refused by the run, which closes the prompt and frees the button", async () => {
    await prompted();
    const run = deferred<never>();
    vi.mocked(gitMergeAutostash).mockReturnValue(run.promise);
    await userEvent.click(promptConfirm());
    await waitFor(() =>
      expect(vi.mocked(gitMergeAutostash).mock.calls).toEqual([
        [REPO, "main", "feat"],
      ]),
    );
    await settle();
    await act(async () => run.reject(NOT_CHECKED_OUT));
    await waitFor(() =>
      expect(vi.mocked(toastError).mock.calls).toEqual([[NOT_CHECKED_OUT]]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(updateButton()).not.toHaveAttribute("aria-disabled"),
    );
    expect(gitMergeAutostash).toHaveBeenCalledTimes(1);
  });

  it("the same refusal names its repository once the user has left it", async () => {
    await prompted();
    const run = deferred<never>();
    vi.mocked(gitMergeAutostash).mockReturnValue(run.promise);
    await userEvent.click(promptConfirm());
    await waitFor(() => expect(gitMergeAutostash).toHaveBeenCalledTimes(1));
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    await act(async () => run.reject(NOT_CHECKED_OUT));
    await waitFor(() =>
      expect(vi.mocked(toastErrorWithNote).mock.calls).toEqual([
        [NOT_CHECKED_OUT, "In repo"],
      ]),
    );
    expect(toastError).not.toHaveBeenCalled();
  });

  describe("a repository switch while the compound runs", () => {
    type Compound = ReturnType<typeof deferred<{ kind: "reapplied" }>>;
    const compounds: Record<string, Compound> = {};
    const reads = (repo: string) =>
      [gitConflictPreview, gitCompareBranches].map(
        (read) =>
          vi
            .mocked(read as (repo: string) => unknown)
            .mock.calls.filter(([r]) => r === repo).length,
      );
    const heldAsUpdating = () => {
      expect(updateButton()).toHaveAttribute("aria-disabled", "true");
      expect(updateButton()).toHaveAccessibleDescription(
        "Updating this branch…",
      );
    };

    /** Leaves REPO for a pull request of the other repository, with REPO's compound
     *  running and its prompt dismissed. */
    async function leftRunning() {
      for (const repo of [REPO, OTHER_REPO])
        compounds[repo] = deferred<{ kind: "reapplied" }>();
      vi.mocked(gitMergeAutostash).mockImplementation(
        (repo) => compounds[repo].promise,
      );
      vi.mocked(listLocalPrs).mockImplementation(async (repo) =>
        repo === REPO ? records : [makePr({ title: "PR elsewhere" })],
      );
      const view = await prompted();
      await userEvent.click(promptConfirm());
      await waitFor(() => expect(gitMergeAutostash).toHaveBeenCalledTimes(1));
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      const go = async (repo: string, title: RegExp) => {
        act(() => useUiStore.setState({ repoPath: repo }));
        view.showRepo(repo);
        await screen.findByRole("heading", { name: title });
        await findStrip(/main/);
        await settle();
      };
      heldAsUpdating();
      const before = reads(REPO);
      await go(OTHER_REPO, /PR elsewhere/);
      return { before, back: () => go(REPO, /PR A/) };
    }

    it("leaves the other repository's buttons and its own prompt free", async () => {
      const { before } = await leftRunning();
      expect(updateButton()).not.toHaveAttribute("aria-disabled");
      await userEvent.click(updateButton());
      await screen.findByRole("dialog");
      expect(promptConfirm()).not.toHaveAttribute("aria-disabled", "true");
      await userEvent.click(promptConfirm());
      await waitFor(() =>
        expect(vi.mocked(gitMergeAutostash).mock.calls).toEqual([
          [REPO, "main", "feat"],
          [OTHER_REPO, "main", "feat"],
        ]),
      );
      expect(toast.info).not.toHaveBeenCalled();
      // The first one's strip is not read again while its run goes on out of sight.
      expect(reads(REPO)).toEqual(before);
    });

    it.each(["still running", "over by then"])(
      "reads the strip again once back, the run %s",
      async (when) => {
        const { before, back } = await leftRunning();
        // The other repository's own run must not take the first one's hold.
        await userEvent.click(updateButton());
        await screen.findByRole("dialog");
        await userEvent.click(promptConfirm());
        await act(async () =>
          compounds[OTHER_REPO].resolve({ kind: "reapplied" }),
        );
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await settle();
        expect(reads(REPO)).toEqual(before);
        const previewRead = deferred<MergePreview>();
        const compareRead = deferred<BranchComparison>();
        const finish = () =>
          act(async () => compounds[REPO].resolve({ kind: "reapplied" }));
        const answerLater = () => {
          vi.mocked(gitConflictPreview).mockReturnValue(previewRead.promise);
          vi.mocked(gitCompareBranches).mockReturnValue(compareRead.promise);
        };
        if (when === "over by then") {
          await finish();
          await settle();
          answerLater();
          await back();
        } else {
          await back();
          heldAsUpdating();
          answerLater();
          await finish();
        }
        await settle();
        heldAsUpdating();
        await act(async () => {
          previewRead.resolve(preview("clean"));
          compareRead.resolve(behindBy(0));
        });
        await findStrip("No conflicts with main.");
        await settle();
        expect(screen.queryByRole("button", { name: "Update branch" })).toBe(
          null,
        );
      },
    );
  });

  describe("with Always stash saved", () => {
    beforeEach(() => {
      vi.mocked(loadSettings).mockResolvedValue({
        ...DEFAULT_SETTINGS,
        autoStashOnPull: true,
      });
    });

    it("reads the record again before it stashes and merges", async () => {
      await refusedUpdate();
      await waitFor(() =>
        expect(vi.mocked(gitMergeAutostash).mock.calls).toEqual([
          [REPO, "main", "feat"],
        ]),
      );
      expect(readLocalPrFromDisk).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("dialog")).toBeNull();
      await settle();
    });

    it("a refusal that comes after away and back stashes nothing and shows itself", async () => {
      const refusal = deferred<never>();
      vi.mocked(gitUpdateBranchFrom).mockReturnValue(refusal.promise);
      const view = await refusedUpdate();
      await waitFor(() => expect(gitUpdateBranchFrom).toHaveBeenCalledTimes(1));
      awayAndBack(view);
      const dirty = new Error(
        "error: Your local changes to the following files would be overwritten by merge: a.txt",
      );
      await act(async () => refusal.reject(dirty));
      await settle();
      expect(gitMergeAutostash).not.toHaveBeenCalled();
      expect(vi.mocked(toastError).mock.calls).toEqual([[dirty]]);
    });

    it("a record renamed while git refused stashes nothing and says why", async () => {
      vi.mocked(gitUpdateBranchFrom).mockImplementation(async () => {
        records = [makePr({ base: "stable" })];
        throw new Error(
          "error: Your local changes to the following files would be overwritten by merge: a.txt",
        );
      });
      await refusedUpdate();
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message: changes[0][2] }),
      );
      expect(gitMergeAutostash).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(updateButton()).not.toHaveAttribute("aria-disabled"),
      );
    });
  });
});

describe("LocalPrView: Merge while the base pushes", () => {
  for (const [where, path, message] of [
    ["this checkout", REPO, BRANCH_PUSH_ACTIVE_MESSAGE],
    ["another worktree", "C:/repo-wt", BRANCH_PUSH_ELSEWHERE_MESSAGE],
  ] as const)
    it(`a push of the base in ${where} refuses the merge`, async () => {
      const user = userEvent.setup();
      records = [makePr({ approved: true })];
      const view = renderView();
      await findStrip(/will conflict/);
      await startPush(view.client, "main", path);
      await user.click(screen.getByRole("button", { name: "Merge" }));
      await user.click(
        await screen.findByRole("menuitem", { name: "Create a merge commit" }),
      );
      await user.click(await mergeConfirm());
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith(message));
      expect(gitMergeLocalPr).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toHaveAttribute("data-open");
    });

  it("a push of the head leaves the merge free", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockReturnValue(new Promise(() => undefined));
    records = [makePr({ approved: true })];
    const view = renderView();
    await findStrip(/will conflict/);
    await startPush(view.client, "feat");
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Create a merge commit" }),
    );
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
  });
});

describe("LocalPrView: Update branch reports its outcome", () => {
  it.each([
    ["up-to-date", "feat is already up to date with main"],
    ["merge", "Updated feat from main"],
  ] as const)("a %s outcome toasts %j", async (outcome, message) => {
    vi.mocked(gitUpdateBranchFrom).mockResolvedValue({ outcome, holder: null });
    repoStatus = statusOn("feat", false);
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    renderView();
    await findStrip("This branch is 3 commits behind main.");
    await settle();
    await userEvent.click(stripButton("Update branch"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(message));
  });
});

describe("LocalPrView: resolving conflicts before approval", () => {
  it("Resolve conflicts starts once and holds the PR's other actions while preparing", async () => {
    const user = userEvent.setup();
    renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    expect(gitUpdateLocalPrHead).toHaveBeenCalledWith(REPO, "main", "feat");
    await waitFor(() =>
      expect(stripButton("Preparing…")).toHaveAttribute(
        "aria-disabled",
        "true",
      ),
    );
    for (const b of footerButtons()) {
      expect(b).toHaveAttribute("aria-disabled", "true");
      expect(b).toHaveAccessibleDescription(PREPARING);
    }
    await user.click(stripButton("Preparing…"));
    act(() => void dispatchAction("pr-resolve-conflicts"));
    await settle();
    expect(gitUpdateLocalPrHead).toHaveBeenCalledTimes(1);
  });

  it("a start over a record whose base changed says why, and the next one takes the new base", async () => {
    const user = userEvent.setup();
    renderView();
    await findStrip(/will conflict/);
    await settle();
    records = [makePr({ base: "stable" })];
    await user.click(stripButton("Resolve conflicts"));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          "This pull request's branches changed meanwhile, so nothing was updated. Check them, then try again.",
      }),
    );
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(stripButton("Resolve conflicts")).not.toHaveAttribute(
        "aria-disabled",
      ),
    );
    await user.click(stripButton("Resolve conflicts"));
    await waitFor(() =>
      expect(gitUpdateLocalPrHead).toHaveBeenCalledWith(REPO, "stable", "feat"),
    );
  });

  it("a conflicted start opens the editor once the list shows it, focus on the sink", async () => {
    const user = userEvent.setup();
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    renderView();
    await findStrip(/will conflict/);
    await settle();
    const listRead = deferred<LocalPr[]>();
    await user.click(stripButton("Resolve conflicts"));
    vi.mocked(listLocalPrs).mockReturnValueOnce(listRead.promise);
    await act(async () => command.resolve(conflictsOutcome));
    await settle();
    // The record is written, but the list on screen has not re-read it yet, so
    // the start is still pending.
    expect(toast.warning).not.toHaveBeenCalled();
    expect(updateLocalPr).toHaveBeenCalledTimes(1);
    expect(stripButton("Preparing…")).toHaveAttribute("aria-disabled", "true");
    await user.click(stripButton("Preparing…"));
    expect(gitUpdateLocalPrHead).toHaveBeenCalledTimes(1);
    await act(async () => listRead.resolve(records));
    await screen.findByText(/Finishing updates/);
    expect(toast.warning).toHaveBeenCalledWith(CONFLICTS_TOAST);
    expect(screen.getByText(/Finishing updates/)).toHaveTextContent(HEADER);
    expect(strip()).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toHaveAccessibleName("Conflict editor");
  });

  it("a record that lands while the start is pending holds Discard and Continue", async () => {
    const user = userEvent.setup();
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    await view.arrive([makePr({ pendingUpdate: { ...UPDATE } })]);
    await findStrip(RESUME);
    for (const name of ["Discard", "Continue resolving"]) {
      expect(stripButton(name)).toHaveAttribute("aria-disabled", "true");
      expect(stripButton(name)).toHaveAccessibleDescription(PREPARING);
    }
  });

  it("a clean start updates in place and holds the strip until its reads answer", async () => {
    const user = userEvent.setup();
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    records = [makePr({ approved: true })];
    renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    const previewRead = deferred<MergePreview>();
    const compareRead = deferred<BranchComparison>();
    const listRead = deferred<LocalPr[]>();
    vi.mocked(gitConflictPreview).mockReturnValue(previewRead.promise);
    vi.mocked(gitCompareBranches).mockReturnValue(compareRead.promise);
    vi.mocked(listLocalPrs).mockReturnValueOnce(listRead.promise);
    await act(async () => command.resolve(updatedOutcome));
    await settle();
    expect(records[0].approved).toBe(false);
    // The preview and list re-reads are still out: the start has not settled.
    expect(stripButton("Preparing…")).toHaveAttribute("aria-disabled", "true");
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => previewRead.resolve(preview("clean")));
    await settle();
    // The preview answered, but the list on screen has not: the start is still
    // pending, so nothing in the strip is offered yet.
    expect(listLocalPrs).toHaveBeenCalledTimes(2);
    for (const b of within(strip() as HTMLElement).queryAllByRole("button"))
      expect(b).toHaveAttribute("aria-disabled", "true");
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => listRead.resolve(records));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Updated feat from main. Approval cleared because the branch changed.",
      ),
    );
    // The comparison still holds the old head's answer: no stale "behind" offer.
    const s = await findStrip("Updating feat from main…");
    for (const b of within(s).queryAllByRole("button"))
      expect(b).toHaveAttribute("aria-disabled", "true");
    await act(async () => compareRead.resolve(behindBy(0)));
    await findStrip("No conflicts with main.");
    expect(screen.queryByText(/Finishing updates/)).toBeNull();
  });

  it("an unapproved clean start says nothing of approval", async () => {
    const user = userEvent.setup();
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updatedOutcome);
    renderView();
    await findStrip(/will conflict/);
    await settle();
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(0));
    await user.click(stripButton("Resolve conflicts"));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Updated feat from main"),
    );
    await findStrip("No conflicts with main.");
  });

  describe("a landed update names the cleared approval only if the page still counted it", () => {
    type User = ReturnType<typeof userEvent.setup>;
    const CLEARED =
      "Updated feat from main. Approval cleared because the branch changed.";
    const routes: Record<
      string,
      (user: User, approval: Partial<LocalPr>) => Promise<void>
    > = {
      "a clean start": async (user, approval) => {
        vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(updatedOutcome);
        records = [makePr(approval)];
        renderView();
        await findStrip(/will conflict/);
        await settle();
        await user.click(stripButton("Resolve conflicts"));
      },
      "Finish update": async (user, approval) => {
        vi.mocked(gitStatus).mockResolvedValue(repoStatus);
        vi.mocked(gitFinishLocalPrUpdate).mockResolvedValue(updatedOutcome);
        records = [makePr({ ...approval, pendingUpdate: { ...UPDATE } })];
        renderView();
        await screen.findAllByText(/^All conflicts resolved/);
        await settle();
        await user.click(screen.getByRole("button", { name: "Finish update" }));
      },
      "the strip's discard of a landed update": async (user, approval) => {
        useConfirm.setState({ ask: async () => true });
        vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({
          status: "updated",
        });
        records = [makePr(approval)];
        const view = renderView();
        await findStrip(/will conflict/);
        await view.arrive([
          makePr({ ...approval, pendingUpdate: { ...UPDATE } }),
        ]);
        await findStrip(RESUME);
        await settle();
        await user.click(stripButton("Discard"));
      },
      "the editor's discard of a landed update": async (user, approval) => {
        useConfirm.setState({ ask: async () => true });
        vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({
          status: "updated",
        });
        records = [makePr({ ...approval, pendingUpdate: { ...UPDATE } })];
        renderView();
        await screen.findByRole("button", { name: "Finish update" });
        await settle();
        await user.click(screen.getByRole("button", { name: "Discard" }));
      },
    };
    const approvals: [string, Partial<LocalPr>, string][] = [
      ["a current", { approved: true }, CLEARED],
      [
        "a changed",
        { approved: true, approvedCommit: "f".repeat(40) },
        "Updated feat from main",
      ],
      [
        "an unnamed",
        { approved: true, approvedCommit: undefined },
        "Updated feat from main",
      ],
    ];
    it.each(
      Object.entries(routes).flatMap(([route, run]) =>
        approvals.map(([approval, stored, said]) => ({
          route,
          run,
          approval,
          stored,
          said,
        })),
      ),
    )("$route over $approval approval", async ({ run, stored, said }) => {
      await run(userEvent.setup(), stored);
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
      expect(toast.success).toHaveBeenCalledWith(said);
      // The record loses its approval whatever the page said.
      expect(JSON.parse(JSON.stringify(records[0]))).not.toHaveProperty(
        "approvedCommit",
      );
      expect(records[0].approved).toBe(false);
      await settle();
    });
  });

  it("a failed start toasts and leaves the strip offering Resolve again", async () => {
    const user = userEvent.setup();
    const err = new Error("Updating feat from main failed; feat is unchanged.");
    vi.mocked(gitUpdateLocalPrHead).mockRejectedValue(err);
    renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(err));
    await settle();
    expect(stripButton("Resolve conflicts")).not.toHaveAttribute(
      "aria-disabled",
    );
    expect(strip()).toHaveTextContent(/will conflict/);
    expect(updateLocalPr).not.toHaveBeenCalled();
  });

  it("a dirty checked-out head holds the start, but not Discard or Continue", async () => {
    repoStatus = statusOn("feat", true);
    const view = renderView();
    await findStrip(/will conflict/);
    await waitFor(() =>
      expect(stripButton("Resolve conflicts")).toHaveAccessibleDescription(
        "Commit or stash your changes to update the current branch",
      ),
    );
    expect(stripButton("Resolve conflicts")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await view.arrive([makePr({ pendingUpdate: { ...UPDATE } })]);
    await findStrip(RESUME);
    for (const name of ["Discard", "Continue resolving"])
      expect(stripButton(name)).not.toHaveAttribute("aria-disabled");
  });

  it("a promotion PR offers no start, yet an existing update stays dismissable", async () => {
    records = [makePr({ base: "release", head: "main" })];
    const view = renderView();
    await findStrip(/Approve, then Merge to resolve the conflicts/);
    await settle();
    expect(
      within(strip() as HTMLElement).queryByRole("button", {
        name: "Resolve conflicts",
      }),
    ).toBeNull();
    act(() => void dispatchAction("pr-resolve-conflicts"));
    await settle();
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
    await view.arrive([
      makePr({
        base: "release",
        head: "main",
        pendingUpdate: { ...UPDATE, base: "release", head: "main" },
      }),
    ]);
    await findStrip(RESUME);
    expect(stripButton("Discard")).toBeInTheDocument();
    expect(stripButton("Continue resolving")).toBeInTheDocument();
  });

  it("entering a PR with an unfinished update opens the editor", async () => {
    records = [makePr({ pendingUpdate: { ...UPDATE } })];
    renderView();
    const sentence = await screen.findByText(/Finishing updates/);
    expect(sentence).toHaveTextContent(HEADER);
    expect(
      screen.getByRole("button", { name: "Back to PR" }),
    ).toBeInTheDocument();
    expect(strip()).toBeNull();
  });

  it("a record that arrives on screen shows the resume arm; Continue opens the editor", async () => {
    const user = userEvent.setup();
    const view = renderView();
    await findStrip(/will conflict/);
    await view.arrive([makePr({ pendingUpdate: { ...UPDATE } })]);
    await findStrip(RESUME);
    for (const b of footerButtons()) {
      expect(b).toHaveAttribute("aria-disabled", "true");
      expect(b).toHaveAccessibleDescription(UNFINISHED);
    }
    await user.click(stripButton("Continue resolving"));
    expect((await screen.findByText(/Finishing updates/)).textContent).toBe(
      HEADER,
    );
  });

  it("a start that settles after a PR switch writes its own PR and opens nothing", async () => {
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    records = [makePr(), makePr({ id: "b", title: "PR B", head: "other" })];
    const user = userEvent.setup();
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    view.showPr("b");
    await screen.findByRole("heading", { name: /PR B/ });
    await act(async () => command.resolve(conflictsOutcome));
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(CONFLICTS_TOAST),
    );
    expect(vi.mocked(updateLocalPr).mock.calls[0].slice(0, 2)).toEqual([
      REPO,
      "a",
    ]);
    await settle();
    expect(records[0].pendingUpdate?.worktreeId).toBe("0123456789ab");
    expect(screen.queryByText(/Finishing updates/)).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    view.showPr("a");
    expect((await screen.findByText(/Finishing updates/)).textContent).toBe(
      HEADER,
    );
  });

  it("a start that fails after a repository switch names that repository", async () => {
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    await userEvent.click(stripButton("Resolve conflicts"));
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    view.showRepo(OTHER_REPO);
    const refused = new Error("refused");
    await act(async () => command.reject(refused));
    await waitFor(() =>
      expect(toastErrorWithNote).toHaveBeenCalledWith(refused, "In repo"),
    );
    expect(toastError).not.toHaveBeenCalled();
  });

  it("a start that settles after a repository switch names that repository", async () => {
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    const user = userEvent.setup();
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    view.showRepo(OTHER_REPO);
    await act(async () => command.resolve(conflictsOutcome));
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        "Updating feat from main in repo has conflicts — resolve them to finish",
      ),
    );
    expect(vi.mocked(updateLocalPr).mock.calls[0].slice(0, 2)).toEqual([
      REPO,
      "a",
    ]);
    expect(screen.queryByText(/Finishing updates/)).toBeNull();
  });

  it("a paused merge and an update exclude each other", async () => {
    records = [
      makePr({
        approved: true,
        pendingMerge: {
          base: "main",
          head: "feat",
          strategy: "merge",
          message: "m",
          worktreePath: WT,
          worktreeId: "0123456789ab",
          opId: "op-m",
          startedAt: "2026-01-01T00:00:00Z",
        },
      }),
    ];
    const merge = renderView();
    await screen.findByText(/^Resolving conflicts/);
    act(() => void dispatchAction("pr-resolve-conflicts"));
    await settle();
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
    merge.unmount();

    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    const view = renderView();
    await findStrip(/will conflict/);
    await view.arrive([
      makePr({ approved: true, pendingUpdate: { ...UPDATE } }),
    ]);
    await findStrip(RESUME);
    const button = screen.getByRole("button", { name: "Merge" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(UNFINISHED);
    await user.click(button);
    await settle();
    expect(
      screen.queryByRole("menuitem", { name: "Create a merge commit" }),
    ).toBeNull();
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
  });

  it("a merge that pauses after an update was recorded discards its own worktree", async () => {
    const user = userEvent.setup();
    const mergeWt = "C:/data/gd-resolve-fedcba987654";
    const paused: LocalPrMergeOutcome = {
      status: "conflicts",
      conflicts: ["src/a.ts"],
      baseTip: "abc1234",
      worktreePath: mergeWt,
      worktreeId: "fedcba987654",
      opId: "op-m",
      journalRepo: JOURNAL_REPO,
    };
    const run = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    vi.mocked(gitAbortLocalPrMerge).mockResolvedValue(DISCARDED);
    records = [makePr({ approved: true })];
    renderView();
    await findStrip(/will conflict/);
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Create a merge commit" }),
    );
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    // Another window records an update while the merge command runs.
    records = [makePr({ approved: true, pendingUpdate: { ...UPDATE } })];
    const recorded = records[0];
    await act(async () => run.resolve(paused));
    // Either ending toasts once: the refusal, or the paused merge's warning.
    await waitFor(() =>
      expect(
        vi.mocked(toastError).mock.calls.length +
          vi.mocked(toast.warning).mock.calls.length,
      ).toBe(1),
    );
    expect(records[0]).toEqual(recorded);
    expect(gitAbortLocalPrMerge).toHaveBeenCalledTimes(1);
    expect(gitAbortLocalPrMerge).toHaveBeenCalledWith(
      REPO,
      mergeWt,
      "op-m",
      JOURNAL_REPO,
    );
    expect(toastError).toHaveBeenCalledWith(
      expect.objectContaining({ message: MERGE_UPDATE_UNFINISHED_MESSAGE }),
    );
    expect(toastErrorWithNote).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("a refused paused merge whose abort fails says it is still there", async () => {
    const user = userEvent.setup();
    const mergeWt = "C:/data/gd-resolve-fedcba987654";
    const paused: LocalPrMergeOutcome = {
      status: "conflicts",
      conflicts: ["src/a.ts"],
      baseTip: "abc1234",
      worktreePath: mergeWt,
      worktreeId: "fedcba987654",
      opId: "op-m",
      journalRepo: JOURNAL_REPO,
    };
    const run = deferred<LocalPrMergeOutcome>();
    const abortErr = new Error("abort failed");
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    vi.mocked(gitAbortLocalPrMerge).mockRejectedValue(abortErr);
    records = [makePr({ approved: true })];
    renderView();
    await findStrip(/will conflict/);
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Create a merge commit" }),
    );
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    records = [makePr({ approved: true, pendingUpdate: { ...UPDATE } })];
    const recorded = records[0];
    await act(async () => run.resolve(paused));
    await waitFor(() =>
      expect(toastErrorWithNote).toHaveBeenCalledWith(
        abortErr,
        MERGE_UPDATE_ABORT_FAILED_NOTE,
      ),
    );
    await settle();
    expect(records[0]).toEqual(recorded);
    expect(gitAbortLocalPrMerge).toHaveBeenCalledTimes(1);
    expect(toastError).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("a merge that pauses after another window paused its own merge discards its worktree", async () => {
    await refusedMergeKeepsTheRecord(
      (pr) => ({
        ...pr,
        pendingMerge: {
          base: "main",
          head: "feat",
          strategy: "merge",
          message: "m",
          worktreePath: WT,
          worktreeId: "0123456789ab",
          opId: "op-other",
          startedAt: "2026-01-01T00:00:00Z",
        },
      }),
      "This pull request already has a paused merge, so the new one was discarded.",
    );
  });

  it("a merge that pauses after the PR was closed discards its worktree", async () => {
    await refusedMergeKeepsTheRecord(
      (pr) => ({ ...pr, status: "closed" }),
      "This pull request is no longer open, so the paused merge was discarded.",
    );
  });

  /** A merge that pauses after `change` landed on the record in another window:
   *  the record is kept, only the newcomer's worktree is aborted. */
  async function refusedMergeKeepsTheRecord(
    change: (pr: LocalPr) => LocalPr,
    message: string,
    aborted: LocalPrMergeAbortOutcome = DISCARDED,
  ) {
    const user = userEvent.setup();
    const mergeWt = "C:/data/gd-resolve-fedcba987654";
    const paused: LocalPrMergeOutcome = {
      status: "conflicts",
      conflicts: ["src/a.ts"],
      baseTip: "abc1234",
      worktreePath: mergeWt,
      worktreeId: "fedcba987654",
      opId: "op-m",
      journalRepo: JOURNAL_REPO,
    };
    const run = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    vi.mocked(gitAbortLocalPrMerge).mockResolvedValue(aborted);
    records = [makePr({ approved: true })];
    renderView();
    await findStrip(/will conflict/);
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Create a merge commit" }),
    );
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    // The record changes in another window while the merge command runs.
    records = [change(makePr({ approved: true }))];
    const recorded = records[0];
    await act(async () => run.resolve(paused));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message }),
      ),
    );
    await settle();
    expect(records[0]).toEqual(recorded);
    expect(gitAbortLocalPrMerge).toHaveBeenCalledTimes(1);
    expect(gitAbortLocalPrMerge).toHaveBeenCalledWith(
      REPO,
      mergeWt,
      "op-m",
      JOURNAL_REPO,
    );
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
  }

  const CLOSED_DISCARDED =
    "This pull request is no longer open, so the paused merge was discarded.";

  it("a refused merge whose abort left the worktree says it is still there", async () => {
    await refusedMergeKeepsTheRecord(
      (pr) => ({ ...pr, status: "closed" }),
      "This pull request is no longer open, and the paused merge couldn't be discarded, so it is still there.",
      { removed: false, closed: false },
    );
    expect(toastError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: CLOSED_DISCARDED }),
    );
  });

  it("a remount while Update branch's stash-and-reapply runs keeps Update branch held", async () => {
    repoStatus = statusOn("feat", false);
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    vi.mocked(gitUpdateBranchFrom).mockRejectedValue(
      new Error(
        "error: Your local changes to the following files would be overwritten by merge: a.txt",
      ),
    );
    const compound = deferred<{ kind: "reapplied" }>();
    vi.mocked(gitMergeAutostash).mockReturnValue(compound.promise);
    records = [makePr(), makePr({ id: "b", title: "Other", head: "feat-2" })];
    const user = userEvent.setup();
    const view = renderView();
    await findStrip("This branch is 3 commits behind main.");
    await settle();
    await user.click(screen.getByRole("button", { name: "Update branch" }));
    await user.click(
      await screen.findByRole("button", { name: /Stash and reapply/ }),
    );
    await waitFor(() =>
      expect(gitMergeAutostash).toHaveBeenCalledWith(REPO, "main", "feat"),
    );
    // The remounted view's slot and recovery observer start empty. The compound names the
    // branch it merges into, so another one checked out meanwhile frees nothing.
    repoStatus = statusOn("feat-2", false);
    view.client.setQueryData(repoKeys.status(REPO), repoStatus);
    view.remount();
    await findStrip("Updating feat from main…");
    await settle();
    expect(strip()).not.toHaveTextContent("behind");
    const held = screen.getByRole("button", { name: "Update branch" });
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveAccessibleDescription("Updating this branch…");
    // The other pull request's branch is the one checked out, but not the one updated.
    view.showPr("b");
    await findStrip("This branch is 3 commits behind main.");
    await settle();
    expect(
      screen.getByRole("button", { name: "Update branch" }),
    ).not.toHaveAccessibleDescription("Updating this branch…");
    await act(async () => compound.resolve({ kind: "reapplied" }));
  });

  it("the palette and the keyboard start it only for the selected PR", async () => {
    const user = userEvent.setup();
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    select("someone-else");
    await settle();
    act(() => void dispatchAction("pr-resolve-conflicts"));
    await settle();
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
    select("a");
    await settle();
    act(() => void dispatchAction("pr-resolve-conflicts"));
    await settle();
    expect(gitUpdateLocalPrHead).toHaveBeenCalledWith(REPO, "main", "feat");
    view.unmount();

    vi.mocked(gitUpdateLocalPrHead).mockClear();
    renderView();
    await findStrip(/will conflict/);
    await settle();
    stripButton("Resolve conflicts").focus();
    await user.keyboard("{Enter}");
    expect(gitUpdateLocalPrHead).toHaveBeenCalledTimes(1);
  });

  it("a closed PR still carrying an update shows the closed view", async () => {
    records = [makePr({ status: "closed", pendingUpdate: { ...UPDATE } })];
    renderView();
    await screen.findByRole("button", { name: "Reopen" });
    await settle();
    expect(screen.queryByText(/Finishing updates/)).toBeNull();
    expect(strip()).toBeNull();
  });

  it("the strip's Discard confirms, discards, and offers Resolve again", async () => {
    const user = userEvent.setup();
    const ask = vi.fn(async () => true);
    useConfirm.setState({ ask });
    vi.mocked(gitDiscardLocalPrUpdate).mockResolvedValue({
      status: "discarded",
    });
    const view = renderView();
    await findStrip(/will conflict/);
    await view.arrive([makePr({ pendingUpdate: { ...UPDATE } })]);
    await findStrip(RESUME);
    await user.click(stripButton("Discard"));
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Discard this update?" }),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Update discarded"),
    );
    expect(gitDiscardLocalPrUpdate).toHaveBeenCalledWith(
      REPO,
      "feat",
      WT,
      "0123456789ab",
      "op-1",
      REPO,
    );
    await findStrip(/will conflict/);
    expect(stripButton("Resolve conflicts")).toBeInTheDocument();
  });

  it("Back to PR returns to the PR, keeps the update, and re-entry reopens it", async () => {
    const user = userEvent.setup();
    records = [
      makePr({ pendingUpdate: { ...UPDATE } }),
      makePr({ id: "b", title: "PR B", head: "other" }),
    ];
    const view = renderView();
    await screen.findByText(/Finishing updates/);
    await user.click(screen.getByRole("button", { name: "Back to PR" }));
    await findStrip(RESUME);
    expect(stripButton("Discard")).toBeInTheDocument();
    expect(stripButton("Continue resolving")).toBeInTheDocument();
    expect(document.activeElement).toHaveAccessibleName("Pull request");
    expect(gitUpdateLocalPrHead).not.toHaveBeenCalled();
    expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
    view.showPr("b");
    await screen.findByRole("heading", { name: /PR B/ });
    view.showPr("a");
    expect((await screen.findByText(/Finishing updates/)).textContent).toBe(
      HEADER,
    );
  });

  it("a tab pick during the start leaves the editor closed", async () => {
    const user = userEvent.setup();
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    await user.click(screen.getByRole("button", { name: /^Commits/ }));
    await act(async () => command.resolve(conflictsOutcome));
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(CONFLICTS_TOAST),
    );
    await findStrip(RESUME);
    expect(screen.queryByText(/Finishing updates/)).toBeNull();
  });

  it("the composer's draft survives the editor and Back to PR", async () => {
    const user = userEvent.setup();
    vi.mocked(gitUpdateLocalPrHead).mockResolvedValue(conflictsOutcome);
    renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.type(
      screen.getByRole("textbox", { name: "Leave a note" }),
      "draft note",
    );
    await user.click(stripButton("Resolve conflicts"));
    await screen.findByText(/Finishing updates/);
    await user.click(screen.getByRole("button", { name: "Back to PR" }));
    await findStrip(RESUME);
    expect(screen.getByRole("textbox", { name: "Leave a note" })).toHaveValue(
      "draft note",
    );
  });

  it("an approved PR's Resolve carries the approval notice; the resume arm never does", async () => {
    const note = "Merges main into feat. Finishing clears the approval.";
    records = [makePr({ approved: true })];
    const view = renderView();
    await findStrip(/will conflict/);
    await waitFor(() =>
      expect(stripButton("Resolve conflicts")).toHaveAccessibleDescription(
        note,
      ),
    );
    expect(stripButton("Resolve conflicts")).toHaveAttribute("title", note);
    await view.arrive([
      makePr({ approved: true, pendingUpdate: { ...UPDATE } }),
    ]);
    await findStrip(RESUME);
    for (const name of ["Discard", "Continue resolving"]) {
      expect(stripButton(name)).not.toHaveAttribute("title");
      expect(stripButton(name)).not.toHaveAccessibleDescription(note);
    }
    view.unmount();

    records = [makePr()];
    renderView();
    await findStrip(/will conflict/);
    await settle();
    expect(stripButton("Resolve conflicts")).not.toHaveAttribute("title");
    expect(stripButton("Resolve conflicts")).not.toHaveAccessibleDescription(
      note,
    );
  });

  it("an approved PR whose start is held shows its reason, never the notice", async () => {
    records = [makePr({ approved: true })];
    repoStatus = statusOn("feat", true);
    renderView();
    await findStrip(/will conflict/);
    await waitFor(() =>
      expect(stripButton("Resolve conflicts")).toHaveAccessibleDescription(
        DIRTY,
      ),
    );
    expect(stripButton("Resolve conflicts")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(stripButton("Resolve conflicts")).not.toHaveAttribute("title");
  });

  it("two activations before the start's cache notice lands start once", async () => {
    renderView();
    await findStrip(/will conflict/);
    await settle();
    act(() => void dispatchAction("pr-resolve-conflicts"));
    act(() => void dispatchAction("pr-resolve-conflicts"));
    await settle();
    expect(gitUpdateLocalPrHead).toHaveBeenCalledTimes(1);
  });

  it("a head that turns dirty while preparing keeps the start's own reason", async () => {
    const user = userEvent.setup();
    repoStatus = statusOn("feat", false);
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    await waitFor(() =>
      expect(stripButton("Preparing…")).toHaveAttribute(
        "aria-disabled",
        "true",
      ),
    );
    repoStatus = statusOn("feat", true);
    const reads = vi.mocked(gitStatus).mock.calls.length;
    // Not awaited: the forge probe under the same prefix never answers.
    act(() => void view.client.invalidateQueries({ queryKey: ["repo", REPO] }));
    await waitFor(() =>
      expect(vi.mocked(gitStatus).mock.calls.length).toBeGreaterThan(reads),
    );
    await settle();
    expect(stripButton("Preparing…")).toHaveAccessibleDescription("Preparing…");
  });

  it("another PR's start holds this PR's Resolve with its reason", async () => {
    const user = userEvent.setup();
    records = [makePr(), makePr({ id: "b", title: "PR B", head: "other" })];
    const view = renderView("b");
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    view.showPr("a");
    await screen.findByRole("heading", { name: /PR A/ });
    await findStrip(/will conflict/);
    await waitFor(() =>
      expect(stripButton("Resolve conflicts")).toHaveAccessibleDescription(
        "Another conflict resolution is being prepared…",
      ),
    );
    expect(stripButton("Resolve conflicts")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("a discard in flight holds Continue resolving with its reason", async () => {
    const user = userEvent.setup();
    useConfirm.setState({ ask: vi.fn(async () => true) });
    vi.mocked(gitDiscardLocalPrUpdate).mockReturnValue(
      new Promise(() => undefined),
    );
    const view = renderView();
    await findStrip(/will conflict/);
    await view.arrive([makePr({ pendingUpdate: { ...UPDATE } })]);
    await findStrip(RESUME);
    await user.click(stripButton("Discard"));
    await waitFor(() =>
      expect(stripButton("Continue resolving")).toHaveAccessibleDescription(
        "Discarding this update…",
      ),
    );
    expect(stripButton("Continue resolving")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("Update branch, offered over a failed prediction, holds while preparing", async () => {
    const user = userEvent.setup();
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    vi.mocked(gitConflictPreview).mockRejectedValue(new Error("merge-tree"));
    await act(() =>
      view.client.invalidateQueries({ queryKey: conflictPreviewKey(REPO) }),
    );
    await waitFor(() =>
      expect(stripButton(/^Update branch/)).toHaveAccessibleDescription(
        PREPARING,
      ),
    );
    expect(stripButton(/^Update branch/)).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("a start that settles while another PR's editor is open leaves it open", async () => {
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    const otherUpdate: PendingUpdate = {
      ...UPDATE,
      head: "other",
      worktreePath: "C:/data/gd-resolve-fedcba987654",
      worktreeId: "fedcba987654",
    };
    records = [
      makePr(),
      makePr({
        id: "b",
        title: "PR B",
        head: "other",
        pendingUpdate: otherUpdate,
      }),
    ];
    const user = userEvent.setup();
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    view.showPr("b");
    const header = "Merging main into other. Finishing updates other.";
    expect((await screen.findByText(/Finishing updates/)).textContent).toBe(
      header,
    );
    await act(async () => command.resolve(conflictsOutcome));
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(CONFLICTS_TOAST),
    );
    await settle();
    expect(screen.getByText(/Finishing updates/).textContent).toBe(header);
  });

  it("a clean start whose PR was left before its reads answered holds on return", async () => {
    const user = userEvent.setup();
    const command = deferred<LocalPrUpdateOutcome>();
    vi.mocked(gitUpdateLocalPrHead).mockReturnValue(command.promise);
    records = [makePr(), makePr({ id: "b", title: "PR B", head: "other" })];
    const view = renderView();
    await findStrip(/will conflict/);
    await settle();
    await user.click(stripButton("Resolve conflicts"));
    view.showPr("b");
    await screen.findByRole("heading", { name: /PR B/ });
    await findStrip(/will conflict/);
    // A's own reads answer only when the test says; B's answer at once.
    const previewRead = deferred<MergePreview>();
    const compareRead = deferred<BranchComparison>();
    vi.mocked(gitConflictPreview).mockImplementation((_repo, _base, head) =>
      head === "feat"
        ? previewRead.promise
        : Promise.resolve(preview("conflict", ["src/a.ts"])),
    );
    vi.mocked(gitCompareBranches).mockImplementation((_repo, _base, head) =>
      head === "feat" ? compareRead.promise : Promise.resolve(behindBy(2)),
    );
    await act(async () => command.resolve(updatedOutcome));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Updated feat from main"),
    );
    await settle();
    view.showPr("a");
    await screen.findByRole("heading", { name: /PR A/ });
    const s = await findStrip("Updating feat from main…");
    for (const b of within(s).queryAllByRole("button"))
      expect(b).toHaveAttribute("aria-disabled", "true");
    // Control: A's cached prediction is still the pre-update conflict, which
    // without the hold would offer Resolve conflicts enabled.
    expect(
      view.client.getQueryData([...conflictPreviewKey(REPO), "main", "feat"]),
    ).toEqual(preview("conflict", ["src/a.ts"]));
    await act(async () => {
      previewRead.resolve(preview("clean"));
      compareRead.resolve(behindBy(0));
    });
    await findStrip("No conflicts with main.");
  });
});

describe("LocalPrView: the merge dialog", () => {
  const MERGED: LocalPrMergeOutcome = {
    status: "merged",
    conflicts: [],
    baseTip: "abc1234",
    worktreePath: null,
    worktreeId: null,
    opId: "op-m",
    journalRepo: REPO,
  };
  const PAUSED: LocalPrMergeOutcome = {
    status: "conflicts",
    conflicts: ["src/a.ts"],
    baseTip: "abc1234",
    worktreePath: "C:/data/gd-resolve-fedcba987654",
    worktreeId: "fedcba987654",
    opId: "op-m",
    journalRepo: REPO,
  };
  const PENDING_MERGE: LocalPr["pendingMerge"] = {
    base: "main",
    head: "feat",
    strategy: "merge",
    message: "m",
    worktreePath: WT,
    worktreeId: "0123456789ab",
    opId: "op-m",
    startedAt: "2026-01-01T00:00:00Z",
  };
  const ALREADY: LocalPrMergeOutcome = {
    ...MERGED,
    status: "already-merged",
    opId: null,
  };
  const ALREADY_LINE =
    "feat is already part of main, so this merge writes no commit and there is no merge message to edit.";
  const MERGE_DIRTY =
    "Commit or stash your changes before merging into the current branch";

  // A head with a commit of its own: an empty `ahead` means the head is
  // already part of the base, which drops the dialog's editor.
  beforeEach(() => {
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [{ ...commit(9), hash: HEAD_TIP }],
      behind: behindBy(2).behind,
    });
  });

  /** Opens the dialog through the Merge menu's `item`, once the strip has read. */
  async function openDialog(
    user: ReturnType<typeof userEvent.setup>,
    item = "Create a merge commit",
  ) {
    await findStrip(/will conflict/);
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(await screen.findByRole("menuitem", { name: item }));
    return screen.findByRole("dialog");
  }

  /** Opens the dialog for a head its base already holds, which the backend
   *  always previews as clean, once the strip has read that preview. */
  async function openAlreadyMergedDialog(
    user: ReturnType<typeof userEvent.setup>,
    item = "Create a merge commit",
  ) {
    await findStrip("This branch is 2 commits behind main.");
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(await screen.findByRole("menuitem", { name: item }));
    return screen.findByRole("dialog");
  }

  /** Opens the dialog's one editor and replaces its title. */
  async function editTitle(
    user: ReturnType<typeof userEvent.setup>,
    dialog: HTMLElement,
    title: string,
  ) {
    await user.click(
      within(dialog).getByRole("button", { name: "Edit commit message" }),
    );
    const input = within(dialog).getByRole("textbox", { name: "Commit title" });
    await user.clear(input);
    await user.type(input, title);
  }

  /** Another pull request's local merge, started in the view's own cache. */
  function OtherMerge() {
    const otherMerge = useMergeLocalPr(REPO, localPrKey(REPO));
    return (
      <button
        type="button"
        onClick={() =>
          void otherMerge.mutateAsync({
            id: "b",
            base: "main",
            head: "other",
            message: "m",
            strategy: "merge",
            approvedCommit: HEAD_TIP,
            alreadyMergedOnly: false,
          })
        }
      >
        start other merge
      </button>
    );
  }

  it("a menu item opens the dialog, focus inside it, and merges nothing", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    renderView();
    const dialog = await openDialog(user);
    expect(within(dialog).getByText("Merge local pull request?")).toBeVisible();
    // The dialog takes focus a frame after it opens and keeps it once settled.
    await waitFor(() =>
      expect(dialog).toContainElement(document.activeElement as HTMLElement),
    );
    await settle();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
  });

  it("an edited close answered with Discard reopens the same method at rest", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    renderView();
    render(<ConfirmDialogHost />);
    const dialog = await openDialog(user);
    await editTitle(user, dialog, "Edited title");
    await user.keyboard("{Escape}");
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await waitFor(() =>
      expect(prompt).toContainElement(document.activeElement as HTMLElement),
    );
    await user.click(
      within(prompt).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const again = await openDialog(user);
    expect(
      within(again).queryByRole("textbox", { name: "Commit title" }),
    ).toBeNull();
    expect(within(again).getByText("PR A")).toBeVisible();
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
  });

  for (const [body, message] of [
    ["", "PR A"],
    ["Body text  \n", "PR A\n\nBody text  \n"],
  ] as const)
    it(`an untouched confirm sends the message local merges always sent (${JSON.stringify(body)})`, async () => {
      const user = userEvent.setup();
      vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
      records = [makePr({ approved: true, body })];
      renderView();
      await openDialog(user);
      await user.click(await mergeConfirm());
      await waitFor(() =>
        expect(gitMergeLocalPr).toHaveBeenCalledWith(
          REPO,
          "main",
          "feat",
          message,
          "merge",
          HEAD_TIP,
          false,
        ),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

  for (const [item, title, body, message, strategy] of [
    ["Create a merge commit", "  PR A  ", "", "  PR A  ", "merge"],
    [
      "Squash and merge",
      "PR A",
      "Body text  \n",
      "PR A\n\nBody text  \n",
      "squash",
    ],
  ] as const)
    it(`an untouched ${strategy} confirm sends the pull request's own text (${JSON.stringify(title)})`, async () => {
      const user = userEvent.setup();
      vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
      records = [makePr({ approved: true, title, body })];
      renderView();
      await openDialog(user, item);
      await user.click(await mergeConfirm(item));
      await waitFor(() =>
        expect(gitMergeLocalPr).toHaveBeenCalledWith(
          REPO,
          "main",
          "feat",
          message,
          strategy,
          HEAD_TIP,
          false,
        ),
      );
      expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
    });

  it("an edited confirm sends the edited message", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
    records = [makePr({ approved: true, body: "Body text  \n" })];
    renderView();
    const dialog = await openDialog(user);
    await editTitle(user, dialog, "New title");
    await user.click(await mergeConfirm());
    await waitFor(() =>
      expect(gitMergeLocalPr).toHaveBeenCalledWith(
        REPO,
        "main",
        "feat",
        "New title\n\nBody text",
        "merge",
        HEAD_TIP,
        false,
      ),
    );
  });

  it("rebase says there is no message to edit and sends today's message", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
    records = [makePr({ approved: true, body: "Body" })];
    renderView();
    const dialog = await openDialog(user, "Rebase and merge");
    expect(
      within(dialog).getByText(
        "Rebase and merge keeps each commit's own message, so there is no merge message to edit.",
      ),
    ).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: /^Edit/ })).toBeNull();
    await user.click(await mergeConfirm("Rebase and merge"));
    await waitFor(() =>
      expect(gitMergeLocalPr).toHaveBeenCalledWith(
        REPO,
        "main",
        "feat",
        "PR A\n\nBody",
        "rebase",
        HEAD_TIP,
        false,
      ),
    );
  });

  it("approval withdrawn while the dialog is open holds its confirm", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    const view = renderView();
    await openDialog(user);
    await view.arrive([makePr({ approved: false })]);
    const confirm = await mergeConfirm();
    await waitFor(() =>
      expect(confirm).toHaveAccessibleDescription(
        "Approve the PR before merging",
      ),
    );
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).not.toHaveAttribute("disabled");
    await user.click(confirm);
    await settle();
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
  });

  it("a failed merge keeps an edited message open with its failure", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockRejectedValue({
      kind: "git",
      message: "merge failed",
    });
    records = [makePr({ approved: true })];
    renderView();
    const dialog = await openDialog(user);
    await editTitle(user, dialog, "Edited title");
    await user.click(await mergeConfirm());
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("merge failed");
    expect(alert).toHaveTextContent("Your edited message is still here.");
    expect(
      within(dialog).getByRole("textbox", { name: "Commit title" }),
    ).toHaveValue("Edited title");
    expect(dialog).toHaveAttribute("data-open");
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
  });

  it("a failed merge's refusal reads without the error kind's lead", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockRejectedValue({
      kind: "invalidArgument",
      message:
        "invalid argument: The commit title is too long (1,100 characters; the limit is 1,024).",
    });
    records = [makePr({ approved: true })];
    renderView();
    const dialog = await openDialog(user);
    await editTitle(user, dialog, "Edited title");
    await user.click(await mergeConfirm());
    const alert = await within(dialog).findByRole("alert");
    expect(
      within(alert).getByText(
        "The commit title is too long (1,100 characters; the limit is 1,024).",
      ),
    ).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(/invalid argument/i);
  });

  it("a failed merge's line matches its toast's sentence", async () => {
    const user = userEvent.setup();
    const err = { kind: "gh", message: "proxyconnect tcp: connection refused" };
    vi.mocked(gitMergeLocalPr).mockRejectedValue(err);
    records = [makePr({ approved: true })];
    renderView();
    const dialog = await openDialog(user);
    await editTitle(user, dialog, "Edited title");
    await user.click(await mergeConfirm());
    const alert = await within(dialog).findByRole("alert");
    const summary = presentError(err).summary;
    expect(summary).not.toBe(err.message);
    expect(alert.querySelector("p")?.textContent).toBe(summary);
    expect(toastError).toHaveBeenCalledWith(err);
  });

  it("a failed merge with no edit closes the dialog", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockRejectedValue({
      kind: "git",
      message: "merge failed",
    });
    records = [makePr({ approved: true })];
    renderView();
    await openDialog(user);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a merge that pauses on conflicts closes the dialog", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockResolvedValue(PAUSED);
    // The paused merge's record write is not stored, so no takeover closes it.
    vi.mocked(updateLocalPr).mockImplementation(async (_repo, id, mutate) =>
      mutate(records.find((p) => p.id === id) as LocalPr),
    );
    records = [makePr({ approved: true })];
    renderView();
    await openDialog(user);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("switching to another pull request closes the dialog and drops a kept failure", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockRejectedValue({
      kind: "git",
      message: "merge failed",
    });
    records = [
      makePr({ approved: true }),
      makePr({ id: "b", title: "PR B", approved: true }),
    ];
    const view = renderView();
    const dialog = await openDialog(user);
    await editTitle(user, dialog, "Edited title");
    await user.click(await mergeConfirm());
    await within(dialog).findByRole("alert");
    view.showPr("b");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The same strategy on purpose: a failure kept across the switch would
    // reopen here with the first pull request's text.
    const next = await openDialog(user);
    expect(
      within(next).queryByRole("textbox", { name: "Commit title" }),
    ).toBeNull();
    expect(within(next).queryByRole("alert")).toBeNull();
    expect(within(next).getByText("PR B")).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    view.showPr("a");
    const back = await openDialog(user);
    expect(
      within(back).queryByRole("textbox", { name: "Commit title" }),
    ).toBeNull();
    expect(within(back).queryByRole("alert")).toBeNull();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
  });

  it("a merge whose record write fails closes the dialog and toasts", async () => {
    const user = userEvent.setup();
    const writeErr = new Error("store locked");
    vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
    records = [makePr({ approved: true })];
    renderView();
    const dialog = await openDialog(user);
    await editTitle(user, dialog, "Edited title");
    vi.mocked(updateLocalPr).mockRejectedValue(writeErr);
    await user.click(await mergeConfirm());
    // The merge landed: the failure says so, and nothing claims a success.
    await waitFor(() =>
      expect(toastErrorWithNote).toHaveBeenCalledWith(
        writeErr,
        MERGE_LANDED_UNRECORDED_NOTE,
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toastErrorWithNote).not.toHaveBeenCalledWith(
      writeErr,
      alreadyMergedUnrecordedNote("feat", "main"),
    );
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each(["Create a merge commit", "Squash and merge", "Rebase and merge"])(
    "%s: a head already in its base says so, and merging marks it merged",
    async (label) => {
      const user = userEvent.setup();
      vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
      vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
      vi.mocked(gitMergeLocalPr).mockResolvedValue(ALREADY);
      records = [makePr({ approved: true })];
      renderView();
      const dialog = await openAlreadyMergedDialog(user, label);
      expect(await within(dialog).findByText(ALREADY_LINE)).toBeInTheDocument();
      expect(
        within(dialog).queryByRole("button", { name: /^Edit/ }),
      ).toBeNull();
      const confirm = await mergeConfirm(label);
      expect(confirm).toBeEnabled();
      expect(confirm).not.toHaveAttribute("aria-disabled", "true");
      await user.click(confirm);
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "feat is already part of main, so no commit was written. This pull request is marked merged.",
          { description: undefined },
        ),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(records[0].status).toBe("merged");
      expect(records[0].pendingMerge ?? null).toBeNull();
      expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
      // The dialog said that no commit is written, so none may be.
      expect(vi.mocked(gitMergeLocalPr).mock.calls[0].at(-1)).toBe(true);
      expect(toastErrorWithNote).not.toHaveBeenCalled();
      expect(toastError).not.toHaveBeenCalled();
    },
  );

  it("a base moved back under a dialog that writes no commit refuses, shows the ordinary plan, and the next press sends it", async () => {
    const user = userEvent.setup();
    const refusal =
      "main no longer holds feat's commits, so nothing was merged. Check them, then merge.";
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    vi.mocked(gitMergeLocalPr).mockImplementationOnce(async () => {
      vi.mocked(gitCompareBranches).mockResolvedValue({
        ahead: [{ ...commit(9), hash: HEAD_TIP }],
        behind: [],
      });
      vi.mocked(gitBranchAheadCount).mockResolvedValue(1);
      throw { kind: "command", message: refusal };
    });
    records = [makePr({ approved: true, body: "Body" })];
    renderView();
    const dialog = await openAlreadyMergedDialog(user);
    expect(await within(dialog).findByText(ALREADY_LINE)).toBeInTheDocument();
    await user.click(await mergeConfirm());
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe(refusal);
    expect(vi.mocked(toastError).mock.calls).toEqual([
      [{ kind: "command", message: refusal }],
    ]);
    expect(within(dialog).queryByText(ALREADY_LINE)).toBeNull();
    expect(within(dialog).getByText("PR A")).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Edit commit message" }),
    ).toBeInTheDocument();
    await settle();
    expect(dialog).toHaveAttribute("data-open");
    expect(records[0].status).toBe("open");

    vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
    const confirm = await mergeConfirm();
    expect(confirm).not.toHaveAttribute("aria-disabled", "true");
    await user.click(confirm);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(vi.mocked(gitMergeLocalPr).mock.calls).toEqual([
      [REPO, "main", "feat", "PR A\n\nBody", "merge", HEAD_TIP, true],
      [REPO, "main", "feat", "PR A\n\nBody", "merge", HEAD_TIP, false],
    ]);
  });

  // Control: key the focus swap on the update takeover alone; red: both rows.
  it.each(["Finish merge", "Abort"])(
    "%s on a paused merge lands focus on the pull request",
    async (name) => {
      const user = userEvent.setup();
      useConfirm.setState({ ask: vi.fn(async () => true) });
      vi.mocked(gitStatus).mockResolvedValue(statusOn("main", false));
      vi.mocked(gitFinishLocalPrMerge).mockResolvedValue(MERGED);
      vi.mocked(gitAbortLocalPrMerge).mockResolvedValue(DISCARDED);
      records = [makePr({ pendingMerge: PENDING_MERGE })];
      renderView();
      const press = await screen.findByRole("button", { name });
      await waitFor(() => expect(press).toBeEnabled());
      await waitFor(() =>
        expect(press).not.toHaveAttribute("aria-disabled", "true"),
      );
      expect(
        screen.getByRole("group", { name: "Conflict editor" }),
      ).toBeInTheDocument();
      await user.click(press);
      await waitFor(() =>
        expect(screen.queryByText(/^Resolving conflicts/)).toBeNull(),
      );
      expect(records[0].pendingMerge ?? null).toBeNull();
      expect(screen.getByRole("group", { name: "Pull request" })).toHaveFocus();
    },
  );

  it("a comparison still loading keeps the strategy's own row", async () => {
    const user = userEvent.setup();
    const compare = deferred<BranchComparison>();
    records = [makePr({ approved: true })];
    vi.mocked(gitCompareBranches).mockReturnValue(compare.promise);
    renderView();
    const dialog = await openDialog(user);
    expect(
      within(dialog).getByRole("button", { name: "Edit commit message" }),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(ALREADY_LINE)).toBeNull();
  });

  it("a comparison whose next read fails keeps the strategy's own row", async () => {
    const user = userEvent.setup();
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    records = [makePr({ approved: true })];
    const view = renderView();
    const dialog = await openAlreadyMergedDialog(user);
    expect(await within(dialog).findByText(ALREADY_LINE)).toBeInTheDocument();
    vi.mocked(gitCompareBranches).mockRejectedValue(
      new Error("compare failed"),
    );
    await act(() =>
      view.client.invalidateQueries({
        queryKey: repoKeys.compare(REPO, "main", "feat"),
      }),
    );
    expect(
      await within(dialog).findByRole("button", {
        name: "Edit commit message",
      }),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(ALREADY_LINE)).toBeNull();
  });

  /** The count behind an empty list, by what it says. */
  const counts: [string, () => Promise<number>, boolean][] = [
    ["zero", async () => 0, true],
    ["above zero", async () => 1, false],
    ["unread", () => new Promise(() => undefined), false],
    ["failed", () => Promise.reject(new Error("busy")), false],
  ];

  it.each(counts)(
    "an empty list whose count is %s plans a merge without a commit only when it is zero",
    async (_name, answer, proven) => {
      vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
      vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
      // The dialog opens before the count answers: above zero holds Merge.
      const gate = deferred<void>();
      vi.mocked(gitBranchAheadCount).mockImplementation(async () => {
        await gate.promise;
        return answer();
      });
      records = [makePr({ approved: true })];
      renderView();
      const dialog = await openAlreadyMergedDialog(userEvent.setup());
      const edit = () =>
        within(dialog).queryByRole("button", { name: "Edit commit message" });
      expect(edit()).toBeInTheDocument();
      expect(within(dialog).queryByText(ALREADY_LINE)).toBeNull();
      await act(async () => gate.resolve());
      await settle();
      if (proven) {
        expect(within(dialog).getByText(ALREADY_LINE)).toBeInTheDocument();
        expect(edit()).toBeNull();
      } else {
        expect(edit()).toBeInTheDocument();
        expect(within(dialog).queryByText(ALREADY_LINE)).toBeNull();
      }
    },
  );

  it("re-reads that already have their answer leave an open dialog's plan", async () => {
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    records = [makePr({ approved: true })];
    const view = renderView();
    const dialog = await openAlreadyMergedDialog(userEvent.setup());
    expect(await within(dialog).findByText(ALREADY_LINE)).toBeInTheDocument();
    const calls = vi.mocked(gitBranchAheadCount).mock.calls.length;
    vi.mocked(gitCompareBranches).mockReturnValue(new Promise(() => undefined));
    vi.mocked(gitLocalPrHeadTip).mockImplementation((_repo, branch) =>
      branch === "main"
        ? Promise.resolve(HEAD_TIP)
        : new Promise(() => undefined),
    );
    vi.mocked(gitBranchAheadCount).mockReturnValue(
      new Promise(() => undefined),
    );
    await act(async () => {
      void view.client.invalidateQueries({
        queryKey: repoKeys.compare(REPO, "main", "feat"),
      });
    });
    await settle();
    expect(gitBranchAheadCount).toHaveBeenCalledTimes(calls + 1);
    expect(within(dialog).getByText(ALREADY_LINE)).toBeInTheDocument();
  });

  it.each(counts)(
    "a dirty tree under an empty list whose count is %s is exempt only when it is zero",
    async (name, answer, proven) => {
      repoStatus = statusOn("main", true);
      vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
      vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
      vi.mocked(gitBranchAheadCount).mockImplementation(answer);
      records = [makePr({ approved: true })];
      renderView();
      await findStrip("This branch is 2 commits behind main.");
      await settle();
      const button = screen.getByRole("button", { name: "Merge" });
      if (proven) {
        expect(button).toBeEnabled();
        expect(button).not.toHaveAttribute("aria-disabled");
        return;
      }
      expect(button).toHaveAttribute("aria-disabled", "true");
      // A count above zero contradicts the list, which is said first.
      expect(button).toHaveAccessibleDescription(
        name === "above zero" ? "Checking feat for new commits…" : MERGE_DIRTY,
      );
    },
  );

  it("a head already in the current base merges over a dirty tree", async () => {
    const user = userEvent.setup();
    repoStatus = statusOn("main", true);
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    vi.mocked(gitMergeLocalPr).mockResolvedValue(ALREADY);
    records = [makePr({ approved: true })];
    renderView();
    await waitFor(() => {
      expect(gitStatus).toHaveBeenCalled();
      expect(gitCompareBranches).toHaveBeenCalled();
    });
    await settle();
    const merge = screen.getByRole("button", { name: "Merge" });
    expect(merge).not.toHaveAccessibleDescription(MERGE_DIRTY);
    expect(screen.queryAllByText(MERGE_DIRTY)).toHaveLength(0);
    const dialog = await openAlreadyMergedDialog(user);
    expect(await within(dialog).findByText(ALREADY_LINE)).toBeInTheDocument();
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
  });

  /** Every state the popup passes through from here on its way out, the closing one
   *  included. */
  function watchLine(dialog: HTMLElement) {
    const seen: { closing: boolean; line: boolean }[] = [];
    const watch = new MutationObserver(() =>
      seen.push({
        closing: dialog.hasAttribute("data-closed"),
        line: dialog.textContent?.includes(ALREADY_LINE) ?? false,
      }),
    );
    watch.observe(dialog, {
      attributes: true,
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      watch.disconnect();
      expect(seen.some((s) => s.closing)).toBe(true);
      expect(seen.filter((s) => !s.line)).toEqual([]);
    };
  }

  it("an already-merged merge keeps its line until the dialog is gone", async () => {
    const user = userEvent.setup();
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    vi.mocked(gitMergeLocalPr).mockResolvedValue(ALREADY);
    records = [makePr({ approved: true })];
    renderView();
    const dialog = await openAlreadyMergedDialog(user);
    expect(await within(dialog).findByText(ALREADY_LINE)).toBeInTheDocument();
    const keptLine = watchLine(dialog);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(records[0].status).toBe("merged");
    keptLine();
  });

  it("a cancelled one keeps its line when a refresh settles during the close", async () => {
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    records = [makePr({ approved: true })];
    const view = renderView();
    const dialog = await openAlreadyMergedDialog(userEvent.setup());
    expect(await within(dialog).findByText(ALREADY_LINE)).toBeInTheDocument();
    const keptLine = watchLine(dialog);
    // The popup counts as animating until it is let go, so the refresh lands in its fade.
    const fade = deferred<void>();
    const animations = vi
      .spyOn(dialog, "getAnimations")
      .mockReturnValue([{ finished: fade.promise } as unknown as Animation]);
    await act(async () =>
      within(dialog).getByRole("button", { name: "Cancel" }).click(),
    );
    act(() => {
      view.client.setQueryData(repoKeys.compare(REPO, "main", "feat"), {
        ahead: [{ ...commit(9), hash: HEAD_TIP }],
        behind: [],
      });
    });
    await settle();
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute("data-closed");
    animations.mockReturnValue([]);
    await act(async () => fade.resolve());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    keptLine();
  });

  it("a head ahead of the current base stays held by a dirty tree", async () => {
    repoStatus = statusOn("main", true);
    records = [makePr({ approved: true })];
    renderView();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Merge" }),
      ).toHaveAccessibleDescription(MERGE_DIRTY),
    );
    // The reason also shows as the footer's own visible line.
    expect(screen.getAllByText(MERGE_DIRTY).length).toBeGreaterThan(1);
  });

  it("an already-merged start whose record write fails says nothing was merged by it", async () => {
    const user = userEvent.setup();
    const writeErr = new Error("store locked");
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    vi.mocked(gitMergeLocalPr).mockResolvedValue(ALREADY);
    records = [makePr({ approved: true })];
    renderView();
    await openAlreadyMergedDialog(user);
    vi.mocked(updateLocalPr).mockRejectedValue(writeErr);
    await user.click(await mergeConfirm());
    await waitFor(() =>
      expect(toastErrorWithNote).toHaveBeenCalledWith(
        writeErr,
        "feat is already part of main, but this pull request's record couldn't be updated.",
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toastErrorWithNote).not.toHaveBeenCalledWith(
      writeErr,
      MERGE_LANDED_UNRECORDED_NOTE,
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  describe("once the user left the repository", () => {
    const refused = new Error("refused");
    const unwritten = new Error("store locked");
    const KEPT =
      "This pull request is no longer open, and the paused merge couldn't be discarded, so it is still there.";

    it.each<
      [
        string,
        LocalPrMergeOutcome | Error,
        { write?: Error; closed?: boolean; discard?: Error },
        unknown[],
      ]
    >([
      ["landed", MERGED, {}, ["Merged feat into main in repo"]],
      [
        "had nothing to write",
        ALREADY,
        {},
        [
          "feat is already part of main, so no commit was written. This pull request is marked merged.",
          { description: "In repo" },
        ],
      ],
      [
        "landed without its record",
        MERGED,
        { write: unwritten },
        [unwritten, `In repo · ${MERGE_LANDED_UNRECORDED_NOTE}`],
      ],
      [
        "paused",
        PAUSED,
        {},
        ["Merge in repo has conflicts — resolve them to finish"],
      ],
      [
        "found the record closed",
        PAUSED,
        { closed: true },
        [
          expect.objectContaining({
            message:
              "This pull request is no longer open, so the paused merge was discarded.",
          }),
          "In repo",
        ],
      ],
      [
        "couldn't discard a refused one",
        PAUSED,
        { closed: true, discard: refused },
        [refused, `In repo · ${KEPT}`],
      ],
      ["failed", refused, {}, [refused, "In repo"]],
    ])("a merge that %s names it", async (_name, answer, how, want) => {
      const user = userEvent.setup();
      vi.mocked(listLocalPrs).mockImplementation(async () => records);
      const run = deferred<LocalPrMergeOutcome>();
      vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
      if (how.discard)
        vi.mocked(gitAbortLocalPrMerge).mockRejectedValue(how.discard);
      else vi.mocked(gitAbortLocalPrMerge).mockResolvedValue(DISCARDED);
      records = [makePr({ approved: true })];
      renderView();
      await openDialog(user);
      await user.click(await mergeConfirm());
      await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
      if (how.write) vi.mocked(updateLocalPr).mockRejectedValue(how.write);
      if (how.closed) records = [makePr({ approved: true, status: "closed" })];
      act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
      await act(async () =>
        answer instanceof Error ? run.reject(answer) : run.resolve(answer),
      );
      const raised = () =>
        [toast.success, toast.warning, toastError, toastErrorWithNote].flatMap(
          (spy) => vi.mocked(spy).mock.calls as unknown[][],
        );
      await waitFor(() => expect(raised()).toEqual([want]));
    });
  });

  it("a landed merge's record write holds Close with its saving reason", async () => {
    const user = userEvent.setup();
    const write = deferred<LocalPr>();
    vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
    vi.mocked(updateLocalPr).mockReturnValue(write.promise);
    records = [makePr({ approved: true })];
    renderView();
    await openDialog(user);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const close = screen.getByRole("button", { name: "Close" });
    expect(close).toHaveAttribute("aria-disabled", "true");
    expect(close).toHaveAccessibleDescription("Saving…");
    await act(async () =>
      write.resolve(makePr({ approved: true, status: "merged" })),
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Merged feat into main"),
    );
  });

  it("this pull request's own merge holds Approve, and a press writes nothing", async () => {
    const user = userEvent.setup();
    const run = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    records = [makePr({ approved: true })];
    renderView();
    await openDialog(user);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const writes = vi.mocked(updateLocalPr).mock.calls.length;
    const toggles = screen.getAllByRole("button", { name: "Approved" });
    for (const approve of toggles) {
      expect(approve).toHaveAttribute("aria-disabled", "true");
      await user.click(approve);
      approve.focus();
      await user.keyboard("{Enter}");
    }
    expect(updateLocalPr).toHaveBeenCalledTimes(writes);
    await act(async () => run.resolve(MERGED));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Merged feat into main"),
    );
    expect(records.find((p) => p.id === "a")?.approved).toBe(true);
  });

  it("a refused merge aborts its worktree in the repository it started in", async () => {
    const user = userEvent.setup();
    vi.mocked(listLocalPrs).mockImplementation(async () => records);
    const run = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    vi.mocked(gitAbortLocalPrMerge).mockResolvedValue(DISCARDED);
    records = [makePr({ approved: true })];
    const view = renderView();
    await openDialog(user);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    view.client.setQueryData(localPrKey(OTHER_REPO), records);
    view.showRepo(OTHER_REPO);
    // Another window closes the record while the merge command runs.
    records = [makePr({ approved: true, status: "closed" })];
    await act(async () => run.resolve(PAUSED));
    await waitFor(() => expect(gitAbortLocalPrMerge).toHaveBeenCalledTimes(1));
    expect(gitAbortLocalPrMerge).toHaveBeenCalledWith(
      REPO,
      PAUSED.worktreePath,
      "op-m",
      REPO,
    );
  });

  it("a takeover closes the dialog, and it stays closed once the takeover ends", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    const view = renderView();
    await openDialog(user);
    await view.arrive([
      makePr({ approved: true, pendingMerge: PENDING_MERGE }),
    ]);
    await screen.findByText(/^Resolving conflicts/);
    await view.arrive([makePr({ approved: true })]);
    await findStrip(/will conflict/);
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a record that closes closes the dialog", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    const view = renderView();
    await openDialog(user);
    await view.arrive([makePr({ approved: true, status: "closed" })]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a record that goes missing closes the dialog, and it stays closed when it returns", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    const view = renderView();
    await openDialog(user);
    await view.arrive([]);
    await screen.findByText("This local pull request no longer exists");
    await view.arrive([makePr({ approved: true })]);
    await findStrip(/will conflict/);
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a second press while the record write runs merges once", async () => {
    const user = userEvent.setup();
    const write = deferred<LocalPr>();
    vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
    vi.mocked(updateLocalPr).mockReturnValue(write.promise);
    records = [makePr({ approved: true })];
    renderView();
    const dialog = await openDialog(user);
    await user.click(
      within(dialog).getByRole("button", { name: "Edit commit message" }),
    );
    const confirm = await mergeConfirm();
    await user.click(confirm);
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    await user.click(confirm);
    await user.click(
      within(dialog).getByRole("textbox", { name: "Commit title" }),
    );
    await user.keyboard("{Control>}{Enter}{/Control}");
    await settle();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).not.toHaveAttribute("disabled");
    expect(confirm).toHaveAccessibleDescription(ACT_PENDING_REASON);
    await act(async () => write.resolve(makePr({ approved: true })));
    // A press queued behind the first would fire once it settles.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
    expect(updateLocalPr).toHaveBeenCalledTimes(1);
  });

  it("a second awaited press while its own merge runs merges once", async () => {
    const user = userEvent.setup();
    const run = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    records = [makePr({ approved: true })];
    renderView();
    await openDialog(user);
    const confirm = await mergeConfirm();
    await user.click(confirm);
    await user.click(confirm);
    await settle();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
    await act(async () => run.resolve(MERGED));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
  });

  it("two presses before the merge's cache notice lands merge once", async () => {
    // Plain clicks, not awaited user-event presses: nothing between them lets the
    // mutation cache's notice land, so only the click-time slot refuses the second.
    const user = userEvent.setup();
    const run = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    records = [makePr({ approved: true })];
    renderView();
    await openDialog(user);
    const confirm = await mergeConfirm();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await settle();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
    await act(async () => run.resolve(MERGED));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
  });

  it("another checkout of the same pull request drops a kept failure and reopens at rest", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockRejectedValue({
      kind: "git",
      message: "merge failed",
    });
    // Both checkouts list the record: a sibling worktree shares its id.
    vi.mocked(listLocalPrs).mockImplementation(async () => records);
    records = [makePr({ approved: true })];
    const view = renderView();
    const dialog = await openDialog(user);
    await editTitle(user, dialog, "Edited title");
    await user.click(await mergeConfirm());
    await within(dialog).findByRole("alert");
    // Already read there, so the record never goes missing in between.
    view.client.setQueryData(localPrKey(OTHER_REPO), records);
    view.showRepo(OTHER_REPO);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The same strategy on purpose: a session kept across the checkouts would
    // reopen here with the first checkout's text and failure.
    const next = await openDialog(user);
    expect(
      within(next).queryByRole("textbox", { name: "Commit title" }),
    ).toBeNull();
    expect(within(next).queryByRole("alert")).toBeNull();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
  });

  it("a landed merge records itself in the repository it started in", async () => {
    const user = userEvent.setup();
    vi.mocked(listLocalPrs).mockImplementation(async () => records);
    const run = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    records = [makePr({ approved: true })];
    const view = renderView();
    await openDialog(user);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    view.showRepo(OTHER_REPO);
    const invalidate = vi.spyOn(view.client, "invalidateQueries");
    await act(async () => run.resolve(MERGED));
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    expect(vi.mocked(updateLocalPr).mock.calls[0].slice(0, 2)).toEqual([
      REPO,
      "a",
    ]);
    // The list re-read is the starting repository's too, not the one on screen.
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: localPrKey(REPO) }),
    );
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: localPrKey(OTHER_REPO),
    });
    // Once the merge settled, its one write left the merged record.
    expect(updateLocalPr).toHaveBeenCalledTimes(1);
    expect(records.find((p) => p.id === "a")).toMatchObject({
      status: "merged",
      mergedAt: expect.any(String),
    });
  });

  it("a branch rule that forbids the method while the dialog is open holds its confirm", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
    records = [makePr({ approved: true })];
    const view = renderView();
    await openDialog(user);
    const confirm = await mergeConfirm();
    expect(confirm).not.toHaveAttribute("aria-disabled");
    vi.mocked(loadSharedBranchRules).mockResolvedValue({
      ...EMPTY_BRANCH_RULES,
      protections: [
        {
          id: "main",
          pattern: "main",
          blockDeletion: false,
          blockForcePush: false,
          requirePr: false,
          allowedMergeMethods: ["squash", "rebase"],
        },
      ],
    });
    await act(() =>
      view.client.invalidateQueries({
        queryKey: sharedBranchRulesOptions(REPO).queryKey,
      }),
    );
    await waitFor(() =>
      expect(confirm).toHaveAccessibleDescription(
        "A branch rule blocks this merge method.",
      ),
    );
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).not.toHaveAttribute("disabled");
    await user.click(confirm);
    await settle();
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveAttribute("data-open");
  });

  it("another pull request's local merge holds the confirm with its reason", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockReturnValue(new Promise(() => undefined));
    records = [makePr({ approved: true })];
    const view = renderView();
    await openDialog(user);
    const confirm = await mergeConfirm();
    vi.mocked(readLocalPrFromDisk).mockResolvedValueOnce(
      makePr({ id: "b", head: "other", approved: true }),
    );
    render(
      <QueryClientProvider client={view.client}>
        <OtherMerge />
      </QueryClientProvider>,
    );
    act(() =>
      fireEvent.click(
        screen.getByRole("button", { name: "start other merge", hidden: true }),
      ),
    );
    await waitFor(() =>
      expect(confirm).toHaveAccessibleDescription("Merging other into main…"),
    );
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).not.toHaveAttribute("disabled");
    expect(within(confirm).queryByRole("status")).toBeNull();
    await user.click(confirm);
    await settle();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
  });
});

describe("LocalPrView: a merge lands only the approved commit", () => {
  const NEXT_TIP = "f".repeat(40);
  const CHANGED =
    "feat changed after eeeeeee was approved. Approve again to merge.";
  const NOT_APPROVED =
    "This pull request's approval changed meanwhile, so nothing was merged. Check it, then merge.";
  const PAIR = repoKeys.compare(REPO, "main", "feat");

  beforeEach(() => {
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [{ ...commit(9), hash: HEAD_TIP }],
      behind: [],
    });
  });

  const merge = () =>
    screen.getByRole("button", { name: "Merge", hidden: true });

  /** Opens the merge dialog over a current approval, its title edited or not. */
  async function openMerge(
    user: ReturnType<typeof userEvent.setup>,
    edited: boolean,
  ) {
    await findStrip(/will conflict/);
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Create a merge commit" }),
    );
    const dialog = await screen.findByRole("dialog");
    if (edited) {
      await user.click(
        within(dialog).getByRole("button", { name: "Edit commit message" }),
      );
      await user.type(
        within(dialog).getByRole("textbox", { name: "Commit title" }),
        " edited",
      );
    }
    return dialog;
  }

  const readCounts = () => ({
    records: vi.mocked(listLocalPrs).mock.calls.length,
    comparisons: vi.mocked(gitCompareBranches).mock.calls.length,
    // The head's own: an empty list's check reads the base's tip through the same command.
    tips: vi
      .mocked(gitLocalPrHeadTip)
      .mock.calls.filter(([, branch]) => branch === "feat").length,
  });

  it("sends the approved commit as git spells it, however the record does", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockReturnValue(new Promise(() => undefined));
    records = [
      makePr({ approved: true, approvedCommit: HEAD_TIP.toUpperCase() }),
    ];
    renderView();
    await openMerge(user, false);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    expect(vi.mocked(gitMergeLocalPr).mock.calls[0]).toEqual([
      REPO,
      "main",
      "feat",
      "PR A",
      "merge",
      HEAD_TIP,
      false,
    ]);
  });

  const GONE = "This pull request no longer exists, so nothing was merged.";
  const NOT_OPEN =
    "This pull request is no longer open, so nothing was merged.";
  const cases: {
    disk: string;
    now: () => LocalPr[];
    refusal: string;
    keepsEdit: boolean;
    shows: () => void;
  }[] = [
    {
      disk: "closed",
      now: () => [makePr({ approved: true, status: "closed" })],
      refusal: NOT_OPEN,
      keepsEdit: false,
      shows: () =>
        expect(
          screen.getByRole("button", { name: "Reopen", hidden: true }),
        ).toBeInTheDocument(),
    },
    {
      disk: "missing",
      now: () => [],
      refusal: GONE,
      keepsEdit: false,
      shows: () =>
        expect(
          screen.getByText("This local pull request no longer exists"),
        ).toBeInTheDocument(),
    },
    {
      disk: "held by another window's paused merge",
      now: () => [
        makePr({
          approved: true,
          pendingMerge: { ...UPDATE, strategy: "merge", message: "m" },
        }),
      ],
      refusal:
        "This pull request has a paused merge, so nothing was merged. Finish or abort it first.",
      keepsEdit: false,
      shows: () =>
        expect(
          screen.getByRole("group", { name: "Conflict editor", hidden: true }),
        ).toBeInTheDocument(),
    },
    {
      disk: "held by another window's unfinished resolution",
      now: () => [makePr({ approved: true, pendingUpdate: { ...UPDATE } })],
      refusal:
        "This pull request has an unfinished conflict resolution, so nothing was merged. Finish or discard it first.",
      keepsEdit: true,
      shows: () => {
        expect(merge()).toHaveAccessibleDescription(UNFINISHED);
        expect(gitDiscardLocalPrUpdate).not.toHaveBeenCalled();
      },
    },
    {
      disk: "unapproved",
      now: () => [makePr()],
      refusal: NOT_APPROVED,
      keepsEdit: true,
      shows: () =>
        expect(merge()).toHaveAccessibleDescription(
          "Approve the PR before merging",
        ),
    },
    {
      disk: "approved for another commit",
      now: () => [makePr({ approved: true, approvedCommit: NEXT_TIP })],
      refusal: NOT_APPROVED,
      keepsEdit: true,
      shows: () =>
        expect(merge()).toHaveAccessibleDescription(
          "feat changed after fffffff was approved. Approve again to merge.",
        ),
    },
  ];
  it.each(
    cases.flatMap((row) =>
      [true, false].map((edited) => ({
        ...row,
        edited,
        message: edited ? "an edited" : "an untouched",
      })),
    ),
  )(
    "a record that is $disk on disk refuses a merge with $message message before the command, and the page re-reads",
    async ({ now, refusal, keepsEdit, shows, edited }) => {
      const user = userEvent.setup();
      records = [makePr({ approved: true })];
      renderView();
      const dialog = await openMerge(user, edited);
      // Another window writes the record; this page still shows the old one.
      records = now();
      const before = readCounts();
      const tip = deferred<string | null>();
      vi.mocked(gitLocalPrHeadTip).mockReturnValueOnce(tip.promise);
      await user.click(await mergeConfirm());
      await settle();
      // The refusal waits for all three reads, so Merge can't open again meanwhile.
      expect(toastError).not.toHaveBeenCalled();
      expect(readCounts()).toEqual({
        records: before.records + 1,
        comparisons: before.comparisons + 1,
        tips: before.tips + 1,
      });
      await act(async () => tip.resolve(HEAD_TIP));
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message: refusal }),
      );
      expect(gitMergeLocalPr).not.toHaveBeenCalled();
      expect(gitAbortLocalPrMerge).not.toHaveBeenCalled();
      if (edited && keepsEdit) {
        const alert = await within(dialog).findByRole("alert");
        expect(alert.querySelector("p")?.textContent).toBe(refusal);
        expect(
          within(dialog).getByRole("textbox", { name: "Commit title" }),
        ).toHaveValue("PR A edited");
      } else
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      shows();
      expect(records).toEqual(now());
    },
  );

  it.each<[string, Partial<LocalPr>]>([
    ["base", { base: "stable" }],
    ["head", { head: "feat-2" }],
    ["base, its approval withdrawn too,", { base: "stable", approved: false }],
  ])(
    "a record whose %s changed on disk refuses the merge and keeps an edited message",
    async (_name, over) => {
      const user = userEvent.setup();
      records = [makePr({ approved: true })];
      const view = renderView();
      const dialog = await openMerge(user, true);
      records = [makePr({ approved: true, ...over })];
      const refetch = vi.spyOn(view.client, "refetchQueries");
      await user.click(await mergeConfirm());
      const refusal =
        "This pull request's branches changed meanwhile, so nothing was merged. Check them, then merge.";
      const alert = await within(dialog).findByRole("alert");
      expect(alert.querySelector("p")?.textContent).toBe(refusal);
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message: refusal }),
      );
      expect(gitMergeLocalPr).not.toHaveBeenCalled();
      for (const queryKey of [PAIR, [...PAIR, "head-tip"]])
        expect(refetch).toHaveBeenCalledWith(
          { queryKey, exact: true, type: "all" },
          { cancelRefetch: true },
        );
      expect(
        within(dialog).getByRole("textbox", { name: "Commit title" }),
      ).toHaveValue("PR A edited");
      // The page follows the record: both branches of the pull request as stored now.
      await waitFor(() =>
        expect(gitCompareBranches).toHaveBeenLastCalledWith(
          REPO,
          records[0].base,
          records[0].head,
        ),
      );
    },
  );

  it("a refusal by the command re-reads before the dialog shows it", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    renderView();
    const dialog = await openMerge(user, true);
    const before = readCounts();
    const tip = deferred<string | null>();
    vi.mocked(gitLocalPrHeadTip).mockReturnValue(tip.promise);
    const error = {
      kind: "command",
      message:
        "feat changed after it was approved, so nothing was merged.\nApprove it again, then merge.",
    };
    vi.mocked(gitMergeLocalPr).mockRejectedValue(error);
    await user.click(await mergeConfirm());
    await settle();
    expect(gitMergeLocalPr).toHaveBeenCalledTimes(1);
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(merge()).toHaveAccessibleDescription("Merging…");
    expect(readCounts()).toEqual({
      records: before.records + 1,
      comparisons: before.comparisons + 1,
      tips: before.tips + 1,
    });
    await act(async () => tip.resolve(NEXT_TIP));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.querySelector("p")?.textContent).toBe(
      "feat changed after it was approved, so nothing was merged.",
    );
    expect(toastError).toHaveBeenCalledWith(error);
    expect(await mergeConfirm()).toHaveAccessibleDescription(CHANGED);
  });

  it("a refusal drops a tip read that began before the branch moved", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockRejectedValue({
      kind: "command",
      message: "feat changed after it was approved, so nothing was merged.",
    });
    records = [makePr({ approved: true })];
    const view = renderView();
    await openMerge(user, false);
    const old = deferred<string | null>();
    vi.mocked(gitLocalPrHeadTip)
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue(NEXT_TIP);
    await act(async () => {
      void view.client.invalidateQueries({ queryKey: PAIR });
    });
    await user.click(await mergeConfirm());
    await settle();
    // From here no new read answers, so only the refusal's own could have moved the tip.
    vi.mocked(gitLocalPrHeadTip).mockReturnValue(new Promise(() => undefined));
    await act(async () => old.resolve(HEAD_TIP));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    await settle();
    expect(merge()).toHaveAttribute("aria-disabled", "true");
    expect(merge()).toHaveAccessibleDescription(CHANGED);
  });

  it("a refusal re-reads the comparison and the tip by their exact keys", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    const view = renderView();
    await openMerge(user, false);
    records = [makePr()];
    const refetch = vi.spyOn(view.client, "refetchQueries");
    await user.click(await mergeConfirm());
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    for (const queryKey of [
      PAIR,
      [...PAIR, "head-tip"],
      [...PAIR, "tip-ahead", HEAD_TIP],
    ])
      expect(refetch).toHaveBeenCalledWith(
        { queryKey, exact: true, type: "all" },
        { cancelRefetch: true },
      );
  });

  it("a refusal re-reads the count an empty list on screen rests on", async () => {
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    records = [makePr({ approved: true })];
    renderView();
    await findStrip("This branch is 2 commits behind main.");
    await userEvent.click(screen.getByRole("button", { name: "Merge" }));
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Create a merge commit" }),
    );
    records = [makePr()];
    const before = {
      ...readCounts(),
      counts: vi.mocked(gitBranchAheadCount).mock.calls.length,
    };
    const count = deferred<number>();
    vi.mocked(gitBranchAheadCount).mockReturnValue(count.promise);
    await userEvent.click(await mergeConfirm());
    await settle();
    // Once each: the settle's own re-read of the repository has not run yet.
    expect({
      ...readCounts(),
      counts: vi.mocked(gitBranchAheadCount).mock.calls.length,
    }).toEqual({
      records: before.records + 1,
      comparisons: before.comparisons + 1,
      tips: before.tips + 1,
      counts: before.counts + 1,
    });
    expect(toastError).not.toHaveBeenCalled();
    await act(async () => count.resolve(1));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    // The new answer is the one the page shows, behind the dialog that stays for it.
    for (const approve of screen.getAllByRole("button", {
      name: "Approve",
      hidden: true,
    }))
      expect(approve).toHaveAccessibleDescription(
        "Checking feat for new commits…",
      );
  });

  it("a list that moved before the tip holds an open dialog's confirm as checking", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    const view = renderView();
    await openMerge(user, false);
    const confirm = await mergeConfirm();
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [{ ...commit(9), hash: NEXT_TIP }],
      behind: [],
    });
    await act(() => view.client.invalidateQueries({ queryKey: PAIR }));
    await waitFor(() =>
      expect(confirm).toHaveAccessibleDescription(
        "Checking feat for new commits…",
      ),
    );
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    await user.click(confirm);
    await settle();
    expect(readLocalPrFromDisk).not.toHaveBeenCalled();
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
  });

  it("an approval that lands after a repository switch stays with the repository it was given in", async () => {
    const user = userEvent.setup();
    // Two repositories that show the same record id, each on its own commit.
    const other = makePr({ title: "PR in the other repository" });
    const stores: Record<string, LocalPr> = {
      [REPO]: makePr(),
      [OTHER_REPO]: other,
    };
    vi.mocked(listLocalPrs).mockImplementation(async (repo) => [stores[repo]]);
    const write = deferred<void>();
    vi.mocked(updateLocalPr).mockImplementation(async (repo, _id, mutate) => {
      await write.promise;
      stores[repo] = mutate(stores[repo]);
      return stores[repo];
    });
    const tipOf = (repo: string) => (repo === REPO ? HEAD_TIP : NEXT_TIP);
    vi.mocked(gitLocalPrHeadTip).mockImplementation(async (repo) =>
      tipOf(repo),
    );
    vi.mocked(gitCompareBranches).mockImplementation(async (repo) => ({
      ahead: [{ ...commit(9), hash: tipOf(repo) }],
      behind: [],
    }));
    const view = renderView();
    const footerApprove = () =>
      within(
        screen
          .getByRole("button", { name: "Close" })
          .closest(".border-t") as HTMLElement,
      ).getByRole("button", { name: "Approve" });
    await screen.findByRole("heading", { name: /PR A/ });
    await waitFor(() =>
      expect(footerApprove()).not.toHaveAttribute("aria-disabled"),
    );
    await user.click(footerApprove());
    await waitFor(() =>
      expect(footerApprove()).toHaveAccessibleDescription("Saving…"),
    );
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    view.showRepo(OTHER_REPO);
    await screen.findByRole("heading", { name: /PR in the other repository/ });
    // The other repository's page isn't held by a write it didn't start.
    await waitFor(() =>
      expect(footerApprove()).not.toHaveAttribute("aria-disabled"),
    );
    await act(async () => write.resolve());
    await waitFor(() =>
      expect(stores[REPO]).toMatchObject({
        approved: true,
        approvedCommit: HEAD_TIP,
      }),
    );
    expect(updateLocalPr).toHaveBeenCalledTimes(1);
    expect(stores[OTHER_REPO]).toBe(other);
    expect(footerApprove()).toHaveAttribute("aria-pressed", "false");
  });

  it("the branch moving under an open dialog holds its confirm with the changed sentence", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    const view = renderView();
    const dialog = await openMerge(user, true);
    const confirm = await mergeConfirm();
    expect(confirm).not.toHaveAttribute("aria-disabled");
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(NEXT_TIP);
    await act(() => view.client.invalidateQueries({ queryKey: PAIR }));
    await waitFor(() => expect(confirm).toHaveAccessibleDescription(CHANGED));
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    await user.click(confirm);
    await settle();
    expect(readLocalPrFromDisk).not.toHaveBeenCalled();
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
    expect(
      within(dialog).getByRole("textbox", { name: "Commit title" }),
    ).toHaveValue("PR A edited");
  });

  it("Update branch over a current approval ends with the line once the new tip is read", async () => {
    const user = userEvent.setup();
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [{ ...commit(9), hash: HEAD_TIP }],
      behind: behindBy(3).behind,
    });
    vi.mocked(gitUpdateBranchFrom).mockResolvedValue({
      outcome: "merge",
      holder: null,
    });
    records = [makePr({ approved: true })];
    renderView();
    await findStrip("This branch is 3 commits behind main.");
    await waitFor(() => expect(merge()).not.toHaveAttribute("aria-disabled"));
    expect(merge()).toBeEnabled();
    const tip = deferred<string | null>();
    vi.mocked(gitLocalPrHeadTip).mockReturnValue(tip.promise);
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [{ ...commit(9), hash: NEXT_TIP }],
      behind: [],
    });
    await user.click(stripButton("Update branch"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await settle();
    // The strip waits for the tip too.
    expect(strip()).toHaveTextContent("Updating feat from main…");
    await act(async () => tip.resolve(NEXT_TIP));
    await findStrip("No conflicts with main.");
    expect(merge()).toHaveAccessibleDescription(CHANGED);
    expect(
      screen.getByText(
        (_t, el) => el?.tagName === "P" && el.textContent === CHANGED,
      ),
    ).toBeInTheDocument();
    expect(records[0].approved).toBe(true);
    expect(updateLocalPr).not.toHaveBeenCalled();
  });

  it("the resolve note says finishing clears only an approval that may count", async () => {
    const NOTE = /Finishing clears the approval/;
    records = [makePr({ approved: true })];
    const current = renderView();
    await findStrip(NOTE);
    current.unmount();
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(NEXT_TIP);
    renderView();
    await findStrip(/will conflict/);
    await waitFor(() => expect(merge()).toHaveAccessibleDescription(CHANGED));
    expect(strip()?.textContent).not.toMatch(NOTE);
  });
});

describe("LocalPrView: a refusal that comes after a repository switch names its repository", () => {
  it.each<[string, Partial<LocalPr>, string]>([
    [
      "Approve",
      { head: "feat-2" },
      "This pull request's branches changed meanwhile, so it wasn't approved. Check them, then approve.",
    ],
    [
      "Close",
      { pendingUpdate: { ...UPDATE } },
      "This pull request has an unfinished conflict resolution, so it wasn't closed. Finish or discard it first.",
    ],
    [
      "Close",
      { status: "merged" },
      "This pull request was merged, so it can't be closed.",
    ],
  ])("%s over %o", async (name, over, message) => {
    const view = renderView();
    await findStrip(/will conflict/);
    const press = () => screen.getAllByRole("button", { name })[0];
    await waitFor(() => expect(press()).not.toHaveAttribute("aria-disabled"));
    const write = deferred<void>();
    vi.mocked(updateLocalPr).mockImplementation(async (_repo, _id, mutate) => {
      await write.promise;
      return mutate(makePr(over));
    });
    await userEvent.click(press());
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    view.showRepo(OTHER_REPO);
    await act(async () => write.resolve());
    await waitFor(() =>
      expect(vi.mocked(toastErrorWithNote).mock.calls).toEqual([
        [expect.objectContaining({ message }), "In repo"],
      ]),
    );
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("LocalPrView: a repository visit the view never rendered", () => {
  it("closes the merge dialog after an away-and-back", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    renderView();
    await findStrip(/will conflict/);
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Create a merge commit" }),
    );
    await mergeConfirm();
    act(() => {
      const visit = useUiStore.getState().repoVisit;
      useUiStore.setState({ repoPath: "C:/other", repoVisit: visit + 1 });
      useUiStore.setState({ repoPath: REPO, repoVisit: visit + 2 });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("LocalPrView: where focus lands when its dialogs close", () => {
  const MERGED: LocalPrMergeOutcome = {
    status: "merged",
    conflicts: [],
    baseTip: "abc1234",
    worktreePath: null,
    worktreeId: null,
    opId: "op-m",
    journalRepo: REPO,
  };
  const mergedPr = (over: Partial<LocalPr> = {}) =>
    makePr({
      approved: true,
      status: "merged",
      mergedAt: "2026-01-02T00:00:00Z",
      ...over,
    });

  beforeEach(() => {
    useUiStore.setState({ repoTab: "pulls" });
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [{ ...commit(9), hash: HEAD_TIP }],
      behind: [],
    });
    records = [makePr({ approved: true })];
  });

  type User = ReturnType<typeof userEvent.setup>;
  const landing = () => screen.getByRole("group", { name: "Pull request" });

  async function focusedInside(dialog: HTMLElement) {
    await waitFor(() =>
      expect(dialog).toContainElement(document.activeElement as HTMLElement),
    );
    return dialog;
  }

  async function openMerge(user: User) {
    await findStrip(/will conflict/);
    await user.click(screen.getByRole("button", { name: "Merge" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Create a merge commit" }),
    );
    return focusedInside(
      await screen.findByRole("dialog", { name: "Merge local pull request?" }),
    );
  }

  async function openPublish(user: User) {
    await findStrip(/will conflict/);
    await user.click(screen.getByRole("button", { name: /^Publish to/ }));
    return focusedInside(
      await screen.findByRole("dialog", { name: /^Publish this pull request/ }),
    );
  }

  /** Waits for the close, then past the return Base UI queues behind it. */
  async function closed() {
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
  }

  // Control: drop `finalFocus` at the merge dialog's mount; red: both rows and
  // the successful merge below.
  it.each(["a press", "Enter"])(
    "the merge dialog, closed by %s over a record merged meanwhile, lands on the view",
    async (by) => {
      const user = userEvent.setup();
      renderView();
      await openMerge(user);
      records = [mergedPr()];
      const confirm = await mergeConfirm();
      if (by === "Enter") {
        act(() => confirm.focus());
        await user.keyboard("{Enter}");
      } else await user.click(confirm);
      await closed();
      expect(gitMergeLocalPr).not.toHaveBeenCalled();
      expect(landing()).toHaveFocus();
    },
  );

  it("the merge dialog, closed over a record deleted meanwhile, lands on the view", async () => {
    const user = userEvent.setup();
    renderView();
    await findStrip(/will conflict/);
    const before = landing();
    await openMerge(user);
    records = [];
    await user.click(await mergeConfirm());
    await closed();
    expect(gitMergeLocalPr).not.toHaveBeenCalled();
    expect(
      screen.getByText("This local pull request no longer exists"),
    ).toBeInTheDocument();
    expect(landing()).toBe(before);
    expect(landing()).toHaveFocus();
  });

  it("a successful merge lands on the view", async () => {
    const user = userEvent.setup();
    vi.mocked(gitMergeLocalPr).mockResolvedValue(MERGED);
    renderView();
    await openMerge(user);
    await user.click(await mergeConfirm());
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Merged feat into main"),
    );
    await closed();
    expect(landing()).toHaveFocus();
  });

  /** Publishes over a record merged meanwhile: the dialog stays open while the
   *  view behind it loses its Publish button. */
  async function refusedPublish(user: User) {
    const dialog = await openPublish(user);
    records = [mergedPr()];
    await user.click(
      within(dialog).getByRole("button", { name: /^Publish to/ }),
    );
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Merge", hidden: true }),
      ).toBeNull(),
    );
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).not.toHaveAttribute("aria-disabled"));
    // The page has read the merged record by now, so Publish says why it holds.
    const publish = within(dialog).getByRole("button", { name: /^Publish to/ });
    expect(publish).toHaveAttribute("aria-disabled", "true");
    expect(publish).toHaveAccessibleDescription(
      LOCAL_PR_MERGED_REFUSAL.publish,
    );
    expect(publish).toHaveFocus();
    return cancel;
  }

  // Control: drop `finalFocus` at the Publish dialog's mount; red: both rows.
  it.each(["Cancel", "Escape"])(
    "a refused Publish closed by %s lands on the view",
    async (by) => {
      const user = userEvent.setup();
      renderView();
      const cancel = await refusedPublish(user);
      if (by === "Cancel") await user.click(cancel);
      else await user.keyboard("{Escape}");
      await closed();
      expect(landing()).toHaveFocus();
    },
  );

  it("a Publish refused over a paused merge stays closed once the takeover ends", async () => {
    const user = userEvent.setup();
    const view = renderView();
    const dialog = await openPublish(user);
    records = [
      makePr({
        approved: true,
        pendingMerge: { ...UPDATE, strategy: "merge", message: "m" },
      }),
    ];
    await user.click(
      within(dialog).getByRole("button", { name: /^Publish to/ }),
    );
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    await screen.findByText(/^Resolving conflicts/);
    await view.arrive([makePr({ approved: true })]);
    await findStrip(/will conflict/);
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a Publish dialog whose record is unread for a moment stays closed once it is back", async () => {
    const user = userEvent.setup();
    const view = renderView();
    await openPublish(user);
    const read = deferred<LocalPr[]>();
    vi.mocked(listLocalPrs).mockReturnValueOnce(read.promise);
    await act(async () => {
      void view.client.resetQueries({ queryKey: localPrKey(REPO) });
    });
    await settle();
    expect(
      screen.queryByRole("heading", { name: /PR A/, hidden: true }),
    ).toBeNull();
    await act(async () => read.resolve(records));
    await findStrip(/will conflict/);
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  const closers: [string, (user: User) => Promise<void>][] = [
    [
      "a pressed Cancel",
      (user) => user.click(screen.getByRole("button", { name: "Cancel" })),
    ],
    [
      "Cancel from the keyboard",
      async (user) => {
        act(() => screen.getByRole("button", { name: "Cancel" }).focus());
        await user.keyboard("{Enter}");
      },
    ],
    ["Escape", (user) => user.keyboard("{Escape}")],
  ];

  it.each(closers)("%s returns to the button behind it", async (_by, close) => {
    const user = userEvent.setup();
    renderView();
    await openMerge(user);
    await close(user);
    await closed();
    expect(screen.getByRole("button", { name: "Merge" })).toHaveFocus();
    await openPublish(user);
    await close(user);
    await closed();
    expect(screen.getByRole("button", { name: /^Publish to/ })).toHaveFocus();
  });

  // Control: answer true from `dialogFinalFocus`; red here.
  it("another pull request opened while a merge settles keeps the focus the user moved", async () => {
    const user = userEvent.setup();
    const run = deferred<LocalPrMergeOutcome>();
    vi.mocked(gitMergeLocalPr).mockReturnValue(run.promise);
    // B is open, so the Merge button a default return would take is still there.
    records = [
      makePr({ approved: true }),
      makePr({ id: "b", title: "B", approved: true }),
    ];
    const view = renderView();
    render(<button type="button">B's row</button>);
    await openMerge(user);
    await user.click(await mergeConfirm());
    await waitFor(() => expect(gitMergeLocalPr).toHaveBeenCalledTimes(1));
    const row = screen.getByRole("button", { name: "B's row", hidden: true });
    act(() => row.focus());
    view.showPr("b");
    await closed();
    expect(row).toHaveFocus();
    await act(async () => run.resolve(MERGED));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await settle();
    expect(row).toHaveFocus();
  });

  // Control: answer true for `stillHere`; red: both rows.
  it.each<[string, (view: ReturnType<typeof renderView>) => void]>([
    ["another pull request", (view) => view.showPr("b")],
    [
      "another tab",
      () => {
        act(() => useUiStore.setState({ repoTab: "issues" }));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      },
    ],
  ])(
    "a dialog whose button is gone closes without landing once %s is open",
    async (_where, leave) => {
      const user = userEvent.setup();
      records = [makePr({ approved: true }), mergedPr({ id: "b", title: "B" })];
      const view = renderView();
      const dialog = await openPublish(user);
      await view.arrive([mergedPr(), mergedPr({ id: "b", title: "B" })]);
      await focusedInside(dialog);
      leave(view);
      await closed();
      expect(landing()).not.toHaveFocus();
    },
  );
});

describe("LocalPrView, Publish across a repository switch", () => {
  const OTHER = makePr({ id: "b", title: "PR in the other repository" });
  let stores: Record<string, LocalPr>;

  beforeEach(() => {
    stores = { [REPO]: makePr(), [OTHER_REPO]: OTHER };
    usePrCreateStore.setState({ byRepo: {} });
    vi.mocked(listLocalPrs).mockImplementation(async (repo) => [stores[repo]]);
    vi.mocked(updateLocalPr).mockImplementation(async (repo, id, mutate) => {
      // As the store: a write for a record of another repository finds none.
      if (stores[repo].id !== id) throw new Error(`no local PR with id ${id}`);
      stores[repo] = mutate(stores[repo]);
      return stores[repo];
    });
    forgePrCreate.mockReset();
  });

  const publishButtons = () =>
    screen.getAllByRole("button", { name: /Publish to / });
  async function openPublish() {
    await userEvent.click(
      await screen.findByRole("button", { name: /^Publish to / }),
    );
    return screen.findByRole("dialog");
  }
  const confirmPublish = (dialog: HTMLElement) =>
    userEvent.click(
      within(dialog).getByRole("button", { name: /Publish to / }),
    );
  /** Moves the page to the other repository's own pull request, as the app does: the same
   *  view, with other props. */
  async function switchAway(view: ReturnType<typeof renderView>) {
    // Read already, so no loading page stands between the two and unmounts the dialog.
    view.client.setQueryData(localPrKey(OTHER_REPO), [stores[OTHER_REPO]]);
    act(() =>
      useUiStore.setState({
        repoPath: OTHER_REPO,
        selectedPr: { kind: "local", id: "b" },
      }),
    );
    view.showRepo(OTHER_REPO, "b");
    await screen.findByRole("heading", { name: /PR in the other repository/ });
  }

  it("a close that lands after the switch goes on in the repository it was pressed in", async () => {
    const close = deferred<void>();
    const real = vi.mocked(updateLocalPr).getMockImplementation();
    vi.mocked(updateLocalPr).mockImplementationOnce(async (...args) => {
      await close.promise;
      return real?.(...args) as Promise<LocalPr>;
    });
    forgePrCreate.mockResolvedValue({ number: 7, url: "https://x.test/7" });
    const view = renderView();
    await confirmPublish(await openPublish());
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    await switchAway(view);
    // The other repository's own Publish dialog, which the run must leave alone.
    const dialog = await openPublish();
    await act(async () => close.resolve());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(forgePrCreate.mock.calls[0][0]).toBe(REPO);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(stores[REPO].status).toBe("closed");
    expect(stores[REPO].comments.map((c) => c.body)).toEqual([
      expect.stringContaining("https://x.test/7"),
    ]);
    expect(stores[OTHER_REPO]).toBe(OTHER);
    expect(dialog).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: /Publish to / }),
    ).not.toHaveAttribute("aria-disabled");
    expect(useUiStore.getState().selectedPr).toEqual({
      kind: "local",
      id: "b",
    });
  });

  it("a create that fails after the switch opens the record it closed again", async () => {
    const create = deferred<never>();
    forgePrCreate.mockReturnValue(create.promise);
    const view = renderView();
    await confirmPublish(await openPublish());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(stores[REPO].status).toBe("closed");
    await switchAway(view);
    await act(async () => create.reject({ kind: "gh", message: "HTTP 500" }));
    await waitFor(() => expect(toastErrorWithNote).toHaveBeenCalledTimes(1));
    expect(stores[REPO].status).toBe("open");
    expect(stores[OTHER_REPO]).toBe(OTHER);
  });

  it("a create that lands after the switch links the record it closed", async () => {
    const create = deferred<{ number: number; url: string }>();
    forgePrCreate.mockReturnValue(create.promise);
    const view = renderView();
    await confirmPublish(await openPublish());
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    await switchAway(view);
    await act(async () =>
      create.resolve({ number: 7, url: "https://x.test/7" }),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(stores[REPO].comments.map((c) => c.body)).toEqual([
      expect.stringContaining("https://x.test/7"),
    ]);
    expect(stores[OTHER_REPO]).toBe(OTHER);
  });

  it("a dialog that is open at the switch goes, and leaves the page usable and focused", async () => {
    const view = renderView();
    await openPublish();
    await switchAway(view);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(publishButtons()).toHaveLength(1);
    expect(document.querySelector("[inert], [data-base-ui-inert]")).toBeNull();
    expect(publishButtons()[0]).toHaveFocus();
    // Nothing of the old dialog holds the new one.
    const dialog = await openPublish();
    expect(
      within(dialog).getByRole("button", { name: /Publish to / }),
    ).not.toHaveAttribute("aria-disabled");
  });

  it("a dialog that is open goes at a switch to another checkout of the same pull request, and opens fresh there", async () => {
    // Both checkouts list the record: a sibling worktree shares its id.
    stores[OTHER_REPO] = stores[REPO];
    const view = renderView();
    const draft = (dialog: HTMLElement) =>
      within(dialog).getByRole("checkbox", { name: "Create as draft" });
    const first = draft(await openPublish());
    await userEvent.click(first);
    expect(first).toBeChecked();
    view.client.setQueryData(localPrKey(OTHER_REPO), [stores[OTHER_REPO]]);
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    view.showRepo(OTHER_REPO);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(draft(await openPublish())).not.toBeChecked();
  });
});
