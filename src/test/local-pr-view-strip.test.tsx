import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
import { LocalPrView } from "@/features/pulls/LocalPrView";
import {
  loadBranchRules,
  loadSharedBranchRules,
} from "@/lib/branch-rules/store";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import {
  forgeStatus,
  gitBranchAheadCount,
  gitBranchDiffFiles,
  gitBranchFileDiff,
  gitCompareBranches,
  gitConflictPreview,
  gitDefaultBranch,
  gitFileBase64,
  gitLocalPrHeadTip,
  gitMergeAutostash,
  gitMergeBase,
  gitStatus,
  gitUpdateBranchFrom,
} from "@/lib/git/api";
import {
  conflictPreviewKey,
  conflictPreviewQueryKey,
  repoKeys,
  useMergeLocalPr,
  useUpdateBranchFrom,
} from "@/lib/git/queries";
import type {
  BranchComparison,
  CommitSummary,
  ForgeStatus,
  MergePreview,
  RepoStatus,
} from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import {
  type LocalPr,
  listLocalPrs,
  readLocalPrFromDisk,
  updateLocalPr,
} from "@/lib/pulls/local";
import { localPrKey, useUpdateLocalPr } from "@/lib/pulls/queries";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { stubCanvas } from "./canvas-stub";
import { HEAD_TIP, named } from "./fixtures/local-pr-approval";
import { unmockedCommands } from "./setup";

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
  gitLocalPrHeadTip: vi.fn(),
  gitBranchAheadCount: vi.fn(),
  gitStatus: vi.fn(),
  gitUpdateBranchFrom: vi.fn(),
  gitMergeAutostash: vi.fn(),
  // A merge staged from outside the view stays in flight.
  gitMergeLocalPr: vi.fn(() => new Promise(() => undefined)),
  gitBranchDiffFiles: vi.fn(async () => []),
  gitBranchFileDiff: vi.fn(),
  gitFileBase64: vi.fn(async () => null),
  readRepoSyntax: vi.fn(async () => null),
  // The Files tab's fork-point read and the Review tab's key read.
  gitMergeBase: vi.fn(() => new Promise(() => undefined)),
  getSecret: vi.fn(async () => null),
  // The closed Promote dialog's Keep local read; never answered.
  gitBranches: vi.fn(() => new Promise(() => undefined)),
  // The forge probe never answers: a local PR needs none of it.
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  // The Edit dialog's issue chips read these once a tracker is ready; never answered.
  forgeIssueList: vi.fn(() => new Promise(() => undefined)),
  forgeIssueView: vi.fn(() => new Promise(() => undefined)),
}));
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
// The paused-merge takeover's own view is out of scope here.
vi.mock("@/features/pulls/ResolveConflictsView", () => ({
  ResolveConflictsView: () => <p>Resolve view</p>,
}));

const REPO = "C:/repo";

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

/** The commits list, newest first. */
const listing = (...newestFirst: number[]): BranchComparison => ({
  ahead: newestFirst.map(commit),
  behind: [],
});

const preview = (
  status: MergePreview["status"],
  conflicts: string[] = [],
): MergePreview => ({ status, conflicts });

function makePr(over: Partial<LocalPr> = {}): LocalPr {
  return named({
    id: "a",
    title: "PR A",
    body: "",
    base: "main",
    head: "feature",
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

/** A promise the test settles by hand. */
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

const RESOLVING = {
  base: "main",
  head: "feature",
  worktreePath: "C:/data/gd-resolve-0123456789ab",
  worktreeId: "0123456789ab",
  opId: "op-1",
  startedAt: "2026-01-01T00:00:00Z",
};
/** What another window can have left on the stored record. */
const PAUSED: Partial<LocalPr> = {
  pendingMerge: { ...RESOLVING, strategy: "merge", message: "m" },
};
const UNFINISHED: Partial<LocalPr> = {
  pendingUpdate: { ...RESOLVING, journalRepo: "C:/repo" },
};

/** Starts an update-from write from outside the view, as the branch switcher does. */
let startUpdate!: (branch: string, base: string) => void;
function UpdateProbe() {
  const m = useUpdateBranchFrom(REPO);
  startUpdate = (branch, base) => {
    void m.mutateAsync({ branch, base }).catch(() => undefined);
  };
  return null;
}

/** Starts PR "a"'s record and merge writes from outside the view, as another
 *  surface or a remounted view's earlier press would: no click slot is set. */
let stageRecordWrite!: (vars: {
  mutate: (pr: LocalPr) => LocalPr;
  setsApproval?: boolean;
}) => void;
let stageMerge!: () => void;
function WriteProbe() {
  const record = useUpdateLocalPr(REPO);
  const merge = useMergeLocalPr(REPO);
  stageRecordWrite = (vars) => {
    void record.mutateAsync({ id: "a", ...vars }).catch(() => undefined);
  };
  stageMerge = () => {
    const vars = {
      id: "a",
      base: "main",
      head: "feature",
      message: "m",
      strategy: "merge" as const,
      approvedCommit: HEAD_TIP,
      alreadyMergedOnly: false,
    };
    void merge.mutateAsync(vars).catch(() => undefined);
  };
  return null;
}

/** A selection change re-renders a mounted view, so it lands inside act. */
function select(id: string) {
  act(() => useUiStore.setState({ selectedPr: { kind: "local", id } }));
}

function renderView(id = "a") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (pid: string) => (
    <QueryClientProvider client={client}>
      <LocalPrView repoPath={REPO} id={pid} />
      <UpdateProbe />
      <WriteProbe />
    </QueryClientProvider>
  );
  select(id);
  const result = render(ui(id));
  return {
    ...result,
    client,
    showPr: (pid: string) => {
      select(pid);
      result.rerender(ui(pid));
    },
    /** Unmounts the view and mounts it again over the same cache, as a local ->
     *  remote -> local hop does. */
    remount: () => {
      result.rerender(
        <QueryClientProvider client={client}>
          <UpdateProbe />
          <WriteProbe />
        </QueryClientProvider>,
      );
      result.rerender(ui(id));
    },
  };
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));

/** The footer's Approve, once the reads it waits for let it be pressed. */
async function readyApprove(): Promise<HTMLElement> {
  await waitFor(() =>
    expect(
      within(footer()).getByRole("button", { name: "Approve" }),
    ).not.toHaveAttribute("aria-disabled"),
  );
  return within(footer()).getByRole("button", { name: "Approve" });
}

/** The strip: the element right after the normal view's header. */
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

/** The footer: the bar holding Close. */
function footer(): HTMLElement {
  const close = screen.getByRole("button", { name: "Close" });
  const bar = close.closest(".border-t");
  if (!(bar instanceof HTMLElement)) throw new Error("no footer");
  return bar;
}

const DIRTY =
  "Commit or stash your changes before merging into the current branch";

beforeEach(() => {
  vi.clearAllMocks();
  records = [makePr()];
  useUiStore.setState({ repoPath: REPO, selectedPr: null });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(listLocalPrs).mockImplementation(async () => records);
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
  vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
  vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(0));
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitStatus).mockResolvedValue(statusOn("feature", false));
  vi.mocked(gitUpdateBranchFrom).mockReturnValue(new Promise(() => undefined));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("LocalPrView merge strip", () => {
  it("an open PR shows the strip under the header on every tab", async () => {
    const user = userEvent.setup();
    renderView();
    const s = await findStrip("No conflicts with main.");
    const composer = screen.getByRole("textbox", { name: "Leave a note" });
    expect(
      s.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    for (const tab of [/^Commits/, /^Files/, /^Review/]) {
      await user.click(screen.getByRole("button", { name: tab }));
      const shown = await findStrip("No conflicts with main.");
      const content = shown.nextElementSibling;
      expect(content).not.toBeNull();
      expect(content).not.toBe(footer());
    }
  });

  it.each([
    ["closed", { status: "closed" as const }],
    ["merged", { status: "merged" as const }],
  ])("a %s PR shows no strip", async (_label, over) => {
    records = [makePr(over)];
    renderView();
    await screen.findByRole("heading", { name: /PR A/ });
    await settle();
    expect(strip()).toBeNull();
    expect(screen.queryByText(/No conflicts with/)).toBeNull();
  });

  it("the old status block's lines render in no state", async () => {
    const old =
      /Merges cleanly|This merge will conflict in|Approve this PR to merge/;
    renderView();
    await findStrip("No conflicts with main.");
    expect(screen.queryByText(old)).toBeNull();
    vi.mocked(gitConflictPreview).mockResolvedValue(
      preview("conflict", ["src/a.ts"]),
    );
    records = [makePr({ id: "c", head: "conflicting" })];
    renderView("c");
    await screen.findAllByText(/will conflict/);
    expect(screen.queryByText(old)).toBeNull();
  });

  it("Approve sits in the footer on every tab and holds while it saves", async () => {
    const user = userEvent.setup();
    const write = deferred<LocalPr>();
    vi.mocked(updateLocalPr).mockImplementationOnce(
      async (_repo, id, mutate) => {
        await write.promise;
        records = records.map((p) => (p.id === id ? mutate(p) : p));
        return records[0];
      },
    );
    renderView();
    await findStrip("No conflicts with main.");
    for (const tab of [/^Commits/, /^Files/, /^Review/, /^Conversation/]) {
      await user.click(screen.getByRole("button", { name: tab }));
      const approve = within(footer()).getByRole("button", { name: "Approve" });
      expect(approve).toHaveAttribute("aria-pressed", "false");
    }
    expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(2);
    await user.click(await readyApprove());
    expect(updateLocalPr).toHaveBeenCalledTimes(1);
    const mutate = vi.mocked(updateLocalPr).mock.calls[0][2];
    expect(mutate(makePr()).approved).toBe(true);
    await waitFor(() => {
      for (const b of screen.getAllByRole("button", { name: "Approve" })) {
        expect(b).toHaveAttribute("aria-disabled", "true");
        expect(b).toHaveAccessibleDescription("Saving…");
      }
    });
    await user.click(within(footer()).getByRole("button", { name: "Approve" }));
    expect(updateLocalPr).toHaveBeenCalledTimes(1);
    await act(async () => write.resolve(makePr()));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Approved" })).toHaveLength(
        2,
      ),
    );
    for (const b of screen.getAllByRole("button", { name: "Approved" })) {
      expect(b).toHaveAttribute("aria-pressed", "true");
    }
  });

  it("a closed PR has no Approve", async () => {
    records = [makePr({ status: "closed" })];
    renderView();
    await screen.findByRole("button", { name: "Reopen" });
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();
  });

  it("the approval hold stays with its PR across a switch", async () => {
    const user = userEvent.setup();
    records = [makePr(), makePr({ id: "b", title: "PR B", head: "other" })];
    vi.mocked(updateLocalPr).mockReturnValueOnce(new Promise(() => undefined));
    const view = renderView();
    await findStrip("No conflicts with main.");
    await user.click(await readyApprove());
    await waitFor(() =>
      expect(
        within(footer()).getByRole("button", { name: "Approve" }),
      ).toHaveAttribute("aria-disabled", "true"),
    );
    view.showPr("b");
    await screen.findByRole("heading", { name: /PR B/ });
    expect(await readyApprove()).toHaveAttribute("aria-pressed", "false");
  });

  it("Merge holds while an approval change saves", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    vi.mocked(updateLocalPr).mockReturnValueOnce(new Promise(() => undefined));
    renderView();
    await findStrip("No conflicts with main.");
    await settle();
    const merge = () => screen.getByRole("button", { name: "Merge" });
    expect(merge()).not.toHaveAttribute("aria-disabled");
    await user.click(
      within(footer()).getByRole("button", { name: "Approved" }),
    );
    await waitFor(() =>
      expect(merge()).toHaveAttribute("aria-disabled", "true"),
    );
    expect(merge()).toHaveAccessibleDescription("Saving…");
  });

  it("an approval being granted holds Merge as saving, not as unapproved", async () => {
    const user = userEvent.setup();
    vi.mocked(updateLocalPr).mockReturnValueOnce(new Promise(() => undefined));
    renderView();
    await findStrip("No conflicts with main.");
    await settle();
    const merge = () => screen.getByRole("button", { name: "Merge" });
    // Control: the stored record alone reads as unapproved.
    expect(merge()).toHaveAccessibleDescription(
      "Approve the PR before merging",
    );
    await user.click(await readyApprove());
    await waitFor(() => expect(merge()).toHaveAccessibleDescription("Saving…"));
    expect(merge()).toHaveAttribute("aria-disabled", "true");
    expect(records[0].approved).toBe(false);
  });

  it("an approval write pending in the cache holds Merge as saving with no click", async () => {
    vi.mocked(updateLocalPr).mockReturnValue(new Promise(() => undefined));
    renderView();
    await findStrip("No conflicts with main.");
    await settle();
    const merge = () => screen.getByRole("button", { name: "Merge" });
    const unapproved = "Approve the PR before merging";
    // Control: a pending record write that sets no approval holds nothing.
    act(() => stageRecordWrite({ mutate: (cur) => ({ ...cur, title: "x" }) }));
    await settle();
    expect(merge()).toHaveAccessibleDescription(unapproved);
    act(() =>
      stageRecordWrite({
        mutate: (cur) => ({ ...cur, approved: true }),
        setsApproval: true,
      }),
    );
    await waitFor(() => expect(merge()).toHaveAccessibleDescription("Saving…"));
    expect(merge()).toHaveAttribute("aria-disabled", "true");
  });

  it("a merge in flight outranks an approval write in flight", async () => {
    records = [makePr({ approved: true })];
    vi.mocked(updateLocalPr).mockReturnValue(new Promise(() => undefined));
    renderView();
    await findStrip("No conflicts with main.");
    await settle();
    const merge = () => screen.getByRole("button", { name: "Merge" });
    act(() =>
      stageRecordWrite({
        mutate: (cur) => ({ ...cur, approved: false }),
        setsApproval: false,
      }),
    );
    // Control: the approval write alone reads as saving.
    await waitFor(() => expect(merge()).toHaveAccessibleDescription("Saving…"));
    act(() => stageMerge());
    await waitFor(() =>
      expect(merge()).toHaveAccessibleDescription("Merging…"),
    );
  });

  it("Merge names its reason, and the dirty tree's shows as text", async () => {
    // Unapproved over a dirty current base: the approval reason outranks the tree's.
    vi.mocked(gitStatus).mockResolvedValue(statusOn("main", true));
    const view = renderView();
    await findStrip("No conflicts with main.");
    await settle();
    expect(gitStatus).toHaveBeenCalled();
    const merge = () => screen.getByRole("button", { name: "Merge" });
    expect(merge()).toHaveAttribute("aria-disabled", "true");
    expect(merge()).toHaveAccessibleDescription(
      "Approve the PR before merging",
    );
    expect(screen.queryByText(DIRTY, { selector: "p > span" })).toBeNull();
    view.unmount();

    records = [makePr({ approved: true })];
    vi.mocked(gitStatus).mockResolvedValue(statusOn("main", true));
    // A head with a commit of its own: one already in its base is exempt.
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [{ ...commit(1), hash: HEAD_TIP }],
      behind: [],
    });
    const dirty = renderView();
    const line = await screen.findByText(DIRTY, { selector: "p > span" });
    expect(merge()).toHaveAccessibleDescription(DIRTY);
    expect(
      line.compareDocumentPosition(merge()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const approve = within(footer()).getByRole("button", { name: "Approved" });
    expect(
      line.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const group = approve.closest(".ml-auto");
    expect(group).not.toBeNull();
    expect(group).toContainElement(merge());
    expect(group).not.toContainElement(
      screen.getByRole("button", { name: "Close" }),
    );
    dirty.unmount();

    vi.mocked(gitStatus).mockResolvedValue(statusOn("main", false));
    renderView();
    await findStrip("No conflicts with main.");
    await settle();
    expect(merge()).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(DIRTY)).toBeNull();
  });

  it("Update branch lives in the strip, behind and conflict-free only", async () => {
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    const view = renderView();
    const s = await findStrip("This branch is 3 commits behind main.");
    expect(
      screen.getAllByRole("button", { name: "Update branch" }),
    ).toHaveLength(1);
    expect(
      within(s).getByRole("button", { name: "Update branch" }),
    ).toBeInTheDocument();
    expect(
      within(footer()).queryByRole("button", { name: "Update branch" }),
    ).toBeNull();
    view.unmount();

    vi.mocked(gitConflictPreview).mockResolvedValue(
      preview("conflict", ["src/a.ts"]),
    );
    const conflicted = renderView();
    await findStrip(/will conflict/);
    await settle();
    expect(screen.queryByRole("button", { name: "Update branch" })).toBeNull();
    conflicted.unmount();

    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    records = [makePr({ base: "release", head: "main" })];
    renderView();
    await findStrip(/main is the repository's default branch/);
    expect(screen.queryByRole("button", { name: "Update branch" })).toBeNull();
  });

  it("a running update on this branch holds the button and shows in the strip", async () => {
    const user = userEvent.setup();
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    renderView();
    await findStrip("This branch is 3 commits behind main.");
    await user.click(screen.getByRole("button", { name: "Update branch" }));
    await findStrip("Updating feature from main…");
    const button = screen.getByRole("button", { name: "Update branch" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Updating this branch…");
    expect(gitUpdateBranchFrom).toHaveBeenCalledWith(REPO, "feature", "main");
  });

  /** Starts an update of this PR's branch, answers the write, and leaves the
   *  strip's two reads re-asked for the moved head but unanswered. */
  async function updateWithReadsInFlight(start: () => Promise<void>) {
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    const write = deferred<{ outcome: "merge"; holder: null }>();
    vi.mocked(gitUpdateBranchFrom).mockReturnValue(write.promise);
    renderView();
    await findStrip("This branch is 3 commits behind main.");
    const previewRead = deferred<MergePreview>();
    const compareRead = deferred<BranchComparison>();
    vi.mocked(gitConflictPreview).mockReturnValue(previewRead.promise);
    vi.mocked(gitCompareBranches).mockReturnValue(compareRead.promise);
    await start();
    await findStrip("Updating feature from main…");
    await act(async () => write.resolve({ outcome: "merge", holder: null }));
    await settle();
    // The write's invalidation re-asked each read once; neither has answered.
    expect(gitConflictPreview).toHaveBeenCalledTimes(2);
    expect(gitCompareBranches).toHaveBeenCalledTimes(2);
    return { previewRead, compareRead };
  }

  it("a finished update holds the strip until its reads answer", async () => {
    const user = userEvent.setup();
    let button!: HTMLElement;
    await updateWithReadsInFlight(async () => {
      button = screen.getByRole("button", { name: "Update branch" });
      await user.click(button);
    });
    expect(strip()).toHaveTextContent("Updating feature from main…");
    expect(strip()).not.toHaveTextContent("behind");
    expect(screen.getByRole("button", { name: "Update branch" })).toBe(button);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Updating this branch…");
    expect(document.activeElement).toBe(button);
  });

  it("the strip turns clean once the reads land, focus on its root", async () => {
    const user = userEvent.setup();
    const { previewRead, compareRead } = await updateWithReadsInFlight(
      async () => {
        await user.click(screen.getByRole("button", { name: "Update branch" }));
      },
    );
    await act(async () => {
      previewRead.resolve(preview("clean"));
      compareRead.resolve(behindBy(0));
    });
    const s = await findStrip("No conflicts with main.");
    expect(screen.queryByRole("button", { name: "Update branch" })).toBeNull();
    expect(document.activeElement).toBe(s);
  });

  it("a finished update re-reads only its own PR's prediction", async () => {
    const user = userEvent.setup();
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    vi.mocked(gitUpdateBranchFrom).mockResolvedValue({
      outcome: "merge",
      holder: null,
    });
    const view = renderView();
    await findStrip("This branch is 3 commits behind main.");
    // Another PR's prediction, read once and cached with no observer on screen.
    await act(() =>
      view.client.prefetchQuery({
        queryKey: conflictPreviewQueryKey(REPO, "main", "other"),
        queryFn: () => gitConflictPreview(REPO, "main", "other"),
        networkMode: "always",
      }),
    );
    vi.mocked(gitConflictPreview).mockClear();
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(0));
    await user.click(screen.getByRole("button", { name: "Update branch" }));
    await findStrip("No conflicts with main.");
    await settle();
    const heads = vi.mocked(gitConflictPreview).mock.calls.map((c) => c[2]);
    expect(heads).toContain("feature");
    expect(heads).not.toContain("other");
    // Control: a repo-wide prefix refetch would have re-run the other PR's.
    await act(() =>
      view.client.refetchQueries({
        queryKey: conflictPreviewKey(REPO),
        type: "all",
      }),
    );
    expect(gitConflictPreview).toHaveBeenCalledWith(REPO, "main", "other");
  });

  describe("Update branch over the stored record", () => {
    const MOVED =
      "This pull request's branches changed meanwhile, so nothing was updated. Check them, then try again.";
    const updateButton = () =>
      screen.getByRole("button", { name: "Update branch" });

    let shown: ReturnType<typeof renderView>;
    const view = () => shown;

    async function offered() {
      vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
      shown = renderView();
      await findStrip("This branch is 3 commits behind main.");
      await settle();
    }

    it.each<[string, Partial<LocalPr>, string]>([
      ["base", { base: "stable" }, "This branch is 3 commits behind stable."],
      ["head", { head: "feature-2" }, "This branch is 3 commits behind main."],
    ])(
      "a changed %s updates nothing, says why once the page shows it, and frees the button",
      async (_name, over, line) => {
        const user = userEvent.setup();
        // On the head's own checkout, where a failed update can offer to stash.
        vi.mocked(gitStatus).mockResolvedValue(statusOn("feature", true));
        await offered();
        records = [makePr(over)];
        const reread = deferred<LocalPr[]>();
        vi.mocked(listLocalPrs).mockReturnValueOnce(reread.promise);
        await user.click(updateButton());
        await settle();
        expect(updateButton()).toHaveAttribute("aria-disabled", "true");
        expect(toastError).not.toHaveBeenCalled();
        await act(async () => reread.resolve(records));
        await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
        expect(toastError).toHaveBeenCalledWith(
          expect.objectContaining({ message: MOVED }),
        );
        expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(screen.queryByRole("alertdialog")).toBeNull();
        await findStrip(line);
        await waitFor(() =>
          expect(updateButton()).not.toHaveAttribute("aria-disabled"),
        );
        await user.click(updateButton());
        await waitFor(() =>
          expect(gitUpdateBranchFrom).toHaveBeenCalledWith(
            REPO,
            records[0].head,
            records[0].base,
          ),
        );
      },
    );

    it.each<[string, Partial<LocalPr> | null, string, () => HTMLElement]>([
      [
        "is gone",
        null,
        "This pull request no longer exists, so nothing was updated.",
        () => screen.getByText("This local pull request no longer exists"),
      ],
      [
        "is closed",
        { status: "closed" },
        "This pull request is no longer open, so nothing was updated.",
        () => screen.getByRole("button", { name: "Reopen" }),
      ],
      [
        "has a paused merge",
        PAUSED,
        "This pull request has a paused merge, so nothing was updated. Finish or abort it first.",
        () => screen.getByText("Resolve view"),
      ],
      [
        "has an unfinished resolution",
        UNFINISHED,
        "This pull request has an unfinished conflict resolution, so nothing was updated. Finish or discard it first.",
        () =>
          screen.getByText(
            "An unfinished conflict resolution exists for this PR.",
          ),
      ],
    ])(
      "a record that %s updates nothing, says why and shows it",
      async (_name, over, refusal, shows) => {
        vi.mocked(gitStatus).mockResolvedValue(statusOn("feature", true));
        await offered();
        const now = over ? [makePr(over)] : [];
        records = now;
        await userEvent.click(updateButton());
        await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
        expect(toastError).toHaveBeenCalledWith(
          expect.objectContaining({ message: refusal }),
        );
        expect(shows()).toBeInTheDocument();
        expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
        expect(records).toBe(now);
        expect(updateLocalPr).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog")).toBeNull();
        // Back as it was, nothing of the refused press holds the button.
        records = [makePr()];
        await act(() =>
          view().client.invalidateQueries({ queryKey: localPrKey(REPO) }),
        );
        await waitFor(() =>
          expect(updateButton()).not.toHaveAttribute("aria-disabled"),
        );
      },
    );

    it("a second press while the record is read starts nothing", async () => {
      await offered();
      const read = deferred<LocalPr | undefined>();
      vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
      await userEvent.click(updateButton());
      await waitFor(() =>
        expect(updateButton()).toHaveAttribute("aria-disabled", "true"),
      );
      expect(updateButton()).toHaveAccessibleDescription(
        "Updating this branch…",
      );
      await userEvent.click(updateButton());
      expect(readLocalPrFromDisk).toHaveBeenCalledTimes(1);
      expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
      await act(async () => read.resolve(records[0]));
      await waitFor(() => expect(gitUpdateBranchFrom).toHaveBeenCalledTimes(1));
    });

    it("a failed record read updates nothing, shows the record it left, says why and frees the button", async () => {
      records = [makePr({ approved: true, approvedCommit: HEAD_TIP })];
      await offered();
      const listed = () =>
        view().client.getQueryData<LocalPr[]>(localPrKey(REPO))?.[0].approved;
      expect(listed()).toBe(true);
      const unread = new Error("store unreadable");
      vi.mocked(readLocalPrFromDisk).mockImplementation(async () => {
        records = [makePr({ approved: false })];
        throw unread;
      });
      const reread = deferred<LocalPr[]>();
      vi.mocked(listLocalPrs).mockReturnValueOnce(reread.promise);
      await userEvent.click(updateButton());
      await settle();
      expect(toastError).not.toHaveBeenCalled();
      await act(async () => reread.resolve(records));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith(unread));
      expect(listed()).toBe(false);
      expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(updateButton()).not.toHaveAttribute("aria-disabled"),
      );
    });

    it("a repository switch while the record is read updates nothing", async () => {
      await offered();
      const read = deferred<LocalPr | undefined>();
      vi.mocked(readLocalPrFromDisk).mockReturnValue(read.promise);
      await userEvent.click(updateButton());
      act(() => useUiStore.setState({ repoPath: "C:/other" }));
      await act(async () => read.resolve(records[0]));
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          "You switched repositories before the update started — feature wasn't updated in repo.",
        ),
      );
      expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
    });
  });

  it("an update started outside the strip leaves the window open, offering the update again", async () => {
    // The same write started outside the strip carries no hold, so this is the
    // window a press showed before: the retained behind answer, enabled.
    await updateWithReadsInFlight(async () => {
      act(() => startUpdate("feature", "main"));
    });
    expect(strip()).toHaveTextContent("This branch is 3 commits behind main.");
    expect(
      screen.getByRole("button", { name: "Update branch" }),
    ).not.toHaveAttribute("aria-disabled");
  });

  it("keeps the strip held while a dirty-tree update's stash-and-reapply runs, until its reads answer", async () => {
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    vi.mocked(gitUpdateBranchFrom).mockRejectedValue(
      new Error(
        "error: Your local changes to the following files would be overwritten by merge: a.txt",
      ),
    );
    const compound = deferred<{ kind: "reapplied" }>();
    vi.mocked(gitMergeAutostash).mockReturnValue(compound.promise);
    const user = userEvent.setup();
    renderView();
    await findStrip("This branch is 3 commits behind main.");
    await settle();
    await user.click(screen.getByRole("button", { name: "Update branch" }));
    await user.click(
      await screen.findByRole("button", { name: /Stash and reapply/ }),
    );
    await waitFor(() =>
      expect(gitMergeAutostash).toHaveBeenCalledWith(REPO, "main", "feature"),
    );
    await findStrip("Updating feature from main…");
    const previewRead = deferred<MergePreview>();
    const compareRead = deferred<BranchComparison>();
    vi.mocked(gitConflictPreview).mockReturnValue(previewRead.promise);
    vi.mocked(gitCompareBranches).mockReturnValue(compareRead.promise);
    await act(async () => compound.resolve({ kind: "reapplied" }));
    await settle();
    // The compound settled; the strip's reads were re-asked and have not answered.
    expect(strip()).toHaveTextContent("Updating feature from main…");
    expect(strip()).not.toHaveTextContent("behind");
    const held = screen.getByRole("button", { name: "Update branch" });
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveAccessibleDescription("Updating this branch…");
    await act(async () => {
      previewRead.resolve(preview("clean"));
      compareRead.resolve(behindBy(0));
    });
    await findStrip("No conflicts with main.");
    expect(screen.queryByRole("button", { name: "Update branch" })).toBeNull();
  });

  it("keeps Merge held across a remount while an approval withdrawal saves", async () => {
    const user = userEvent.setup();
    records = [makePr({ approved: true })];
    vi.mocked(updateLocalPr).mockReturnValueOnce(new Promise(() => undefined));
    const view = renderView();
    await findStrip("No conflicts with main.");
    await settle();
    const merge = () => screen.getByRole("button", { name: "Merge" });
    expect(merge()).not.toHaveAttribute("aria-disabled");
    await user.click(
      within(footer()).getByRole("button", { name: "Approved" }),
    );
    await waitFor(() =>
      expect(merge()).toHaveAttribute("aria-disabled", "true"),
    );
    view.remount();
    await findStrip("No conflicts with main.");
    await settle();
    expect(merge()).toHaveAttribute("aria-disabled", "true");
    expect(merge()).toHaveAccessibleDescription("Saving…");
  });

  it("an update of other branches holds with their names", async () => {
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    renderView();
    await findStrip("This branch is 3 commits behind main.");
    act(() => startUpdate("x", "y"));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Update branch" }),
      ).toHaveAccessibleDescription("Updating x from y…"),
    );
    expect(strip()).toHaveTextContent("This branch is 3 commits behind main.");
  });

  it.each([
    [
      "the default-branch read",
      () =>
        vi
          .mocked(gitDefaultBranch)
          .mockReturnValue(new Promise(() => undefined)),
      "Checking which branch is the default…",
    ],
    [
      "the branch rules",
      () =>
        vi
          .mocked(loadBranchRules)
          .mockReturnValue(new Promise(() => undefined)),
      "Checking this repository's promotion branches…",
    ],
  ])("%s still loading holds Update branch", async (_l, arrange, reason) => {
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    arrange();
    renderView();
    await findStrip("This branch is 3 commits behind main.");
    const button = screen.getByRole("button", { name: "Update branch" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(reason);
  });

  it("a failed check offers Retry, which re-reads the failed reads", async () => {
    const user = userEvent.setup();
    vi.mocked(gitConflictPreview).mockRejectedValue(new Error("boom"));
    vi.mocked(gitCompareBranches).mockRejectedValue(new Error("boom"));
    renderView();
    await findStrip("Conflicts with main can't be checked right now.");
    expect(gitConflictPreview).toHaveBeenCalledTimes(1);
    expect(gitCompareBranches).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(gitConflictPreview).toHaveBeenCalledTimes(2));
    expect(gitCompareBranches).toHaveBeenCalledTimes(2);
  });

  it("Retry leaves an answered comparison alone, and behind shows the update", async () => {
    const user = userEvent.setup();
    vi.mocked(gitConflictPreview).mockRejectedValue(new Error("boom"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    renderView();
    await findStrip(
      "Conflicts with main can't be checked right now. This branch is 2 commits behind main.",
    );
    expect(
      screen.getByRole("button", { name: "Update branch" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(gitConflictPreview).toHaveBeenCalledTimes(2));
    await settle();
    expect(gitCompareBranches).toHaveBeenCalledTimes(1);
  });

  it("a check that can't be made offers no Retry", async () => {
    vi.mocked(gitConflictPreview).mockResolvedValue(preview("unknown"));
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(2));
    renderView();
    const s = await findStrip(
      "Conflicts with main can't be checked. This branch is 2 commits behind main.",
    );
    expect(s).not.toHaveTextContent("right now");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Update branch" }),
    ).toBeInTheDocument();
  });

  it("the palette's Update pull request branch runs only where the button would", async () => {
    vi.mocked(gitCompareBranches).mockResolvedValue(behindBy(3));
    const view = renderView();
    await findStrip("This branch is 3 commits behind main.");
    select("someone-else");
    await settle();
    // The write starts a microtask after the dispatch (react-query awaits
    // onMutate first), so each verdict waits the same settle before reading.
    act(() => void dispatchAction("pr-update-branch"));
    await settle();
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
    select("a");
    await settle();
    // Positive twin: the same wait sees a call the dispatch did start.
    act(() => void dispatchAction("pr-update-branch"));
    await settle();
    expect(gitUpdateBranchFrom).toHaveBeenCalledWith(REPO, "feature", "main");
    view.unmount();

    vi.mocked(gitUpdateBranchFrom).mockClear();
    vi.mocked(gitConflictPreview).mockResolvedValue(
      preview("conflict", ["src/a.ts"]),
    );
    const conflicted = renderView();
    await findStrip(/will conflict/);
    act(() => void dispatchAction("pr-update-branch"));
    await settle();
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
    conflicted.unmount();

    vi.mocked(gitConflictPreview).mockResolvedValue(preview("clean"));
    vi.mocked(gitDefaultBranch).mockReturnValue(new Promise(() => undefined));
    renderView();
    await findStrip("This branch is 3 commits behind main.");
    act(() => void dispatchAction("pr-update-branch"));
    await settle();
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
  });

  it("a paused merge's takeover shows no strip", async () => {
    records = [
      makePr({
        pendingMerge: {
          base: "main",
          head: "feature",
          strategy: "merge",
          message: "m",
          worktreePath: "C:/wt",
          worktreeId: "wt",
          startedAt: "2026-01-01T00:00:00Z",
        } as LocalPr["pendingMerge"],
      }),
    ];
    renderView();
    await screen.findByText("Resolve view");
    await settle();
    expect(
      screen.queryByText(/No conflicts with|Checking for conflicts/),
    ).toBeNull();
  });

  it("a switched PR never shows the previous PR's conflict", async () => {
    records = [makePr(), makePr({ id: "b", title: "PR B", head: "other" })];
    vi.mocked(gitConflictPreview).mockImplementation(async (_r, _b, head) =>
      head === "feature"
        ? preview("conflict", ["src/clash.ts"])
        : preview("clean"),
    );
    const view = renderView();
    await findStrip(/will conflict/);
    expect(strip()).toHaveTextContent("clash.ts");
    view.showPr("b");
    expect(strip()?.textContent ?? "").not.toMatch(/will conflict|clash.ts/);
    await findStrip("No conflicts with main.");
    expect(strip()).not.toHaveTextContent("clash.ts");
  });
});

describe("LocalPrView approval for one commit", () => {
  const OLD = "4f1c9ae".padEnd(40, "0");
  const CHANGED =
    "feature changed after 4f1c9ae was approved. Approve again to merge.";
  const UNNAMED =
    "This approval doesn't say which commit it was for. Approve again to merge.";
  const CHECKING = "Checking feature for new commits…";
  const TIP_FAILED =
    "Couldn't read feature's latest commit, so approving and merging have to wait.";
  const LIST_FAILED =
    "Couldn't compare feature with main, so approving has to wait.";
  const MISSING =
    "feature is not a local branch, so there is nothing to approve or merge.";
  const NEEDS_APPROVAL = "Approve the PR before merging";
  const unnamed = { approved: true, approvedCommit: undefined };
  const never = () => new Promise<never>(() => undefined);

  const BASE_TIP = "b".repeat(40);
  /** Puts the head on commit `i`, and every other branch on the base's own commit. */
  const tipIs = (i: number) =>
    vi
      .mocked(gitLocalPrHeadTip)
      .mockImplementation(async (_repo, branch) =>
        branch === "feature" ? commit(i).hash : BASE_TIP,
      );
  /** How often the head's own tip was read: an empty list's check reads the base's. */
  const headReads = () =>
    vi
      .mocked(gitLocalPrHeadTip)
      .mock.calls.filter(([, branch]) => branch === "feature").length;

  const merge = () => screen.getByRole("button", { name: "Merge" });
  /** Why a control is held, or null while it can be pressed. */
  const heldBy = (control: HTMLElement) => {
    // A native disable carries no reason, so it would read as open below.
    expect(control).toBeEnabled();
    return control.getAttribute("aria-disabled") === "true"
      ? document.getElementById(control.getAttribute("aria-describedby") ?? "")
          ?.textContent
      : null;
  };
  /** The Approve toggle, once its two mounts are seen to agree. */
  function toggle() {
    const mounts = screen
      .getAllByRole("button", { name: /^Approved?$/ })
      .map((b) => ({
        name: b.textContent,
        pressed: b.getAttribute("aria-pressed") === "true",
        held: heldBy(b),
      }));
    expect(mounts).toHaveLength(2);
    expect(mounts[0]).toEqual(mounts[1]);
    expect(mounts[0].name).toBe(mounts[0].pressed ? "Approved" : "Approve");
    return { pressed: mounts[0].pressed, held: mounts[0].held };
  }
  const badge = () => screen.queryByText("approved");
  /** The text of each line above the buttons. */
  const lines = () =>
    [...footer().querySelectorAll("p")].map((p) => p.textContent);

  const PAIR = repoKeys.compare(REPO, "main", "feature");
  /** Re-asks the commits list and the tip together, as a moved branch does. */
  const branchMoved = (client: QueryClient) =>
    act(async () => {
      void client.invalidateQueries({ queryKey: PAIR });
    });

  async function open(over: Partial<LocalPr> = {}) {
    records = [makePr(over)];
    const view = renderView();
    await screen.findByRole("heading", { name: /PR A/ });
    await settle();
    return view;
  }

  /** The approval the stored record holds, as JSON keeps it. */
  const storedApproval = () => {
    const { approved, approvedCommit } = JSON.parse(JSON.stringify(records[0]));
    return { approved, approvedCommit };
  };

  /** Only the interval is faked, so rendering and the reads run on real time. */
  function fakeRereads() {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  }
  const nextReread = async () => {
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await settle();
  };
  afterEach(() => vi.useRealTimers());

  it("an approval for the head's current commit opens Merge", async () => {
    await open({ approved: true });
    expect(toggle()).toEqual({ pressed: true, held: null });
    expect(badge()).toBeInTheDocument();
    expect(heldBy(merge())).toBeNull();
    expect(lines()).toEqual([]);
  });

  it("changed shows the line once, worded as Merge's reason, with Approve unpressed and no badge", async () => {
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(commit(1).hash);
    vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
    await open({ approved: true, approvedCommit: OLD });
    expect(lines()).toEqual([CHANGED]);
    expect(heldBy(merge())).toBe(CHANGED);
    expect(merge().closest("span[title]")).toHaveAttribute("title", CHANGED);
    expect(toggle()).toEqual({ pressed: false, held: null });
    expect(badge()).toBeNull();
    const line = footer().querySelector("p") as HTMLElement;
    for (const b of within(footer()).getAllByRole("button"))
      expect(
        line.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    // It sits in the docked bar, so every tab shows it.
    const user = userEvent.setup();
    for (const tab of [/^Commits/, /^Files/, /^Review/]) {
      await user.click(screen.getByRole("button", { name: tab }));
      expect(lines()).toEqual([CHANGED]);
    }
  });

  it("a branch name with no break wraps inside the line", async () => {
    const head = "x".repeat(120);
    await open({ head, approved: true, approvedCommit: OLD });
    const line = footer().querySelector("p") as HTMLElement;
    expect(line).toHaveTextContent(`${head} changed after 4f1c9ae`);
    const name = within(line).getByText(head);
    expect(name).toHaveClass("font-mono", "wrap-anywhere");
    expect(within(line).getByText("4f1c9ae")).toHaveClass("font-mono");
    expect(name.parentElement).toHaveClass("min-w-0");
  });

  it("a second new commit keeps the line with no gap", async () => {
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(commit(1).hash);
    vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
    const { client } = await open({ approved: true, approvedCommit: OLD });
    const seen: (string | null)[][] = [];
    const watch = new MutationObserver(() => seen.push(lines()));
    watch.observe(footer(), {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    const list = deferred<BranchComparison>();
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(commit(2).hash);
    vi.mocked(gitCompareBranches).mockReturnValue(list.promise);
    await branchMoved(client);
    await settle();
    // The tip answered first: the list still ends in the commit before it.
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
    expect(lines()).toEqual([CHANGED]);
    await act(async () => list.resolve(listing(2, 1)));
    await settle();
    watch.disconnect();
    expect(toggle()).toEqual({ pressed: false, held: null });
    expect(seen.length).toBeGreaterThan(0);
    for (const at of seen) expect(at).toEqual([CHANGED]);
  });

  it("unnamed shows its line before any tip read answers", async () => {
    vi.mocked(gitLocalPrHeadTip).mockImplementation(never);
    await open(unnamed);
    expect(lines()).toEqual([UNNAMED]);
    expect(heldBy(merge())).toBe(UNNAMED);
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
    expect(badge()).toBeNull();
  });

  it("a tip not read yet keeps the stored approval on screen and holds Merge", async () => {
    vi.mocked(gitLocalPrHeadTip).mockImplementation(never);
    await open({ approved: true });
    expect(toggle()).toEqual({ pressed: true, held: null });
    expect(badge()).toBeInTheDocument();
    expect(heldBy(merge())).toBe(CHECKING);
    expect(lines()).toEqual([]);
  });

  it.each([
    ["no approval", {}, { pressed: false, held: TIP_FAILED }, NEEDS_APPROVAL],
    ["an approval", { approved: true }, { pressed: true, held: null }, null],
  ])(
    "a rejected tip read over %s says so, asks again by itself and recovers",
    async (_name, over, failed, recovered) => {
      fakeRereads();
      vi.mocked(gitLocalPrHeadTip)
        .mockRejectedValueOnce(new Error("busy"))
        .mockRejectedValueOnce(new Error("busy"));
      await open(over);
      expect(heldBy(merge())).toBe(TIP_FAILED);
      expect(toggle()).toEqual(failed);
      expect(lines()).toEqual([]);
      await nextReread();
      expect(headReads()).toBe(2);
      expect(heldBy(merge())).toBe(TIP_FAILED);
      await nextReread();
      expect(headReads()).toBe(3);
      expect(heldBy(merge())).toBe(recovered);
      // The empty list's own check, two reads long, only starts over the recovered tip.
      await waitFor(() => expect(toggle().held).toBeNull());
      await nextReread();
      await nextReread();
      expect(headReads()).toBe(3);
    },
  );

  it("a comparison that failed without ever answering keeps the list-failed text through each re-read and recovers by itself", async () => {
    fakeRereads();
    const second = deferred<BranchComparison>();
    vi.mocked(gitCompareBranches)
      .mockRejectedValueOnce(new Error("busy"))
      .mockReturnValueOnce(second.promise);
    await open();
    expect(toggle()).toEqual({ pressed: false, held: LIST_FAILED });
    const failedStrip = strip()?.textContent;
    expect(failedStrip).not.toMatch(/Checking/);
    await nextReread();
    // The re-read is in flight, and react-query calls the read pending again.
    expect(gitCompareBranches).toHaveBeenCalledTimes(2);
    expect(toggle()).toEqual({ pressed: false, held: LIST_FAILED });
    expect(strip()?.textContent).toBe(failedStrip);
    await act(async () => second.reject(new Error("busy")));
    await settle();
    expect(toggle()).toEqual({ pressed: false, held: LIST_FAILED });
    await nextReread();
    expect(gitCompareBranches).toHaveBeenCalledTimes(3);
    expect(toggle()).toEqual({ pressed: false, held: null });
    await nextReread();
    expect(gitCompareBranches).toHaveBeenCalledTimes(3);
  });

  it.each([
    [
      "the list one commit behind the tip",
      { tips: [2, 2], lists: [[1], [2, 1]] },
    ],
    [
      "the tip one commit behind the list",
      {
        tips: [1, 2],
        lists: [
          [2, 1],
          [2, 1],
        ],
      },
    ],
  ])(
    "%s holds Approve as checking, and both are re-read until they agree",
    async (_name, { tips, lists }) => {
      fakeRereads();
      const user = userEvent.setup();
      vi.mocked(gitLocalPrHeadTip)
        .mockResolvedValueOnce(commit(tips[0]).hash)
        .mockResolvedValue(commit(tips[1]).hash);
      vi.mocked(gitCompareBranches)
        .mockResolvedValueOnce(listing(...lists[0]))
        .mockResolvedValue(listing(...lists[1]));
      await open();
      expect(toggle()).toEqual({ pressed: false, held: CHECKING });
      await user.click(
        within(footer()).getByRole("button", { name: "Approve" }),
      );
      expect(updateLocalPr).not.toHaveBeenCalled();
      await nextReread();
      expect(toggle()).toEqual({ pressed: false, held: null });
      const reads = () => [
        vi.mocked(gitLocalPrHeadTip).mock.calls.length,
        vi.mocked(gitCompareBranches).mock.calls.length,
      ];
      expect(reads()).toEqual([2, 2]);
      await nextReread();
      await nextReread();
      expect(reads()).toEqual([2, 2]);
    },
  );

  it.each([
    [
      "ends in a newer commit than the tip",
      { approved: 1, tips: [1, 1], lists: [[2, 1], [1]] },
      null,
    ],
    [
      "ends in an older commit than the tip",
      { approved: 2, tips: [2, 2], lists: [[1], [2, 1]] },
      null,
    ],
    [
      "saw the branch move before the tip did",
      {
        approved: 1,
        tips: [1, 2],
        lists: [
          [2, 1],
          [2, 1],
        ],
      },
      "feature changed after 0000000 was approved. Approve again to merge.",
    ],
  ])(
    "a current approval holds Merge as checking while the list %s, and nothing else",
    async (_name, { approved, tips, lists }, once) => {
      fakeRereads();
      vi.mocked(gitLocalPrHeadTip)
        .mockResolvedValueOnce(commit(tips[0]).hash)
        .mockResolvedValue(commit(tips[1]).hash);
      vi.mocked(gitCompareBranches)
        .mockResolvedValueOnce(listing(...lists[0]))
        .mockResolvedValue(listing(...lists[1]));
      await open({ approved: true, approvedCommit: commit(approved).hash });
      expect(heldBy(merge())).toBe(CHECKING);
      expect(toggle()).toEqual({ pressed: true, held: null });
      expect(badge()).toBeInTheDocument();
      expect(lines()).toEqual([]);
      await nextReread();
      expect(heldBy(merge())).toBe(once);
    },
  );

  it.each<[string, () => Promise<BranchComparison>, () => Promise<number>]>([
    ["still pending", never, never],
    ["empty over a tip in the base", async () => listing(), async () => 0],
    ["empty and not checked yet", async () => listing(), never],
    [
      "empty with a failed check",
      async () => listing(),
      () => Promise.reject(new Error("busy")),
    ],
  ])("a list that is %s never holds Merge", async (_name, read, count) => {
    vi.mocked(gitCompareBranches).mockImplementation(read);
    vi.mocked(gitBranchAheadCount).mockImplementation(count);
    await open({ approved: true });
    expect(heldBy(merge())).toBeNull();
    expect(toggle()).toEqual({ pressed: true, held: null });
    expect(badge()).toBeInTheDocument();
    expect(lines()).toEqual([]);
  });

  it("a list with commits is never checked against the base", async () => {
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(commit(1).hash);
    vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
    await open({ approved: true, approvedCommit: commit(1).hash });
    expect(heldBy(merge())).toBeNull();
    expect(gitBranchAheadCount).not.toHaveBeenCalled();
  });

  it("a hidden window re-reads nothing until it shows again", async () => {
    fakeRereads();
    vi.mocked(gitLocalPrHeadTip).mockRejectedValueOnce(new Error("busy"));
    await open({ approved: true });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      await nextReread();
      expect(headReads()).toBe(1);
      expect(gitCompareBranches).toHaveBeenCalledTimes(1);
      expect(heldBy(merge())).toBe(TIP_FAILED);
    } finally {
      hidden.mockRestore();
    }
    await nextReread();
    expect(headReads()).toBe(2);
    expect(heldBy(merge())).toBeNull();
  });

  it.each<[string, "unread" | "failed" | "missing", Partial<LocalPr>, string]>([
    ["no approval", "unread", {}, NEEDS_APPROVAL],
    ["no approval", "failed", {}, TIP_FAILED],
    ["no approval", "missing", {}, MISSING],
    ["an unnamed approval", "unread", unnamed, UNNAMED],
    ["an unnamed approval", "failed", unnamed, TIP_FAILED],
    ["an unnamed approval", "missing", unnamed, MISSING],
    ["a named approval", "unread", { approved: true }, CHECKING],
    ["a named approval", "failed", { approved: true }, TIP_FAILED],
    ["a named approval", "missing", { approved: true }, MISSING],
  ])(
    "over %s, a tip that is %s gives Merge its reason",
    async (_name, tip, over, reason) => {
      vi.mocked(gitLocalPrHeadTip).mockImplementation(
        {
          unread: never,
          failed: () => Promise.reject(new Error("busy")),
          missing: async () => null,
        }[tip],
      );
      await open(over);
      expect(heldBy(merge())).toBe(reason);
      expect(lines()).toEqual(reason === UNNAMED ? [UNNAMED] : []);
      const named = over.approved === true && !("approvedCommit" in over);
      expect(toggle()).toEqual(
        named
          ? { pressed: true, held: null }
          : {
              pressed: false,
              held: { unread: CHECKING, failed: TIP_FAILED, missing: MISSING }[
                tip
              ],
            },
      );
    },
  );

  it("a failed comparison leaves Merge open over a current approval, which can be withdrawn", async () => {
    vi.mocked(gitCompareBranches).mockRejectedValue(new Error("busy"));
    await open({ approved: true });
    expect(heldBy(merge())).toBeNull();
    expect(toggle()).toEqual({ pressed: true, held: null });
    await userEvent.click(
      within(footer()).getByRole("button", { name: "Approved" }),
    );
    await waitFor(() =>
      expect(toggle()).toEqual({ pressed: false, held: LIST_FAILED }),
    );
    expect(heldBy(merge())).toBe(NEEDS_APPROVAL);
  });

  it("both reads refetching over a list with commits leaves Approve pressable, and the press records the commit shown", async () => {
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(commit(1).hash);
    vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
    const { client } = await open();
    vi.mocked(gitLocalPrHeadTip).mockImplementation(never);
    vi.mocked(gitCompareBranches).mockImplementation(never);
    await branchMoved(client);
    await settle();
    expect(client.isFetching({ queryKey: PAIR })).toBe(2);
    expect(toggle()).toEqual({ pressed: false, held: null });
    await userEvent.click(await readyApprove());
    await waitFor(() =>
      expect(storedApproval()).toEqual({
        approved: true,
        approvedCommit: commit(1).hash,
      }),
    );
  });

  /** What git was asked under an empty list: the revs, by the tip's id. */
  const counted = () =>
    vi
      .mocked(gitBranchAheadCount)
      .mock.calls.map(([, base, rev]) => [base, rev]);
  const byId = (i: number) => [
    `${BASE_TIP}^{commit}`,
    `${commit(i).hash}^{commit}`,
  ];

  it("an empty list over a tip the base holds can be approved, and the press records the tip", async () => {
    tipIs(1);
    const { client } = await open();
    expect(counted()).toEqual([byId(1)]);
    expect(toggle()).toEqual({ pressed: false, held: null });
    // A refetch of what was already answered holds nothing.
    for (const read of [
      gitLocalPrHeadTip,
      gitCompareBranches,
      gitBranchAheadCount,
    ])
      vi.mocked(read as () => Promise<never>).mockImplementation(never);
    await branchMoved(client);
    await settle();
    expect(client.isFetching({ queryKey: PAIR })).toBe(3);
    expect(toggle()).toEqual({ pressed: false, held: null });
    // The press asks git itself, and never waits for the refresh under way.
    tipIs(1);
    vi.mocked(gitBranchAheadCount).mockResolvedValue(0);
    await userEvent.click(await readyApprove());
    await waitFor(() =>
      expect(storedApproval()).toEqual({
        approved: true,
        approvedCommit: commit(1).hash,
      }),
    );
  });

  const NOT_OPEN =
    "This pull request is no longer open, so it wasn't approved.";

  it.each<[string, Partial<LocalPr>]>([
    ["closed", { status: "closed" }],
    ["merged", { status: "merged", mergedAt: "2026-01-02T00:00:00Z" }],
    ["closed and moved", { status: "closed", base: "stable" }],
  ])(
    "an approval over a record another window %s stores nothing and says why",
    async (_name, over) => {
      await open();
      const approve = await readyApprove();
      const stored = makePr(over);
      records = [stored];
      await userEvent.click(approve);
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message: NOT_OPEN }),
      );
      expect(records[0]).toBe(stored);
    },
  );

  it.each([
    ["a paused merge", PAUSED],
    ["an unfinished resolution", UNFINISHED],
  ])(
    "an approval over a record another window gave %s is stored",
    async (_name, over) => {
      await open();
      const approve = await readyApprove();
      records = [makePr(over)];
      await userEvent.click(approve);
      await waitFor(() =>
        expect(storedApproval()).toEqual({
          approved: true,
          approvedCommit: HEAD_TIP,
        }),
      );
      await settle();
      expect(records[0]).toMatchObject(over);
      expect(toastError).not.toHaveBeenCalled();
    },
  );

  it("a withdrawal over a record another window closed still clears", async () => {
    await open({ approved: true });
    records = [makePr({ approved: true, status: "closed" })];
    await userEvent.click(
      within(footer()).getByRole("button", { name: "Approved" }),
    );
    await waitFor(() => expect(records[0].approved).toBe(false));
    await settle();
    expect(records[0].status).toBe("closed");
    expect(toastError).not.toHaveBeenCalled();
  });

  describe("pressing Approve over an empty list", () => {
    const LIST_CHANGED =
      "This pull request's commits changed meanwhile, so it wasn't approved. Check them, then approve.";
    const AWAY =
      "You switched repositories before the approval was saved — feature wasn't approved";
    const press = () =>
      userEvent.click(
        within(footer()).getByRole("button", { name: "Approve" }),
      );

    /** The page over an empty list whose commit the base held, pressed once; the
     *  press's own question is left open. */
    async function pressed() {
      tipIs(1);
      const view = await open();
      const answer = deferred<number>();
      vi.mocked(gitBranchAheadCount).mockReturnValueOnce(answer.promise);
      const asked = counted().length;
      await press();
      await settle();
      expect(counted().slice(asked)).toEqual([byId(1)]);
      expect(toggle()).toEqual({ pressed: false, held: "Saving…" });
      return { ...view, answer };
    }

    it("stores nothing once the base lost the commit, though the page's own refresh still runs, and lists it", async () => {
      tipIs(1);
      const { client } = await open();
      // Refreshes that began before the base moved back.
      const oldList = deferred<BranchComparison>();
      const oldCount = deferred<number>();
      vi.mocked(gitCompareBranches).mockReturnValueOnce(oldList.promise);
      vi.mocked(gitBranchAheadCount).mockReturnValueOnce(oldCount.promise);
      await branchMoved(client);
      await settle();
      expect(client.isFetching({ queryKey: PAIR })).toBe(2);
      vi.mocked(gitBranchAheadCount).mockResolvedValue(1);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      await press();
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message: LIST_CHANGED }),
      );
      expect(updateLocalPr).not.toHaveBeenCalled();
      await act(async () => {
        oldList.resolve(listing());
        oldCount.resolve(0);
      });
      await settle();
      expect(toggle()).toEqual({ pressed: false, held: null });
      await userEvent.click(screen.getByRole("button", { name: /^Commits/ }));
      expect(screen.getByText("commit 1")).toBeInTheDocument();
      // The commit has been shown, so the next press approves it and asks nothing.
      const asked = counted().length;
      await press();
      await waitFor(() =>
        expect(storedApproval()).toEqual({
          approved: true,
          approvedCommit: commit(1).hash,
        }),
      );
      expect(counted()).toHaveLength(asked);
    });

    it("a count that can't be read shows its own error, stores nothing and is asked again by the page", async () => {
      const { answer } = await pressed();
      const busy = new Error("busy");
      const asked = counted().length;
      await act(async () => answer.reject(busy));
      await settle();
      expect(vi.mocked(toastError).mock.calls).toEqual([[busy]]);
      expect(updateLocalPr).not.toHaveBeenCalled();
      expect(counted()).toHaveLength(asked + 1);
      expect(toggle()).toEqual({ pressed: false, held: null });
    });

    it("a second press while git is asked does nothing", async () => {
      const { answer } = await pressed();
      const asked = counted().length;
      await press();
      await settle();
      expect(counted()).toHaveLength(asked);
      await act(async () => answer.resolve(0));
      await waitFor(() => expect(records[0].approved).toBe(true));
      expect(updateLocalPr).toHaveBeenCalledTimes(1);
      expect(storedApproval().approvedCommit).toBe(commit(1).hash);
    });

    /** {@link pressed}, then the view left and opened again before git answers. */
    async function pressedAndLeft() {
      const view = await pressed();
      records = [...records, makePr({ id: "b", title: "PR B", head: "other" })];
      await act(() =>
        view.client.invalidateQueries({ queryKey: localPrKey(REPO) }),
      );
      view.remount();
      await screen.findByRole("heading", { name: /PR A/ });
      await settle();
      expect(toggle()).toEqual({ pressed: false, held: "Saving…" });
      return view;
    }

    it("the view left and opened again keeps Approve held, and one press lands once", async () => {
      const { answer } = await pressedAndLeft();
      const asked = counted().length;
      await press();
      await settle();
      expect(counted()).toHaveLength(asked);
      expect(updateLocalPr).not.toHaveBeenCalled();
      await act(async () => answer.resolve(0));
      await waitFor(() => expect(records[0].approved).toBe(true));
      await settle();
      expect(updateLocalPr).toHaveBeenCalledTimes(1);
      expect(toggle()).toEqual({ pressed: true, held: null });
      expect(toastError).not.toHaveBeenCalled();
    });

    it("another pull request is approved while the first one's question is open", async () => {
      const { answer, showPr } = await pressedAndLeft();
      showPr("b");
      await screen.findByRole("heading", { name: /PR B/ });
      await userEvent.click(await readyApprove());
      await waitFor(() => expect(records[1].approved).toBe(true));
      expect(records[0].approved).toBe(false);
      showPr("a");
      await screen.findByRole("heading", { name: /PR A/ });
      await settle();
      expect(toggle()).toEqual({ pressed: false, held: "Saving…" });
      await act(async () => answer.resolve(0));
      await waitFor(() => expect(records[0].approved).toBe(true));
    });

    type Answer = ReturnType<typeof deferred<number>>;
    it.each<[string, (answer: Answer) => void, string]>([
      ["a refusal", (answer) => answer.resolve(1), LIST_CHANGED],
      ["a failed count", (answer) => answer.reject(new Error("busy")), "busy"],
    ])(
      "%s after the view was left is said once and frees the button",
      async (_name, end, message) => {
        const { answer } = await pressedAndLeft();
        await act(async () => end(answer));
        await waitFor(() =>
          expect(toggle()).toEqual({ pressed: false, held: null }),
        );
        await settle();
        expect(vi.mocked(toastError).mock.calls).toEqual([
          [expect.objectContaining({ message })],
        ]);
        expect(updateLocalPr).not.toHaveBeenCalled();
        await press();
        await waitFor(() => expect(records[0].approved).toBe(true));
      },
    );

    it("another pull request opened while git is asked leaves the approval with its own", async () => {
      const { answer, showPr } = await pressed();
      const other = makePr({ id: "b", title: "PR B", head: "other" });
      records = [...records, other];
      showPr("b");
      await settle();
      await act(async () => answer.resolve(0));
      await waitFor(() => expect(records[0].approved).toBe(true));
      expect(storedApproval().approvedCommit).toBe(commit(1).hash);
      expect(records[1]).toBe(other);
      expect(toastError).not.toHaveBeenCalled();
    });

    it("the same is refused when the base lost the commit", async () => {
      const { answer, showPr } = await pressed();
      showPr("b");
      await settle();
      await act(async () => answer.resolve(1));
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(updateLocalPr).not.toHaveBeenCalled();
    });

    it("a refusal for a pull request no longer shown reads nothing of it until it is back", async () => {
      const { client, answer, showPr } = await pressed();
      /** The reads of the departed pair: its list, its tip and its prediction. */
      const ofPair = () => [
        vi
          .mocked(gitCompareBranches)
          .mock.calls.filter(([, , head]) => head === "feature").length,
        headReads(),
        vi
          .mocked(gitConflictPreview)
          .mock.calls.filter(([, , head]) => head === "feature").length,
      ];
      // A refresh that began before the base moved back and outlasts the visit.
      const old = deferred<BranchComparison>();
      vi.mocked(gitCompareBranches).mockReturnValueOnce(old.promise);
      await act(async () => {
        void client.invalidateQueries({ queryKey: PAIR, exact: true });
      });
      records = [...records, makePr({ id: "b", title: "PR B", head: "other" })];
      await act(() => client.invalidateQueries({ queryKey: localPrKey(REPO) }));
      showPr("b");
      await screen.findByRole("heading", { name: /PR B/ });
      await settle();
      const left = ofPair();
      await act(async () => answer.resolve(1));
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      await settle();
      expect(ofPair()).toEqual(left);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      showPr("a");
      await screen.findByRole("heading", { name: /PR A/ });
      await act(async () => old.resolve(listing()));
      await settle();
      expect(ofPair()).toEqual(left.map((n) => n + 1));
      await userEvent.click(screen.getByRole("button", { name: /^Commits/ }));
      expect(screen.getByText("commit 1")).toBeInTheDocument();
    });

    it.each<[string, string, () => void]>([
      [
        "left",
        `${AWAY} in repo.`,
        () => useUiStore.setState({ repoPath: "C:/other" }),
      ],
      [
        "left and opened again",
        `${AWAY}.`,
        () => {
          const { repoVisit } = useUiStore.getState();
          useUiStore.setState({
            repoPath: "C:/other",
            repoVisit: repoVisit + 1,
          });
          useUiStore.setState({ repoPath: REPO, repoVisit: repoVisit + 2 });
        },
      ],
    ])(
      "a repository that was %s while git is asked stores nothing and says so",
      async (_name, notice, leave) => {
        const { answer } = await pressed();
        act(leave);
        await act(async () => answer.resolve(0));
        await waitFor(() =>
          expect(vi.mocked(toast.info).mock.calls).toEqual([[notice]]),
        );
        await settle();
        expect(updateLocalPr).not.toHaveBeenCalled();
        expect(toastError).not.toHaveBeenCalled();
      },
    );

    it("a pull request another window closed while git is asked keeps its close and takes no approval", async () => {
      const { answer } = await pressed();
      // Close and Merge here wait for the approval, like for every write of the record.
      for (const name of ["Close", "Merge"])
        expect(heldBy(screen.getByRole("button", { name }))).toBe("Saving…");
      const closed = makePr({ status: "closed" });
      records = [closed];
      await act(async () => answer.resolve(0));
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(toastError).toHaveBeenCalledWith(
        expect.objectContaining({ message: NOT_OPEN }),
      );
      expect(records[0]).toBe(closed);
      expect(closed.approved).toBe(false);
    });

    it("a withdrawal over an empty list asks git nothing", async () => {
      tipIs(1);
      await open({ approved: true, approvedCommit: commit(1).hash });
      const asked = counted().length;
      await userEvent.click(
        within(footer()).getByRole("button", { name: "Approved" }),
      );
      await waitFor(() => expect(records[0].approved).toBe(false));
      expect(counted()).toHaveLength(asked);
    });
  });

  describe("the re-read with the Files tab open", () => {
    const FILE = { path: "a.txt", added: 1, deleted: 0, isBinary: false };
    const reads = () =>
      [
        gitBranchDiffFiles,
        gitBranchFileDiff,
        gitMergeBase,
        gitConflictPreview,
      ].map((read) => vi.mocked(read as () => unknown).mock.calls.length);

    beforeEach(() => {
      vi.mocked(gitBranchDiffFiles).mockResolvedValue([FILE]);
      vi.mocked(gitBranchFileDiff).mockResolvedValue({
        filePath: FILE.path,
        isBinary: false,
        isTruncated: false,
        text: "",
      });
      vi.mocked(gitMergeBase).mockResolvedValue({
        mergeBase: BASE_TIP,
        compareRev: "refs/heads/feature",
      });
    });
    afterEach(() => {
      vi.mocked(gitBranchDiffFiles).mockResolvedValue([]);
      vi.mocked(gitMergeBase).mockImplementation(never);
      vi.mocked(gitFileBase64).mockResolvedValue(null);
    });

    /** Why the footer's Approve is held: this tab has no composer with another. */
    const held = () =>
      heldBy(within(footer()).getByRole("button", { name: "Approve" }));

    async function onFiles() {
      await open();
      await userEvent.click(screen.getByRole("button", { name: /^Files/ }));
      await waitFor(() => expect(gitBranchFileDiff).toHaveBeenCalled());
      await settle();
      return reads();
    }

    it.each([
      ["the tip", { tip: 1, list: [2, 1] }],
      ["the list", { tip: 2, list: [1] }],
    ])(
      "reads the files, the open diff, the merge base and the prediction again once %s shows the new commit",
      async (_name, { tip, list }) => {
        fakeRereads();
        tipIs(tip);
        vi.mocked(gitCompareBranches).mockResolvedValue(listing(...list));
        const before = await onFiles();
        expect(held()).toBe(CHECKING);
        tipIs(2);
        vi.mocked(gitCompareBranches).mockResolvedValue(listing(2, 1));
        await nextReread();
        expect(held()).toBeNull();
        expect(reads()).toEqual(before.map((n) => n + 1));
        await nextReread();
        expect(reads()).toEqual(before.map((n) => n + 1));
      },
    );

    it("reads them again when a refused press finds the empty list filled under the same tip", async () => {
      tipIs(1);
      vi.mocked(gitBranchDiffFiles).mockResolvedValue([]);
      await open();
      await userEvent.click(screen.getByRole("button", { name: /^Files/ }));
      await settle();
      const before = reads();
      // An empty pair has no file to read.
      expect(before[1]).toBe(0);
      expect(held()).toBeNull();
      vi.mocked(gitBranchDiffFiles).mockResolvedValue([FILE]);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      vi.mocked(gitBranchAheadCount).mockResolvedValue(1);
      await userEvent.click(
        within(footer()).getByRole("button", { name: "Approve" }),
      );
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(updateLocalPr).not.toHaveBeenCalled();
      await waitFor(() => expect(reads()).toEqual(before.map((n) => n + 1)));
      await settle();
      expect(reads()).toEqual(before.map((n) => n + 1));
    });

    it("starts no run over one a slow list still holds, and the next one once it is over", async () => {
      fakeRereads();
      tipIs(2);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      const before = await onFiles();
      const tips = headReads();
      const lists = vi.mocked(gitCompareBranches).mock.calls.length;
      const slow = deferred<BranchComparison>();
      vi.mocked(gitCompareBranches).mockReturnValueOnce(slow.promise);
      for (let i = 0; i < 3; i++) await nextReread();
      expect(headReads()).toBe(tips + 1);
      expect(reads()).toEqual(before);
      // Every start counts, one that the next cancels included.
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(3, 2, 1));
      await act(async () => slow.resolve(listing(3, 2, 1)));
      await settle();
      expect(reads()).toEqual(before.map((n) => n + 1));
      // The list and the tip still disagree.
      await nextReread();
      expect(gitCompareBranches).toHaveBeenCalledTimes(lists + 2);
      expect(headReads()).toBe(tips + 2);
      expect(reads()).toEqual(before.map((n) => n + 1));
    });

    it("starts one run and one round of diff reads when the tip answers at once and the list takes longer than two ticks", async () => {
      fakeRereads();
      tipIs(2);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      const before = await onFiles();
      const tips = headReads();
      const slow = deferred<BranchComparison>();
      vi.mocked(gitCompareBranches).mockReturnValue(slow.promise);
      tipIs(3);
      for (let i = 0; i < 3; i++) await nextReread();
      expect(headReads()).toBe(tips + 1);
      expect(reads()).toEqual(before);
      await act(async () => slow.resolve(listing(3, 2, 1)));
      await settle();
      expect(held()).toBeNull();
      expect(reads()).toEqual(before.map((n) => n + 1));
    });

    it("a run for one pair neither holds nor frees another pair's", async () => {
      fakeRereads();
      vi.mocked(gitLocalPrHeadTip).mockResolvedValue(commit(2).hash);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      const slowA = deferred<BranchComparison>();
      const slowB = deferred<BranchComparison>();
      records = [makePr(), makePr({ id: "b", title: "PR B", head: "other" })];
      const { showPr } = renderView();
      await screen.findByRole("heading", { name: /PR A/ });
      await settle();
      vi.mocked(gitCompareBranches).mockReturnValueOnce(slowA.promise);
      await nextReread();
      showPr("b");
      await screen.findByRole("heading", { name: /PR B/ });
      await settle();
      const tipsOfB = () =>
        vi
          .mocked(gitLocalPrHeadTip)
          .mock.calls.filter(([, branch]) => branch === "other").length;
      const tips = tipsOfB();
      vi.mocked(gitCompareBranches).mockReturnValueOnce(slowB.promise);
      await nextReread();
      expect(tipsOfB()).toBe(tips + 1);
      await act(async () => slowA.resolve(listing(1)));
      await nextReread();
      expect(tipsOfB()).toBe(tips + 1);
      await act(async () => slowB.resolve(listing(1)));
      await nextReread();
      expect(tipsOfB()).toBe(tips + 2);
    });

    it.each([
      ["file list", 0, gitBranchDiffFiles],
      ["open diff", 1, gitBranchFileDiff],
      ["merge base", 2, gitMergeBase],
      ["prediction", 3, gitConflictPreview],
    ] as const)(
      "drops a first read of the %s that began before the move, with no error on the way",
      async (name, at, read) => {
        fakeRereads();
        tipIs(2);
        vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
        const old = deferred<unknown>();
        const next = deferred<unknown>();
        const once = vi.mocked(read as () => Promise<unknown>);
        const answer = await once.getMockImplementation()?.();
        once.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
        const { client } = await open();
        await userEvent.click(screen.getByRole("button", { name: /^Files/ }));
        await settle();
        const before = reads()[at];
        // The rail is folded in jsdom, so the header's count stands for the list.
        const listed = () => screen.queryByText("1 file");
        const statuses = () =>
          client
            .getQueryCache()
            .findAll({ queryKey: ["repo", REPO] })
            .map((q) => q.state.status);
        vi.mocked(gitCompareBranches).mockResolvedValue(listing(2, 1));
        await nextReread();
        expect(reads()[at]).toBe(before + 1);
        // The dropped read left its place as it was before any answer.
        expect(statuses()).not.toContain("error");
        expect(screen.queryByText(/Couldn't|No changed files/)).toBeNull();
        expect(listed() === null).toBe(name === "file list");
        await act(async () => old.resolve({ stale: true }));
        await settle();
        await act(async () => next.resolve(answer));
        await settle();
        expect(
          JSON.stringify(client.getQueriesData({ queryKey: ["repo", REPO] })),
        ).not.toContain("stale");
        expect(statuses()).not.toContain("error");
        expect(listed()).not.toBeNull();
        expect(toastError).not.toHaveBeenCalled();
      },
    );

    it("whoever waits for a dropped read gets the new answer", async () => {
      fakeRereads();
      tipIs(2);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      const { client } = await open();
      const old = deferred<MergePreview>();
      const next = deferred<MergePreview>();
      vi.mocked(gitConflictPreview)
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(next.promise);
      const waited = vi.fn();
      act(() => {
        void client
          .refetchQueries({ queryKey: conflictPreviewKey(REPO) })
          .then(waited);
      });
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(2, 1));
      await nextReread();
      expect(gitConflictPreview).toHaveBeenCalledTimes(3);
      expect(waited).not.toHaveBeenCalled();
      await act(async () => next.resolve(preview("clean")));
      await waitFor(() => expect(waited).toHaveBeenCalledTimes(1));
    });

    it("reads them once when the first answers come after both reads had failed", async () => {
      fakeRereads();
      vi.mocked(gitLocalPrHeadTip).mockRejectedValue(new Error("busy"));
      vi.mocked(gitCompareBranches).mockRejectedValue(new Error("busy"));
      const before = await onFiles();
      await nextReread();
      expect(reads()).toEqual(before);
      tipIs(1);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      await nextReread();
      expect(held()).toBeNull();
      expect(reads()).toEqual(before.map((n) => n + 1));
      await nextReread();
      expect(reads()).toEqual(before.map((n) => n + 1));
    });

    it("reads them again when the list empties under the same tip", async () => {
      fakeRereads();
      tipIs(2);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      const before = await onFiles();
      vi.mocked(gitCompareBranches).mockResolvedValue(listing());
      await nextReread();
      await waitFor(() => expect(held()).toBeNull());
      expect(reads()).toEqual(before.map((n) => n + 1));
    });

    it("fills the open diff from the file at the new commit", async () => {
      stubCanvas();
      fakeRereads();
      tipIs(1);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(2, 1));
      const adding = (line: string) => ({
        filePath: FILE.path,
        isBinary: false,
        isTruncated: false,
        text: [
          "diff --git a/a.txt b/a.txt",
          "index 1111111..2222222 100644",
          "--- a/a.txt",
          "+++ b/a.txt",
          "@@ -1 +1,2 @@",
          " base",
          `+${line}`,
          "",
        ].join("\n"),
      });
      const texts: Record<string, string> = {
        [BASE_TIP]: "base\n",
        "refs/heads/feature": "base\nfirst\n",
      };
      vi.mocked(gitFileBase64).mockImplementation(async (_repo, rev) => ({
        base64: btoa(texts[rev ?? ""]),
        mime: null,
        tooLarge: false,
        size: texts[rev ?? ""].length,
      }));
      vi.mocked(gitBranchFileDiff).mockResolvedValue(adding("first"));
      await onFiles();
      const readsOfHead = () =>
        vi
          .mocked(gitFileBase64)
          .mock.calls.filter(([, rev]) => rev === "refs/heads/feature").length;
      const drawn = () =>
        document.querySelector(".diff-tailwindcss-wrapper")?.textContent;
      // The diff's chunk loads on first use.
      const cold = { timeout: 15_000 };
      await waitFor(() => expect(drawn()).toContain("first"), cold);
      const before = readsOfHead();
      tipIs(2);
      texts["refs/heads/feature"] = "base\nsecond\n";
      vi.mocked(gitBranchFileDiff).mockResolvedValue(adding("second"));
      await nextReread();
      await waitFor(() => expect(drawn()).toContain("second"), cold);
      expect(drawn()).not.toContain("first");
      expect(readsOfHead()).toBe(before + 1);
    }, 40_000);

    it("reads none of them again while the head stands still", async () => {
      fakeRereads();
      tipIs(2);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      const before = await onFiles();
      const lists = vi.mocked(gitCompareBranches).mock.calls.length;
      await nextReread();
      expect(gitCompareBranches).toHaveBeenCalledTimes(lists + 1);
      expect(reads()).toEqual(before);
    });

    it.each([
      ["with commits", [1]],
      ["empty", []],
    ])(
      "reads none of them again when a failed tip read comes back over a list that is %s",
      async (_name, list) => {
        fakeRereads();
        vi.mocked(gitLocalPrHeadTip).mockRejectedValue(new Error("busy"));
        vi.mocked(gitCompareBranches).mockResolvedValue(listing(...list));
        const before = await onFiles();
        expect(held()).toBe(TIP_FAILED);
        tipIs(1);
        await nextReread();
        await waitFor(() => expect(held()).toBeNull());
        expect(reads()).toEqual(before);
      },
    );
  });

  it("an empty list over a tip that holds one more commit holds Approve until a re-read lists it", async () => {
    fakeRereads();
    const user = userEvent.setup();
    tipIs(1);
    vi.mocked(gitBranchAheadCount).mockResolvedValue(1);
    vi.mocked(gitCompareBranches)
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(listing())
      .mockResolvedValue(listing(1));
    await open();
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
    await user.click(within(footer()).getByRole("button", { name: "Approve" }));
    expect(updateLocalPr).not.toHaveBeenCalled();
    await nextReread();
    // The list is still empty: all three were read again, and it is still held.
    expect(gitCompareBranches).toHaveBeenCalledTimes(2);
    expect(headReads()).toBe(2);
    expect(counted()).toEqual([byId(1), byId(1)]);
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
    await nextReread();
    expect(toggle()).toEqual({ pressed: false, held: null });
    await user.click(screen.getByRole("button", { name: /^Commits/ }));
    expect(screen.getByText("commit 1")).toBeInTheDocument();
    await nextReread();
    expect(gitCompareBranches).toHaveBeenCalledTimes(3);
    await user.click(await readyApprove());
    await waitFor(() =>
      expect(storedApproval()).toEqual({
        approved: true,
        approvedCommit: commit(1).hash,
      }),
    );
  });

  it("a base named like a tag's full ref is checked as the branch it is", async () => {
    tipIs(1);
    // The tag `x` holds the tip, the branch `refs/tags/x` doesn't; a list spelled by
    // the bare name reads the tag's and is empty.
    vi.mocked(gitBranchAheadCount).mockImplementation(async (_repo, base) =>
      base === byId(1)[0] ? 1 : 0,
    );
    await open({ base: "refs/tags/x" });
    expect(gitLocalPrHeadTip).toHaveBeenCalledWith(REPO, "refs/tags/x");
    expect(counted()).toEqual([byId(1)]);
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
  });

  it.each<[string, string | null]>([
    // Git reads `refs/heads/main` as the branch that has that whole name, and counts zero.
    ["is missing", null],
    ["answers no full id", "bbbbbbb"],
  ])(
    "a base branch that %s fails an empty list's check instead of being counted by name",
    async (_name, answer) => {
      vi.mocked(gitLocalPrHeadTip).mockImplementation(async (_repo, branch) =>
        branch === "feature" ? commit(1).hash : answer,
      );
      await open();
      expect(gitLocalPrHeadTip).toHaveBeenCalledWith(REPO, "main");
      expect(gitBranchAheadCount).not.toHaveBeenCalled();
      expect(toggle()).toEqual({
        pressed: false,
        held: "Couldn't compare feature with main, so approving has to wait.",
      });
    },
  );

  it("an empty list that hides a commit keeps Merge held through a failed refresh", async () => {
    tipIs(1);
    vi.mocked(gitBranchAheadCount).mockResolvedValue(1);
    const { client } = await open({
      approved: true,
      approvedCommit: commit(1).hash,
    });
    expect(heldBy(merge())).toBe(CHECKING);
    vi.mocked(gitCompareBranches).mockRejectedValue(new Error("busy"));
    await branchMoved(client);
    await settle();
    expect(heldBy(merge())).toBe(CHECKING);
    vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
    await branchMoved(client);
    await settle();
    expect(heldBy(merge())).toBeNull();
  });

  it("the same list says that it failed on Approve, not that it is checking", async () => {
    tipIs(1);
    vi.mocked(gitBranchAheadCount).mockResolvedValue(1);
    const { client } = await open();
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
    vi.mocked(gitCompareBranches).mockRejectedValue(new Error("busy"));
    await branchMoved(client);
    await settle();
    expect(toggle()).toEqual({ pressed: false, held: LIST_FAILED });
  });

  it.each<[string, () => Promise<number>]>([
    ["zero", async () => 0],
    ["unread", never],
    ["failed", () => Promise.reject(new Error("busy"))],
  ])(
    "an empty list that fails to refresh over a count that is %s leaves Merge open",
    async (_name, count) => {
      tipIs(1);
      vi.mocked(gitBranchAheadCount).mockImplementation(count);
      const { client } = await open({
        approved: true,
        approvedCommit: commit(1).hash,
      });
      vi.mocked(gitCompareBranches).mockRejectedValue(new Error("busy"));
      await branchMoved(client);
      await settle();
      expect(heldBy(merge())).toBeNull();
    },
  );

  it("an empty list whose check hasn't answered holds Approve as checking and re-reads nothing", async () => {
    fakeRereads();
    vi.mocked(gitBranchAheadCount).mockImplementation(never);
    await open();
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
    await nextReread();
    expect(gitCompareBranches).toHaveBeenCalledTimes(1);
    expect(gitBranchAheadCount).toHaveBeenCalledTimes(1);
  });

  it("an empty list whose check failed holds Approve like a failed list and recovers by itself", async () => {
    fakeRereads();
    const second = deferred<number>();
    vi.mocked(gitBranchAheadCount)
      .mockRejectedValueOnce(new Error("busy"))
      .mockReturnValueOnce(second.promise);
    await open();
    expect(toggle()).toEqual({ pressed: false, held: LIST_FAILED });
    await nextReread();
    expect(gitBranchAheadCount).toHaveBeenCalledTimes(2);
    expect(toggle()).toEqual({ pressed: false, held: LIST_FAILED });
    await act(async () => second.resolve(0));
    await settle();
    expect(toggle()).toEqual({ pressed: false, held: null });
    await nextReread();
    expect(gitBranchAheadCount).toHaveBeenCalledTimes(2);
  });

  it("a tip that moves while an empty list's check runs is checked by its own id", async () => {
    const checks = [1, 2].map((i) => ({ i, answer: deferred<number>() }));
    vi.mocked(gitBranchAheadCount).mockImplementation((_repo, _base, rev) => {
      const at = checks.find(({ i }) => rev.startsWith(commit(i).hash));
      return at?.answer.promise ?? Promise.reject(new Error(`asked ${rev}`));
    });
    tipIs(1);
    const { client } = await open();
    tipIs(2);
    await branchMoved(client);
    await settle();
    // The older tip is in the base; the list is as empty as it was for that one.
    await act(async () => checks[0].answer.resolve(0));
    await settle();
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
    expect(counted().at(-1)).toEqual(byId(2));
    await act(async () => checks[1].answer.resolve(0));
    await userEvent.click(await readyApprove());
    await waitFor(() =>
      expect(storedApproval()).toEqual({
        approved: true,
        approvedCommit: commit(2).hash,
      }),
    );
  });

  it("a tip the branch comes back to is checked again", async () => {
    tipIs(1);
    const { client } = await open();
    tipIs(2);
    await branchMoved(client);
    await settle();
    // The base no longer holds the first commit when the branch is back on it.
    vi.mocked(gitBranchAheadCount).mockImplementation(never);
    tipIs(1);
    await branchMoved(client);
    await settle();
    expect(counted().at(-1)).toEqual(byId(1));
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
  });

  it("a check the branch left while it ran answers no later visit", async () => {
    const abandoned = deferred<number>();
    tipIs(1);
    vi.mocked(gitBranchAheadCount).mockReturnValueOnce(abandoned.promise);
    const { client } = await open();
    tipIs(2);
    await branchMoved(client);
    await settle();
    expect(counted()).toEqual([byId(1), byId(2)]);
    // Back on the first commit, over a base that was reset meanwhile.
    const now = deferred<number>();
    vi.mocked(gitBranchAheadCount).mockReturnValue(now.promise);
    tipIs(1);
    await branchMoved(client);
    await settle();
    expect(counted().at(-1)).toEqual(byId(1));
    await act(async () => abandoned.resolve(0));
    await settle();
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
    await act(async () => now.resolve(1));
    await settle();
    expect(toggle()).toEqual({ pressed: false, held: CHECKING });
  });

  it.each<[string, Partial<LocalPr>, () => void]>([
    [
      "Merge as checking over a current approval",
      { approved: true, approvedCommit: commit(2).hash },
      () => {
        expect(heldBy(merge())).toBe(CHECKING);
        expect(toggle()).toEqual({ pressed: true, held: null });
      },
    ],
    [
      "Approve as a failed list does",
      {},
      () => expect(toggle()).toEqual({ pressed: false, held: LIST_FAILED }),
    ],
  ])(
    "a list that ends elsewhere and then fails to refresh holds %s",
    async (_name, over, holds) => {
      tipIs(2);
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
      const { client } = await open({
        approvedCommit: undefined,
        ...over,
      });
      vi.mocked(gitCompareBranches).mockRejectedValue(new Error("busy"));
      await branchMoved(client);
      await settle();
      holds();
      vi.mocked(gitCompareBranches).mockResolvedValue(listing(2, 1));
      await branchMoved(client);
      await settle();
      if (over.approved) expect(heldBy(merge())).toBeNull();
      else expect(toggle()).toEqual({ pressed: false, held: null });
    },
  );

  it("a list at the approved commit that fails to refresh leaves Merge open", async () => {
    tipIs(1);
    vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
    const { client } = await open({
      approved: true,
      approvedCommit: commit(1).hash,
    });
    vi.mocked(gitCompareBranches).mockRejectedValue(new Error("busy"));
    await branchMoved(client);
    await settle();
    expect(heldBy(merge())).toBeNull();
  });

  it("a current approval holds Merge as checking while an empty list hides its commit", async () => {
    fakeRereads();
    tipIs(1);
    vi.mocked(gitBranchAheadCount).mockResolvedValue(1);
    vi.mocked(gitCompareBranches)
      .mockResolvedValueOnce(listing())
      .mockResolvedValue(listing(1));
    await open({ approved: true, approvedCommit: commit(1).hash });
    expect(heldBy(merge())).toBe(CHECKING);
    expect(toggle()).toEqual({ pressed: true, held: null });
    expect(badge()).toBeInTheDocument();
    expect(lines()).toEqual([]);
    await nextReread();
    expect(heldBy(merge())).toBeNull();
  });

  it("a pull request whose head is its base compares nothing and can still be approved", async () => {
    await open({ base: "feature" });
    expect(gitCompareBranches).not.toHaveBeenCalled();
    expect(gitBranchAheadCount).not.toHaveBeenCalled();
    expect(toggle()).toEqual({ pressed: false, held: null });
  });

  it("pressing Approve records the commit shown without another tip read", async () => {
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(commit(1).hash);
    vi.mocked(gitCompareBranches).mockResolvedValue(listing(1));
    await open({ approved: true, approvedCommit: OLD });
    // The branch moves unseen: a read at the press would name this commit.
    vi.mocked(gitLocalPrHeadTip).mockResolvedValue(commit(2).hash);
    const reads = vi.mocked(gitLocalPrHeadTip).mock.calls.length;
    await userEvent.click(await readyApprove());
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    await settle();
    expect(storedApproval()).toEqual({
      approved: true,
      approvedCommit: commit(1).hash,
    });
    expect(gitLocalPrHeadTip).toHaveBeenCalledTimes(reads);
    expect(toggle()).toEqual({ pressed: true, held: null });
    expect(heldBy(merge())).toBeNull();
    expect(lines()).toEqual([]);
  });

  describe("over a record whose branches changed on disk", () => {
    const MOVED =
      "This pull request's branches changed meanwhile, so it wasn't approved. Check them, then approve.";
    const moves: [string, Partial<LocalPr>][] = [
      ["base", { base: "stable" }],
      ["head", { head: "feature-2" }],
    ];

    it.each(moves)(
      "an approval against the old %s stores nothing, and holds until the page shows the new one",
      async (_name, over) => {
        await open();
        const approve = await readyApprove();
        // Another window writes the record; this page still shows the old one.
        const stored = { ...makePr(), ...over };
        const before = JSON.stringify(stored);
        records = [stored];
        const reread = deferred<LocalPr[]>();
        vi.mocked(listLocalPrs).mockReturnValueOnce(reread.promise);
        await userEvent.click(approve);
        await settle();
        expect(toggle()).toEqual({ pressed: false, held: "Saving…" });
        await userEvent.click(
          within(footer()).getByRole("button", { name: "Approve" }),
        );
        expect(updateLocalPr).toHaveBeenCalledTimes(1);
        expect(toastError).not.toHaveBeenCalled();
        await act(async () => reread.resolve(records));
        await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
        expect(toastError).toHaveBeenCalledWith(
          expect.objectContaining({ message: MOVED }),
        );
        expect(records[0]).toBe(stored);
        expect(JSON.stringify(records[0])).toBe(before);
        // The next press approves what the page compared for the new branches.
        await userEvent.click(await readyApprove());
        await waitFor(() =>
          expect(storedApproval()).toEqual({
            approved: true,
            approvedCommit: HEAD_TIP,
          }),
        );
        expect(gitCompareBranches).toHaveBeenLastCalledWith(
          REPO,
          stored.base,
          stored.head,
        );
        expect(toastError).toHaveBeenCalledTimes(1);
      },
    );

    it.each(moves)(
      "a withdrawal against the old %s still clears",
      async (_name, over) => {
        await open({ approved: true });
        records = [makePr({ approved: true, ...over })];
        await userEvent.click(
          within(footer()).getByRole("button", { name: "Approved" }),
        );
        await waitFor(() =>
          expect(storedApproval()).toEqual({
            approved: false,
            approvedCommit: undefined,
          }),
        );
        await settle();
        expect(records[0]).toMatchObject(over);
        expect(toastError).not.toHaveBeenCalled();
      },
    );

    it("an approval over unchanged branches keeps what another window wrote", async () => {
      await open();
      const approve = await readyApprove();
      records = [makePr({ title: "Renamed" })];
      await userEvent.click(approve);
      await waitFor(() =>
        expect(storedApproval()).toEqual({
          approved: true,
          approvedCommit: HEAD_TIP,
        }),
      );
      await settle();
      expect(records[0].title).toBe("Renamed");
      expect(toastError).not.toHaveBeenCalled();
    });
  });

  it("while a new approval saves, the line gives way to the saving reason and returns if it fails", async () => {
    const write = deferred<LocalPr>();
    vi.mocked(updateLocalPr).mockReturnValueOnce(write.promise);
    await open({ approved: true, approvedCommit: OLD });
    expect(lines()).toEqual([CHANGED]);
    await userEvent.click(await readyApprove());
    await waitFor(() => expect(heldBy(merge())).toBe("Saving…"));
    expect(lines()).toEqual([]);
    expect(toggle()).toEqual({ pressed: false, held: "Saving…" });
    await act(async () => write.reject(new Error("store locked")));
    await waitFor(() => expect(lines()).toEqual([CHANGED]));
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it("withdrawing leaves no commit on the record", async () => {
    await open({ approved: true });
    await userEvent.click(
      within(footer()).getByRole("button", { name: "Approved" }),
    );
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(toggle()).toEqual({ pressed: false, held: null }),
    );
    expect(records[0].approved).toBe(false);
    expect(JSON.parse(JSON.stringify(records[0]))).not.toHaveProperty(
      "approvedCommit",
    );
    expect(heldBy(merge())).toBe(NEEDS_APPROVAL);
  });

  it("an approval that lands after a switch stays with its pull request and its commit", async () => {
    const write = deferred<void>();
    const store = vi.mocked(updateLocalPr).getMockImplementation();
    vi.mocked(updateLocalPr).mockImplementationOnce(async (...args) => {
      await write.promise;
      return (store as typeof updateLocalPr)(...args);
    });
    vi.mocked(gitLocalPrHeadTip).mockImplementation(async (_repo, head) =>
      head === "feature" ? commit(1).hash : commit(2).hash,
    );
    vi.mocked(gitCompareBranches).mockImplementation(async (_r, _b, head) =>
      head === "feature" ? listing(1) : listing(2),
    );
    const other = makePr({ id: "b", title: "PR B", head: "other" });
    records = [makePr(), other];
    const view = renderView();
    await screen.findByRole("heading", { name: /PR A/ });
    await userEvent.click(await readyApprove());
    view.showPr("b");
    await screen.findByRole("heading", { name: /PR B/ });
    await readyApprove();
    await act(async () => write.resolve());
    await waitFor(() =>
      expect(storedApproval()).toEqual({
        approved: true,
        approvedCommit: commit(1).hash,
      }),
    );
    expect(records[1]).toBe(other);
    expect(toggle()).toEqual({ pressed: false, held: null });
  });

  it("the strip tells a changed approval to approve first, and a current one only to merge", async () => {
    vi.mocked(gitConflictPreview).mockResolvedValue(
      preview("conflict", ["src/a.ts"]),
    );
    // A promotion offers no Resolve, so its conflict line names the steps.
    const promotion = { base: "release", head: "main", approved: true };
    const changed = await open({ ...promotion, approvedCommit: OLD });
    await findStrip("Approve, then Merge to resolve the conflicts.");
    changed.unmount();
    await open(promotion);
    await findStrip("Merge to resolve the conflicts.");
    expect(strip()).not.toHaveTextContent("Approve");
  });
});

describe("LocalPrView Close and Reopen", () => {
  const cases = [
    {
      press: "Close",
      status: "open" as const,
      refusal: "This pull request was merged, so it can't be closed.",
    },
    {
      press: "Reopen",
      status: "closed" as const,
      refusal: "This pull request was merged, so it can't be reopened.",
    },
  ];

  let client: QueryClient;

  /** Opens a PR in `status` with a typed note, and presses its status button once
   *  `meanwhile` has changed the stored record behind the page. */
  async function pressWithNote(
    { press, status }: (typeof cases)[number],
    meanwhile: () => void,
  ) {
    records = [makePr({ status })];
    const user = userEvent.setup();
    client = renderView().client;
    const note = await screen.findByRole("textbox", { name: "Leave a note" });
    await user.type(note, "Done here");
    meanwhile();
    // The typed note rides the press, which the button's name says.
    await user.click(
      screen.getByRole("button", { name: new RegExp(`^${press}`) }),
    );
    await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
  }

  it.each(cases)(
    "$press over a record merged meanwhile says why, changes nothing and keeps the typed note",
    async (row) => {
      const merged = makePr({
        status: "merged",
        mergedAt: "2026-01-02T00:00:00Z",
      });
      await pressWithNote(row, () => {
        records = [merged];
      });
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(vi.mocked(toastError).mock.calls[0][0]).toMatchObject({
        message: row.refusal,
      });
      expect(records).toEqual([merged]);
      expect(records[0]).toBe(merged);
      // The page re-reads the list, so it now shows the merged record.
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: /^(Close|Reopen)/ })).toBe(
          null,
        ),
      );
      expect(screen.getByRole("textbox", { name: "Leave a note" })).toHaveValue(
        "Done here",
      );
    },
  );

  const HELD: [string, Partial<LocalPr>, string][] = [
    [
      "a paused merge",
      PAUSED,
      "This pull request has a paused merge, so it wasn't closed. Finish or abort it first.",
    ],
    [
      "an unfinished resolution",
      UNFINISHED,
      "This pull request has an unfinished conflict resolution, so it wasn't closed. Finish or discard it first.",
    ],
  ];

  it.each(HELD)(
    "Close over %s recorded meanwhile says why, changes nothing and keeps the typed note",
    async (_name, over, refusal) => {
      const stored = makePr(over);
      await pressWithNote(cases[0], () => {
        records = [stored];
      });
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(vi.mocked(toastError).mock.calls[0][0]).toMatchObject({
        message: refusal,
      });
      expect(records[0]).toBe(stored);
      // Once the resolution is done with, the note and the button are as they were.
      records = [makePr()];
      await act(() => client.invalidateQueries({ queryKey: localPrKey(REPO) }));
      const note = await screen.findByRole("textbox", { name: "Leave a note" });
      expect(note).toHaveValue("Done here");
      await userEvent.click(screen.getByRole("button", { name: /^Close/ }));
      await waitFor(() => expect(records[0].status).toBe("closed"));
      expect(toastError).toHaveBeenCalledTimes(1);
    },
  );

  it("a merged record that also holds a resolution keeps the merged refusal", async () => {
    records = [makePr()];
    await pressWithNote(cases[0], () => {
      records = [makePr({ status: "merged", ...PAUSED })];
    });
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toastError).mock.calls[0][0]).toMatchObject({
      message: cases[0].refusal,
    });
  });

  it.each<[string, Partial<LocalPr>]>([
    ["renamed", { head: "feature-2" }],
    ["closed", { status: "closed" }],
    ["closed with a resolution left on it", { status: "closed", ...PAUSED }],
  ])("Close over a record %s meanwhile still closes it", async (_n, over) => {
    await pressWithNote(cases[0], () => {
      records = [makePr(over)];
    });
    await waitFor(() =>
      expect(records[0].comments.map((c) => c.body)).toEqual(["Done here"]),
    );
    expect(records[0]).toMatchObject({ ...over, status: "closed" });
    expect(toastError).not.toHaveBeenCalled();
  });

  it("Reopen over a record with a resolution left on it still reopens it", async () => {
    await pressWithNote(cases[1], () => {
      records = [makePr({ status: "closed", ...UNFINISHED })];
    });
    await waitFor(() => expect(records[0].status).toBe("open"));
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each(cases)(
    "$press over an unchanged record stores the note and clears it",
    async (row) => {
      await pressWithNote(row, () => undefined);
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "Leave a note" }),
        ).toHaveValue(""),
      );
      expect(toastError).not.toHaveBeenCalled();
      expect(records[0].status).toBe(row.status === "open" ? "closed" : "open");
      expect(records[0].comments.map((c) => c.body)).toEqual(["Done here"]);
    },
  );

  it.each([
    ["over a first note", "Done here", ["Done here"]],
    ["over an empty box", "", []],
  ])(
    "what is typed %s while Close saves stays in the box",
    async (_name, first, stored) => {
      const user = userEvent.setup();
      renderView();
      const box = () => screen.getByRole("textbox", { name: "Leave a note" });
      await screen.findByRole("textbox", { name: "Leave a note" });
      if (first) await user.type(box(), first);
      const write = deferred<void>();
      const store = vi.mocked(updateLocalPr).getMockImplementation();
      vi.mocked(updateLocalPr).mockImplementationOnce(async (...args) => {
        await write.promise;
        return (store as typeof updateLocalPr)(...args);
      });
      await user.click(screen.getByRole("button", { name: /^Close/ }));
      await waitFor(() => expect(updateLocalPr).toHaveBeenCalledTimes(1));
      await user.type(box(), " and more");
      await act(async () => write.resolve());
      await screen.findByRole("button", { name: /^Reopen/ });
      await settle();
      expect(records[0].comments.map((c) => c.body)).toEqual(stored);
      expect(box()).toHaveValue(`${first} and more`);
    },
  );
});

describe("LocalPrView Edit dialog", () => {
  it("says the linked-issue lines are added when you save", async () => {
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "owner/repo",
      host: "github.com",
      login: "me",
      capabilities: {},
      implemented: { issues: true },
    } as unknown as ForgeStatus);
    try {
      records = [makePr({ body: "Fix it\n\nCloses #3" })];
      const user = userEvent.setup();
      renderView();
      await screen.findByRole("heading", { name: /PR A/ });
      await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
      await settle();
      await user.click(screen.getByRole("button", { name: "Edit" }));
      const dialog = await screen.findByRole("dialog");
      expect(
        await within(dialog).findByText(
          "Added to the description when you save.",
        ),
      ).toBeInTheDocument();
    } finally {
      vi.mocked(forgeStatus).mockImplementation(
        () => new Promise(() => undefined),
      );
    }
  });
});
