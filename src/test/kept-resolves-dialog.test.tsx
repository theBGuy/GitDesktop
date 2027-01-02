// The line above the pull request list and its dialog, in the real panel, with git and the
// record store mocked at their api.
import { QueryClientProvider } from "@tanstack/react-query";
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
import { toast } from "sonner";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import {
  continuePrefill,
  removeQuestion,
} from "@/features/pulls/kept-resolve-words";
import { PullRequestsPanel } from "@/features/pulls/PullRequestsPanel";
import {
  gitBranchMergeStates,
  gitCloseAbandonedLocalPrUpdates,
  gitKeptResolves,
  gitRemoveKeptResolve,
  type KeptHoldWhy,
  type KeptRemovalStatus,
  type KeptResolve,
  type KeptResume,
  openWithDefault,
} from "@/lib/git/api";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { keptResolvesKey } from "@/lib/pulls/kept-resolves";
import {
  createResumedLocalPr,
  type LocalPr,
  listEveryLocalPr,
  listLocalPrs,
  type ResumedLocalPr,
  reloadLocalPrs,
} from "@/lib/pulls/local";
import { queryClient as qc } from "@/lib/query-client";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { CONFIRM_POPUP_ATTR, useConfirm } from "@/lib/stores/confirm";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import { useResolvePass } from "@/lib/stores/resolve-pass";
import { useUiStore } from "@/lib/stores/ui";
import { putFile } from "./fixtures/settings-disk";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// For the one test whose answer comes from the real store.
vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  gitRemotes: vi.fn(() => new Promise(() => undefined)),
  gitBranchMergeStates: vi.fn(),
  gitCloseAbandonedLocalPrUpdates: vi.fn(),
  gitKeptResolves: vi.fn(),
  gitRemoveKeptResolve: vi.fn(),
  openWithDefault: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  createResumedLocalPr: vi.fn(),
  listEveryLocalPr: vi.fn(),
  listLocalPrs: vi.fn(),
  reloadLocalPrs: vi.fn(),
}));

const REPO = "C:/repos/demo";
const LIST_NAME = "Unfinished conflict resolutions";
const TAKE_OUT = " Open the folder to take out what you need.";
const DAY = 86_400_000;
// One moment for all: the list is in the order of these dates.
const NOW = Date.now();
const daysAgo = (n: number) => new Date(NOW - n * DAY).toISOString();

const resumeOf = (n: number, over: Partial<KeptResume> = {}): KeptResume => ({
  kind: "merge",
  strategy: "squash",
  base: "main",
  head: `feat-${n}`,
  opId: `op-${n}`,
  journalRepo: REPO,
  startedAt: daysAgo(2),
  message: null,
  suggestedTitle: `Title ${n}`,
  ...over,
});
const kept = (n: number, over: Partial<KeptResolve> = {}): KeptResolve => ({
  worktreePath: `C:/data/wt/gd-resolve-${n}`,
  worktreeId: `id-${n}`,
  token: `token-${n}`,
  label: `Merge ${n}`,
  messageLine: null,
  startedAt: daysAgo(2),
  folderSince: daysAgo(3),
  inProgress: true,
  isFolderGone: false,
  conflicts: [`src/a${n}.ts`],
  edited: [],
  merged: [],
  ignored: [],
  commits: [],
  commitCount: 0,
  unread: null,
  resume: resumeOf(n),
  resumeHold: null,
  ...over,
});
const names = (n: number, at = "src/deep") =>
  Array.from({ length: n }, (_, i) => `${at}/f${i + 1}.ts`);

const record = (id: string): LocalPr => ({
  id,
  title: `Record ${id}`,
  body: "",
  base: "main",
  head: "x",
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: daysAgo(1),
});

let rows: KeptResolve[];
let records: LocalPr[];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const pause = (ms = 60) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
const reread = () =>
  act(() => qc.invalidateQueries({ queryKey: keptResolvesKey(REPO) }));

/** The last failure's title and the line below it. */
const failure = () => {
  const [title, options] = vi.mocked(toast.error).mock.lastCall ?? [];
  return [title, options?.description];
};

/** Without its host a question never says that it has closed, so a landing waits its limit. */
const mount = (hasHost = true) =>
  render(
    <QueryClientProvider client={qc}>
      <PullRequestsPanel repoPath={REPO} />
      {hasHost && <ConfirmDialogHost />}
    </QueryClientProvider>,
  );
const showButton = () =>
  screen.findByRole("button", { name: "Show unfinished conflict resolutions" });
/** The list's own dialog, also while the question over it fades out. */
const dialog = () => {
  const own = screen
    .getAllByRole("dialog", { hidden: true })
    .find((el) => !el.hasAttribute(CONFIRM_POPUP_ATTR));
  if (!own) throw new Error("the dialog is closed");
  return own;
};
const button = (name: string) => within(dialog()).getByRole("button", { name });
const options = () => within(dialog()).getAllByRole("option");
const selectedText = () =>
  options().find((o) => o.getAttribute("aria-selected") === "true")
    ?.textContent;
const host = () => document.querySelector("[data-landing-host]");
const described = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent)
    .join("");

async function openList(hasHost = true) {
  const user = userEvent.setup();
  mount(hasHost);
  await user.click(await showButton());
  await screen.findByRole("listbox", { name: LIST_NAME });
  await waitFor(() => expect(options()[0]).toHaveFocus());
  return user;
}
const prompt = () =>
  screen.findByRole("dialog", { name: "Remove this conflict resolution?" });
async function confirmRemove(user: ReturnType<typeof userEvent.setup>) {
  await user.click(button("Remove…"));
  await user.click(
    within(await prompt()).getByRole("button", { name: "Remove" }),
  );
}
const answerRemoval = (status: KeptRemovalStatus, left?: KeptResolve[]) =>
  vi.mocked(gitRemoveKeptResolve).mockImplementation(async (_r, _k, path) => {
    rows = left ?? rows.filter((r) => r.worktreePath !== path);
    return { status };
  });

beforeEach(() => {
  // jsdom lays nothing out and has none.
  Element.prototype.scrollIntoView = () => undefined;
  vi.clearAllMocks();
  rows = [kept(1), kept(2), kept(3)];
  records = [];
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(reloadLocalPrs).mockResolvedValue(undefined as never);
  vi.mocked(listEveryLocalPr).mockResolvedValue([]);
  vi.mocked(listLocalPrs).mockImplementation(async () => records);
  vi.mocked(gitKeptResolves).mockImplementation(async () => rows);
  vi.mocked(gitRemoveKeptResolve).mockReset();
  vi.mocked(gitCloseAbandonedLocalPrUpdates).mockResolvedValue(0);
  vi.mocked(gitBranchMergeStates).mockResolvedValue([
    { merged: false, headExists: true },
  ]);
  vi.mocked(openWithDefault).mockResolvedValue(undefined);
  vi.mocked(createResumedLocalPr).mockImplementation(async (_repo, input) => {
    const pr = { ...record("new"), ...input } as LocalPr;
    records = [pr];
    const work =
      "pendingMerge" in input ? input.pendingMerge : input.pendingUpdate;
    rows = rows.filter((r) => r.worktreePath !== work.worktreePath);
    return { pr };
  });
  useResolvePass.setState({ endedFor: REPO });
  useUiStore.setState({
    repoPath: REPO,
    repoTab: "pulls",
    selectedPr: null,
    listFilters: useUiStore.getInitialState().listFilters,
  });
});
afterEach(async () => {
  act(() => useConfirm.getState().answer(false));
  cleanup();
  await pause(0);
  qc.clear();
});

describe("the line", () => {
  it("counts the rows, and is there only while there are any", async () => {
    mount();
    await showButton();
    expect(
      screen.getByText("3 unfinished conflict resolutions"),
    ).toBeInTheDocument();
    rows = [kept(1)];
    await reread();
    expect(
      await screen.findByText("1 unfinished conflict resolution"),
    ).toBeInTheDocument();
    rows = [];
    await reread();
    await waitFor(() =>
      expect(screen.queryByText(/unfinished conflict/)).toBeNull(),
    );
  });

  it("sits above Local and outside the list's scroller", async () => {
    mount();
    const show = await showButton();
    const scroller = host();
    expect(scroller?.contains(show)).toBe(false);
    expect(
      show.compareDocumentPosition(scroller as Element) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("stays over what it has when a re-read failed", async () => {
    mount();
    await showButton();
    vi.mocked(gitKeptResolves).mockRejectedValue(new Error("no"));
    await reread();
    await pause();
    expect(qc.getQueryState(keptResolvesKey(REPO))?.status).toBe("error");
    expect(
      screen.getByText("3 unfinished conflict resolutions"),
    ).toBeInTheDocument();
  });

  it("hands focus to the list when it goes from under it, and takes none otherwise", async () => {
    mount();
    const show = await showButton();
    act(() => show.focus());
    rows = [];
    await reread();
    await waitFor(() => expect(host()).toHaveFocus());

    rows = [kept(1)];
    await reread();
    const again = await showButton();
    act(() => again.focus());
    act(() => again.blur());
    rows = [];
    await reread();
    await waitFor(() => expect(screen.queryByText(/unfinished/)).toBeNull());
    expect(document.body).toHaveFocus();
  });

  it("ignores an Enter still held from what gave it focus", async () => {
    mount();
    const show = await showButton();
    expect(fireEvent.keyDown(show, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(show, { key: "Enter" })).toBe(true);
  });

  it("has a palette action only while it shows, on this tab", async () => {
    rows = [];
    mount();
    await pause();
    expect(dispatchAction("show-kept-resolves")).toBe(false);
    rows = [kept(1)];
    await reread();
    await showButton();
    act(() => useUiStore.setState({ repoTab: "issues" }));
    expect(dispatchAction("show-kept-resolves")).toBe(false);
    act(() => useUiStore.setState({ repoTab: "pulls" }));
    act(() => {
      dispatchAction("show-kept-resolves");
    });
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
  });
});

describe("the list and the details", () => {
  it("moves selection, details and focus with the arrow keys, over one tab stop", async () => {
    rows = Array.from({ length: 12 }, (_, i) =>
      kept(i + 1, { startedAt: daysAgo(i) }),
    );
    const user = await openList();
    expect(options()).toHaveLength(12);
    await user.keyboard("{ArrowDown}");
    expect(options()[1]).toHaveFocus();
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    expect(within(dialog()).getByText("src/a2.ts")).toBeInTheDocument();
    expect(within(dialog()).queryByText("src/a1.ts")).toBeNull();
    expect(options().filter((o) => o.tabIndex === 0)).toEqual([options()[1]]);
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(options()[0]).toHaveFocus();
  });

  it("has the newest first by the date shown, and keeps the selection with its row", async () => {
    const at = (n: number, over: Partial<KeptResolve>) => kept(n, over);
    rows = [
      at(1, { startedAt: null, folderSince: null }),
      at(2, { startedAt: daysAgo(9), folderSince: daysAgo(1) }),
      at(5, { startedAt: "2026-10-01T00:00:00.000Z" }),
      at(4, { startedAt: "2026-10-01T00:00:00.000Z" }),
      at(3, { startedAt: "soon", folderSince: daysAgo(5) }),
    ];
    await openList();
    const order = () => options().map((o) => o.getAttribute("data-row"));
    expect(order()).toEqual(["id-3", "id-2", "id-4", "id-5", "id-1"]);
    rows = [...rows, at(6, { startedAt: daysAgo(0) })];
    await reread();
    await waitFor(() => expect(order()[0]).toBe("id-6"));
    expect(selectedText()).toContain("Merge 3");
  });

  it("names a row by what is known of it", async () => {
    rows = [
      kept(1, { edited: ["x"], commitCount: 2 }),
      kept(2, { label: null, messageLine: "Merge x", startedAt: null }),
      kept(3, {
        label: null,
        startedAt: "soon",
        folderSince: null,
        conflicts: [],
        edited: ["a", "b"],
        commitCount: 1,
        isFolderGone: true,
        unread: "denied",
      }),
    ];
    await openList();
    expect(options().map((o) => o.textContent)).toEqual([
      "Merge 1Started 2 days ago · 1 file in conflict · 2 commits on no branch",
      "Merge xFolder from 3 days ago · 1 file in conflict",
      "Unfinished merge or update2 files changed · 1 commit on no branch · folder is gone · can't be checked in full",
    ]);
  });

  it("shows eight names of a group, and counts the rest", async () => {
    rows = [
      kept(1, {
        conflicts: names(9, "c"),
        edited: names(8, "e"),
        merged: names(200, "m"),
        ignored: ["dist/"],
        commits: Array.from({ length: 50 }, (_, i) => ({
          id: `${String(i).padStart(7, "0")}${"a".repeat(33)}`,
          subject: `Commit ${i}`,
        })),
        commitCount: 60,
      }),
    ];
    const user = await openList();
    const group = (name: string) =>
      within(dialog()).getByRole("group", { name });
    const items = (name: string) =>
      within(group(name))
        .getAllByRole("listitem")
        .map((li) => li.textContent);
    expect(items("In conflict")).toHaveLength(9);
    expect(items("In conflict").at(-1)).toBe("and 1 more");
    expect(items("Changed or new")).toHaveLength(8);
    expect(items("Ignored by Git")).toHaveLength(1);
    expect(items("Commits that no branch has")[0]).toBe("0000000 Commit 0");
    expect(items("Commits that no branch has").at(-1)).toBe("and 52 more");
    const merged = group("As the merge left them");
    expect(within(merged).queryByRole("listitem")).toBeNull();
    const fold = within(merged).getByRole("button", { name: "200 files" });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    await user.click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(items("As the merge left them").at(-1)).toBe("and 192 more");
  });

  it("makes eight rows at most of a group with thousands of names", async () => {
    /** `list`, and the places of it that were read. */
    const watched = <T,>(list: T[]) => {
      const read = new Set<string>();
      const proxy = new Proxy(list, {
        get(target, key, self) {
          if (typeof key === "string" && /^\d+$/.test(key)) read.add(key);
          return Reflect.get(target, key, self);
        },
      });
      return { proxy, read };
    };
    const conflicts = watched(names(5000, "c"));
    const edited = watched(names(5000, "e"));
    const merged = watched(names(5000, "m"));
    const ignored = watched(names(5000, "i"));
    const commits = watched(
      Array.from({ length: 50 }, (_, i) => ({ id: `c${i}`, subject: "S" })),
    );
    rows = [
      kept(1, {
        conflicts: conflicts.proxy,
        edited: edited.proxy,
        merged: merged.proxy,
        ignored: ignored.proxy,
        commits: commits.proxy,
        commitCount: 5000,
      }),
    ];
    const user = await openList();
    await user.click(button("5000 files"));
    for (const name of [
      "In conflict",
      "Changed or new",
      "As the merge left them",
      "Ignored by Git",
      "Commits that no branch has",
    ]) {
      const group = within(dialog()).getByRole("group", { name });
      const items = within(group).getAllByRole("listitem");
      expect(items).toHaveLength(9);
      expect(items[8]).toHaveTextContent("and 4992 more");
    }
    const counts = [conflicts, edited, merged, ignored, commits].map(
      ({ read }) => read.size,
    );
    expect(counts).toEqual([8, 8, 8, 8, 8]);
  });

  it("says so when a merge is in progress with nothing else to show", async () => {
    rows = [kept(1, { conflicts: [] })];
    await openList();
    expect(
      within(dialog()).getByText(
        "It isn't finished yet, and nothing in it is in conflict or changed.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog()).queryByRole("group")).toBeNull();
    expect(
      within(dialog()).getByText(
        "Continue makes a local pull request for feat-1 → main again and opens it in the conflict editor.",
      ),
    ).toBeInTheDocument();
  });

  it.each([
    ["gone", { isFolderGone: true }],
    ["unread", { unread: "denied" }],
  ])(
    "never says that nothing is in conflict for a folder that is %s",
    async (_, over) => {
      rows = [
        kept(1, { ...over, conflicts: [] }),
        kept(2, { ...over, conflicts: ["a", "b"], edited: ["c"] }),
      ];
      const user = await openList();
      expect(within(dialog()).queryByText(/isn't finished yet/)).toBeNull();
      await user.keyboard("{ArrowDown}");
      expect(
        within(dialog()).getByRole("group", { name: "In conflict" }),
      ).toBeInTheDocument();
      expect(within(dialog()).queryByText(/isn't finished yet/)).toBeNull();
    },
  );

  it("sends nobody to a folder that is gone, whatever else holds", async () => {
    rows = [
      kept(1, {
        isFolderGone: true,
        resume: null,
        resumeHold: { why: "branchGone", branch: "feat-1" },
      }),
      kept(2, { isFolderGone: true }),
    ];
    const user = await openList();
    for (const _ of rows) {
      expect(described(button("Continue…"))).toBe(
        "Its folder is gone, so there is nothing to continue.",
      );
      expect(within(dialog()).queryByText(/Open the folder/)).toBeNull();
      expect(within(dialog()).queryByText(/^Continue makes/)).toBeNull();
      await user.keyboard("{ArrowDown}");
    }
  });

  it("starts every name of every group behind one icon", async () => {
    rows = [
      kept(1, {
        edited: ["e"],
        merged: ["m"],
        ignored: ["i/"],
        commits: [{ id: "a".repeat(40), subject: "S" }],
        commitCount: 1,
      }),
    ];
    const user = await openList();
    await user.click(button("1 file"));
    const items = within(dialog()).getAllByRole("listitem");
    expect(items).toHaveLength(5);
    for (const item of items) {
      const icons = item.querySelectorAll("svg");
      expect(icons).toHaveLength(1);
      expect(icons[0]).toHaveClass("size-3.5", "shrink-0");
      expect(icons[0].parentElement?.firstElementChild).toBe(icons[0]);
    }
  });

  it.each<[KeptHoldWhy, string | null, string]>([
    [
      "noRecord",
      null,
      `GitDesktop can't tell which merge or update this folder belongs to, so it can't finish it.${TAKE_OUT}`,
    ],
    [
      "ended",
      null,
      `GitDesktop can't confirm that this folder still holds the whole merge or update, so it won't finish it.${TAKE_OUT}`,
    ],
    [
      "unproven",
      null,
      `GitDesktop can't match this folder to its entry in the operation history, and it won't guess.${TAKE_OUT}`,
    ],
    [
      "branchGone",
      "feat-1",
      `feat-1 no longer exists, so this can't be finished.${TAKE_OUT}`,
    ],
    [
      "branchMoved",
      null,
      `One of its branches has moved to another commit since this stopped, so it can't be finished as it is.${TAKE_OUT}`,
    ],
    [
      "folderGone",
      null,
      "Its folder is gone, so there is nothing to continue.",
    ],
    [
      "unread",
      null,
      "GitDesktop couldn't read everything it needs to carry this on.",
    ],
  ])("says why Continue is held: %s", async (why, branch, words) => {
    rows = [kept(1, { resume: null, resumeHold: { why, branch } })];
    const user = await openList();
    const held = button("Continue…");
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(described(held)).toBe(words);
    expect(within(dialog()).getAllByText(words)).toHaveLength(2);
    act(() => held.focus());
    await user.keyboard("{Enter}");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(button("Remove…")).not.toHaveAttribute("aria-disabled");
  });

  it("holds Remove and Continue for a folder it can't read, and opens it", async () => {
    rows = [
      kept(1, {
        unread: "src/auth: Access is denied. (os error 5)",
        resume: null,
        resumeHold: { why: "unread", branch: null },
      }),
    ];
    const user = await openList();
    const words =
      "GitDesktop can't be sure that it is safe to remove this, so it won't.";
    expect(described(button("Remove…"))).toBe(words);
    expect(button("Continue…")).toHaveAttribute("aria-disabled", "true");
    expect(
      within(dialog()).getByText("src/auth: Access is denied. (os error 5)"),
    ).toBeInTheDocument();
    act(() => button("Remove…").focus());
    await user.keyboard("{Enter}");
    expect(useConfirm.getState().request).toBeNull();
    await user.click(button("Open folder"));
    expect(openWithDefault).toHaveBeenCalledWith(kept(1).worktreePath);
  });

  it("leaves the way out to the reason, and shows each of its lines", async () => {
    const unread =
      "Another program keeps src/auth open. Close it, then read the list again.\nfatal: src/auth: Permission denied";
    rows = [kept(1, { unread })];
    await openList();
    const reason = within(dialog()).getByText(
      (_text, el) => el?.textContent === unread,
    );
    expect(reason).toHaveClass("whitespace-pre-line");
    expect(reason.parentElement?.textContent).toBe(
      `GitDesktop can't be sure that it is safe to remove this, so it won't.${unread}`,
    );
    expect(dialog()).not.toHaveTextContent(/delete/i);
  });

  it("sends nobody to a folder that is gone and can't be read", async () => {
    rows = [
      kept(1, {
        unread: "Git's data",
        isFolderGone: true,
        resume: null,
        resumeHold: { why: "folderGone", branch: null },
      }),
    ];
    await openList();
    expect(described(button("Remove…"))).toBe(
      "GitDesktop can't be sure that it is safe to remove this, so it won't.",
    );
  });

  it("holds Open folder and Continue, and not Remove, for a folder that is gone", async () => {
    rows = [
      kept(1, {
        isFolderGone: true,
        conflicts: [],
        inProgress: false,
        commits: [{ id: "4f2c9a1".padEnd(40, "0"), subject: "Keep it" }],
        commitCount: 1,
      }),
    ];
    const user = await openList();
    expect(described(button("Open folder"))).toBe("Its folder is gone");
    expect(described(button("Continue…"))).toBe(
      "Its folder is gone, so there is nothing to continue.",
    );
    await user.click(button("Remove…"));
    expect(await prompt()).toHaveTextContent(
      "Merge 1, started 2 days ago. What Git still keeps of it is deleted for good:1 commit that no branch has: 4f2c9a1 Keep itYour branches are not affected. This cannot be undone.",
    );
  });

  it("stays open on a failed re-read, holds both writes, and reads again", async () => {
    const user = await openList();
    vi.mocked(gitKeptResolves).mockRejectedValueOnce(new Error("no"));
    await reread();
    const stale =
      "GitDesktop couldn't read this list again, so it may be out of date.";
    const again = await within(dialog()).findByRole("button", {
      name: "Try again",
    });
    expect(options()).toHaveLength(3);
    expect(described(button("Remove…"))).toBe(stale);
    expect(described(button("Continue…"))).toBe(stale);
    await user.click(again);
    await waitFor(() =>
      expect(within(dialog()).queryByText("Try again")).toBeNull(),
    );
    expect(button("Remove…")).not.toHaveAttribute("aria-disabled");
    expect(options()[0]).toHaveFocus();
  });

  it.each(["Remove…", "Open folder", "Continue…"])(
    "lands on the row when another window took away the one that %s acts on",
    async (name) => {
      await openList();
      const was = button(name);
      act(() => was.focus());
      rows = [kept(2), kept(3)];
      await reread();
      await waitFor(() => expect(options()).toHaveLength(2));
      await pause();
      expect(document.activeElement).toBe(options()[0]);
      expect(was).not.toBeInTheDocument();
      expect(selectedText()).toContain("Merge 2");
    },
  );

  it("leaves focus on a button whose row only moved", async () => {
    await openList();
    const was = button("Remove…");
    act(() => was.focus());
    rows = [kept(4, { startedAt: daysAgo(0) }), ...rows];
    await reread();
    await waitFor(() => expect(options()).toHaveLength(4));
    await pause();
    expect(was).toHaveFocus();
    expect(selectedText()).toContain("Merge 1");
  });

  it("closes onto the list host when another window emptied it", async () => {
    await openList();
    rows = [];
    await reread();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(host()).toHaveFocus());
  });

  it("gives focus back to Show on Escape", async () => {
    const user = await openList();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await showButton()).toHaveFocus();
  });

  it("takes no focus that the user has moved elsewhere by the time it is gone", async () => {
    const user = await openList();
    const search = document.querySelector<HTMLElement>(
      'input[placeholder^="Search by title"]',
    );
    await user.keyboard("{Escape}");
    act(() => search?.focus());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { hidden: true })).toBeNull(),
    );
    await pause();
    expect(search).toHaveFocus();
  });

  it("gives focus back to what had it when the palette opened the dialog", async () => {
    const user = userEvent.setup();
    mount();
    await showButton();
    const search = screen.getByPlaceholderText(/^Search by title/);
    act(() => search.focus());
    act(() => {
      dispatchAction("show-kept-resolves");
    });
    await waitFor(() => expect(options()[0]).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(search).toHaveFocus());
  });
});

describe("Remove", () => {
  const WORDS = {
    changed:
      "Nothing was removed: this folder changed after the list was last read. Look at what is in it now, then decide.",
    inUse:
      "Nothing was removed: a merge or update may be using this folder right now. Try again once it has ended.",
  };

  it("names every group that goes", () => {
    const text = (row: KeptResolve) => removeQuestion(row, Date.now());
    expect(
      text(
        kept(1, {
          conflicts: names(2),
          edited: names(1),
          merged: names(12),
          ignored: names(3),
          commitCount: 60,
        }),
      ),
    ).toEqual([
      "Merge 1, started 2 days ago. Its folder is deleted for good, with this work in it:",
      "2 files in conflict",
      "1 file changed or new",
      "12 files as the merge left them",
      "3 files or folders ignored by Git",
      "60 commits that no branch has",
      "Your branches are not affected. This cannot be undone.",
    ]);
    const gone = { isFolderGone: true, conflicts: [] };
    expect(text(kept(1, gone))).toEqual([
      "Merge 1, started 2 days ago. What Git still keeps of it is deleted for good.",
      "Your branches are not affected. This cannot be undone.",
    ]);
    expect(text(kept(1, { ...gone, edited: ["a"] }))).toEqual([
      "Merge 1, started 2 days ago. What Git still keeps of it is deleted for good:",
      "1 file changed or new",
      "Your branches are not affected. This cannot be undone.",
    ]);
    expect(text(kept(1, { conflicts: [], startedAt: null }))).toEqual([
      "Merge 1. Its folder is deleted for good.",
      "It isn't finished yet, and nothing in it is in conflict or changed.",
      "Your branches are not affected. This cannot be undone.",
    ]);
  });

  it("lists what goes, and not that nothing else does", () => {
    const text = removeQuestion(
      kept(1, { conflicts: [], ignored: ["a"] }),
      Date.now(),
    );
    expect(text).toHaveLength(3);
    expect(text[1]).toBe("1 file or folder ignored by Git");
  });

  it.each(["Cancel", "Remove"])(
    "waits for the answer when the list empties under the question: %s",
    async (answer) => {
      rows = [kept(1)];
      answerRemoval("changed", []);
      const user = await openList();
      await user.click(button("Remove…"));
      const question = await prompt();
      rows = [];
      await reread();
      await pause(250);
      // Under the question the list is hidden from a screen reader, not gone.
      expect(dialog().querySelectorAll('[role="option"]')).toHaveLength(1);
      await user.click(within(question).getByRole("button", { name: answer }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { hidden: true })).toBeNull(),
      );
      await pause();
      expect(host()).toHaveFocus();
    },
  );

  it("waits until the question has faded out, which gives its focus back only then", async () => {
    rows = [kept(1)];
    const user = await openList();
    await user.click(button("Remove…"));
    const question = await prompt();
    rows = [];
    await reread();
    const fade = deferred<void>();
    const fading = vi
      .spyOn(Element.prototype, "getAnimations")
      .mockImplementation(function (this: Element) {
        return this.hasAttribute(CONFIRM_POPUP_ATTR)
          ? [{ finished: fade.promise } as unknown as Animation]
          : [];
      });
    onTestFinished(() => fading.mockRestore());
    await user.click(within(question).getByRole("button", { name: "Cancel" }));
    await pause(150);
    expect(question).toBeInTheDocument();
    expect(dialog()).toBeInTheDocument();
    await act(async () => fade.resolve());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { hidden: true })).toBeNull(),
    );
    await waitFor(() => expect(host()).toHaveFocus());
  });

  it("asks first, and a No changes nothing", async () => {
    const user = await openList();
    await user.click(button("Remove…"));
    await user.click(
      within(await prompt()).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(button("Remove…")).toHaveFocus());
    expect(gitRemoveKeptResolve).not.toHaveBeenCalled();
  });

  it.each([
    ["the first", 0, "Merge 2"],
    ["the middle", 1, "Merge 3"],
    ["the last", 2, "Merge 2"],
  ])("moves on from %s row to the one in its place", async (_, at, next) => {
    answerRemoval("removed");
    const retire = vi.spyOn(useConflictResolve.getState(), "retire");
    const user = await openList();
    await user.click(options()[at]);
    await confirmRemove(user);
    await waitFor(() => expect(options()).toHaveLength(2));
    await waitFor(() =>
      expect(button("Remove…")).not.toHaveAttribute("aria-disabled"),
    );
    await pause();
    expect(selectedText()).toContain(next);
    expect(document.activeElement?.textContent).toContain(next);
    expect(gitRemoveKeptResolve).toHaveBeenCalledWith(
      REPO,
      [],
      kept(at + 1).worktreePath,
      `token-${at + 1}`,
    );
    expect(retire).toHaveBeenCalledWith(kept(at + 1).worktreePath);
    expect(toast.success).toHaveBeenCalledWith(
      `Removed the conflict resolution “Merge ${at + 1}”`,
    );
  });

  it("lands on the list host when the only one went", async () => {
    rows = [kept(1)];
    answerRemoval("removed");
    const user = await openList();
    await confirmRemove(user);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await pause();
    expect(host()).toHaveFocus();
    expect(screen.queryByText(/unfinished conflict/)).toBeNull();
  });

  it("sends the token that the question was about, whatever was read since", async () => {
    answerRemoval("changed", rows);
    const user = await openList();
    await user.click(button("Remove…"));
    const question = await prompt();
    rows = [kept(1, { token: "token-new" }), kept(2), kept(3)];
    await reread();
    await user.click(within(question).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(gitRemoveKeptResolve).toHaveBeenCalled());
    expect(vi.mocked(gitRemoveKeptResolve).mock.calls[0][3]).toBe("token-1");
    await within(dialog()).findByText(/Nothing was removed/);
  });

  it("keeps Remove held until focus has moved on to the next row", async () => {
    answerRemoval("removed");
    const user = await openList(false);
    await user.click(button("Remove…"));
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(options()).toHaveLength(2));
    await pause();
    expect(described(button("Remove…"))).toBe("Applying this change…");
    await waitFor(() => expect(options()[0]).toHaveFocus());
    expect(button("Remove…")).not.toHaveAttribute("aria-disabled");
  });

  /** Presses Remove on the first row, and answers it later. */
  async function removing() {
    const answer = deferred<{ status: KeptRemovalStatus }>();
    vi.mocked(gitRemoveKeptResolve).mockReturnValue(answer.promise);
    const user = await openList();
    await confirmRemove(user);
    await waitFor(() => expect(button("Remove…")).toHaveFocus());
    await waitFor(() => expect(gitRemoveKeptResolve).toHaveBeenCalled());
    const settle = (status: KeptRemovalStatus) =>
      act(async () => answer.resolve({ status }));
    const fail = () => act(async () => answer.reject(new Error("no")));
    return { user, settle, fail };
  }
  /** Git's half leaves a checkout out of the list while it works on it. */
  async function leftOut() {
    rows = [kept(2), kept(3)];
    await reread();
    await waitFor(() => expect(options()).toHaveLength(2));
    rows = [kept(1), kept(2), kept(3)];
  }

  it.each(["changed", "inUse"] as const)(
    "says it in place for a row that the list left out meanwhile: %s",
    async (status) => {
      const { settle } = await removing();
      await leftOut();
      await settle(status);
      expect(
        await within(dialog()).findByText(WORDS[status]),
      ).toBeInTheDocument();
      expect(selectedText()).toContain("Merge 1");
      expect(toast.info).not.toHaveBeenCalled();
      await pause();
      expect(button("Remove…")).toHaveFocus();
      expect(selectedText()).toContain("Merge 1");
    },
  );

  it("holds Open folder, without moving focus, while another row stands in", async () => {
    const { user, fail } = await removing();
    act(() => button("Open folder").focus());
    await leftOut();
    await pause();
    expect(button("Open folder")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(openWithDefault).not.toHaveBeenCalled();
    expect(described(button("Open folder"))).toBe("Applying this change…");
    await fail();
    await waitFor(() => expect(options()).toHaveLength(3));
    await pause();
    expect(button("Open folder")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(openWithDefault).toHaveBeenCalledWith(kept(1).worktreePath);
  });

  it("comes back to a row that the list left out while its removal failed", async () => {
    const { fail } = await removing();
    await leftOut();
    await fail();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await waitFor(() => expect(options()).toHaveLength(3));
    await pause();
    expect(selectedText()).toContain("Merge 1");
    expect(button("Remove…")).toHaveFocus();
  });

  it.each([
    [
      "changed",
      "listed",
      "Nothing was removed: the folder of “Merge 1” changed after the list was last read.",
    ],
    [
      "inUse",
      "left out",
      "Nothing was removed: a merge or update may be using the folder of “Merge 1” right now. Try again once it has ended.",
    ],
  ] as const)(
    "toasts it, with its name, once the user has picked another row: %s, %s",
    async (status, how, words) => {
      const { user, settle } = await removing();
      if (how === "left out") await leftOut();
      await user.click(options()[how === "left out" ? 1 : 2]);
      await settle(status);
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith(words));
      await waitFor(() => expect(options()).toHaveLength(3));
      await pause();
      expect(selectedText()).toContain("Merge 3");
      expect(options()[2]).toHaveFocus();
      await user.click(options()[0]);
      expect(within(dialog()).queryByText(/Nothing was removed/)).toBeNull();
    },
  );

  it.each([
    ["for good", "Merge 2"],
    ["and came back", "Merge 1"],
  ])(
    "lands on what the buttons act on after a No, when the row left %s",
    async (how, name) => {
      const user = await openList();
      await user.click(button("Remove…"));
      const question = await prompt();
      rows = [kept(2), kept(3)];
      await reread();
      await pause();
      if (how === "and came back") {
        rows = [kept(1), ...rows];
        await reread();
        await pause();
      }
      await user.click(
        within(question).getByRole("button", { name: "Cancel" }),
      );
      await waitFor(() => expect(question).not.toBeInTheDocument());
      await pause();
      expect(selectedText()).toContain(name);
      if (how === "for good") expect(options()[0]).toHaveFocus();
      else expect(button("Remove…")).toHaveFocus();
    },
  );

  it("asks about no other row until the question has given its focus back", async () => {
    const user = await openList(false);
    await user.click(button("Remove…"));
    rows = [kept(2), kept(3)];
    await reread();
    act(() => useConfirm.getState().answer(false));
    await waitFor(() => expect(options()).toHaveLength(2));
    for (const name of ["Remove…", "Open folder", "Continue…"])
      expect(described(button(name))).toBe("Applying this change…");
    await waitFor(() => expect(options()[0]).toHaveFocus());
    for (const name of ["Remove…", "Open folder", "Continue…"])
      expect(button(name)).not.toHaveAttribute("aria-disabled");
  });

  it("leaves focus where the user put it meanwhile", async () => {
    const { settle } = await removing();
    const x = button("Close");
    act(() => x.focus());
    rows = [kept(2), kept(3)];
    await settle("removed");
    await waitFor(() => expect(options()).toHaveLength(2));
    await pause();
    expect(x).toHaveFocus();
  });

  it.each([
    [
      "changed",
      "Nothing was removed: the folder of “Merge 1” changed after the list was last read.",
    ],
    [
      "inUse",
      "Nothing was removed: a merge or update may be using the folder of “Merge 1” right now. Try again once it has ended.",
    ],
  ] as const)(
    "says it in a toast once the dialog was closed: %s",
    async (status, words) => {
      const { user, settle } = await removing();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await settle(status);
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith(words));
    },
  );

  it("drops the row at once, without waiting for the list", async () => {
    const user = await openList();
    const reading = deferred<KeptResolve[]>();
    vi.mocked(gitRemoveKeptResolve).mockImplementation(async () => {
      vi.mocked(gitKeptResolves).mockReturnValue(reading.promise);
      return { status: "removed" };
    });
    await confirmRemove(user);
    await waitFor(() => expect(options()).toHaveLength(2));
    await waitFor(() => expect(options()[0]).toHaveFocus());
    expect(button("Remove…")).not.toHaveAttribute("aria-disabled");
    expect(
      screen.getByText("2 unfinished conflict resolutions"),
    ).toBeInTheDocument();
    // A later read has the last word.
    await act(async () => reading.resolve(rows));
    await waitFor(() => expect(options()).toHaveLength(3));
    expect(selectedText()).toContain("Merge 2");
  });

  it("moves on when the removal failed and the row is gone all the same", async () => {
    vi.mocked(gitRemoveKeptResolve).mockImplementation(async () => {
      rows = [kept(2), kept(3)];
      throw new Error("files left");
    });
    const user = await openList();
    await confirmRemove(user);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(failure()).toEqual(["files left", "Removing “Merge 1” failed."]);
    await waitFor(() => expect(options()[0]).toHaveFocus());
    expect(selectedText()).toContain("Merge 2");
  });

  it("keeps a note with its own row", async () => {
    answerRemoval("inUse", rows);
    const user = await openList();
    await confirmRemove(user);
    await within(dialog()).findByText(/Nothing was removed/);
    rows = [kept(2), kept(3)];
    await reread();
    await waitFor(() => expect(options()).toHaveLength(2));
    expect(within(dialog()).queryByText(/Nothing was removed/)).toBeNull();
  });

  it("holds both writes while it runs, and the dialog stays", async () => {
    rows = [kept(1)];
    const answer = deferred<{ status: KeptRemovalStatus }>();
    vi.mocked(gitRemoveKeptResolve).mockReturnValue(answer.promise);
    const user = await openList();
    await confirmRemove(user);
    await waitFor(() =>
      expect(described(button("Remove…"))).toBe("Applying this change…"),
    );
    expect(described(button("Continue…"))).toBe("Applying this change…");
    rows = [];
    await reread();
    await pause(250);
    expect(options()).toHaveLength(1);
    await act(async () => answer.resolve({ status: "removed" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it.each(["changed", "inUse"] as const)(
    "says in place that nothing was removed: %s",
    async (status) => {
      answerRemoval(status, [kept(1, { conflicts: ["src/fresh.ts"] })]);
      const user = await openList();
      await confirmRemove(user);
      expect(
        await within(dialog()).findByText(WORDS[status]),
      ).toBeInTheDocument();
      expect(within(dialog()).getByText("src/fresh.ts")).toBeInTheDocument();
      expect(toast.info).not.toHaveBeenCalled();
      await waitFor(() => expect(button("Remove…")).toHaveFocus());
    },
  );

  it.each([
    [
      "changed",
      "“Merge 1” is no longer in this list, and nothing was removed.",
    ],
    [
      "inUse",
      "Nothing was removed: a merge or update may be using the folder of “Merge 1” right now. Try again once it has ended.",
    ],
  ] as const)("toasts it when the row is gone: %s", async (status, words) => {
    answerRemoval(status, [kept(2), kept(3)]);
    const user = await openList();
    await confirmRemove(user);
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(words));
    await waitFor(() => expect(options()[0]).toHaveFocus());
    expect(selectedText()).toContain("Merge 2");
    expect(within(dialog()).queryByText(/Nothing was removed/)).toBeNull();
  });

  it("toasts a failure and keeps the row", async () => {
    vi.mocked(gitRemoveKeptResolve).mockRejectedValue(
      new Error("disk says no"),
    );
    const user = await openList();
    await confirmRemove(user);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(failure()).toEqual(["disk says no", undefined]);
    expect(options()).toHaveLength(3);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each(["picked another row", "closed the dialog"])(
    "names the row of a failure once the user has %s",
    async (how) => {
      const { user, fail } = await removing();
      if (how === "closed the dialog") {
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      } else await user.click(options()[2]);
      await fail();
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(failure()).toEqual(["no", "Removing “Merge 1” failed."]);
    },
  );

  it("only names the repository once the user has left it", async () => {
    const answer = deferred<{ status: KeptRemovalStatus }>();
    vi.mocked(gitRemoveKeptResolve).mockReturnValue(answer.promise);
    const user = await openList();
    await confirmRemove(user);
    await waitFor(() => expect(gitRemoveKeptResolve).toHaveBeenCalled());
    act(() => useUiStore.setState({ repoPath: "C:/repos/other" }));
    await act(async () => answer.resolve({ status: "removed" }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Removed the conflict resolution “Merge 1” in demo",
      ),
    );
  });
});

describe("Continue", () => {
  const toStep = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(button("Continue…"));
    const title = await screen.findByRole("textbox", { name: "Title" });
    await waitFor(() => expect(title).toHaveFocus());
    return title;
  };
  const field = (name: string) => screen.getByRole("textbox", { name });

  it("starts with the text that is known", () => {
    const merge = { kind: "merge", strategy: "merge" } as const;
    expect(
      continuePrefill(
        resumeOf(1, { ...merge, message: "Head\n\n  \nBody\n\nmore" }),
      ),
    ).toEqual({ title: "Head", body: "Body\n\nmore" });
    expect(
      continuePrefill(resumeOf(1, { ...merge, message: "Only a title" })),
    ).toEqual({ title: "Only a title", body: "" });
    expect(continuePrefill(resumeOf(1, { ...merge, message: null }))).toEqual({
      title: "Title 1",
      body: "",
    });
    expect(continuePrefill(resumeOf(1, { suggestedTitle: null }))).toEqual({
      title: "",
      body: "",
    });
  });

  it.each([
    [
      resumeOf(1),
      "Continue this merge",
      " Its title and description become the message of the squash commit. The old ones are not stored with the merge.",
    ],
    [
      resumeOf(1, { strategy: "merge" }),
      "Continue this merge",
      " Its title and description become the message of the merge commit.",
    ],
    [
      resumeOf(1, { strategy: "rebase" }),
      "Continue this merge",
      " A rebase keeps the message of each commit, so the title and description are for the pull request alone.",
    ],
    [
      resumeOf(1, { kind: "update", strategy: null }),
      "Continue this update",
      " The title and description are for the pull request alone.",
    ],
  ])("says what the text is for (%#)", async (resume, title, words) => {
    rows = [kept(1, { resume })];
    const user = await openList();
    await toStep(user);
    expect(
      screen.getByRole("dialog", { name: title }),
    ).toHaveAccessibleDescription(
      `GitDesktop makes a local pull request for feat-1 → main again and opens it in the conflict editor.${words}`,
    );
  });

  const ALL_COMMITTED =
    "The merge is already committed in the folder and keeps the message it has there, so the title and description are for the pull request alone.";
  const OWN_COMMIT =
    "Its title and description become the message of the merge commit. A commit that was already made in the folder keeps its own message.";
  const byHand = { inProgress: false, commitCount: 1, conflicts: [] };
  it.each([
    ["merge", byHand, ALL_COMMITTED],
    ["merge", { ...byHand, edited: ["a"] }, OWN_COMMIT],
    ["squash", { ...byHand, commitCount: 2 }, ALL_COMMITTED],
    // The finish puts what is still to commit into that commit, under the new message.
    ["squash", { ...byHand, edited: ["a"] }, null],
    ["squash", { ...byHand, merged: ["a"] }, null],
    ["squash", { ...byHand, conflicts: ["a"] }, null],
    ["rebase", byHand, null],
    ["merge", { ...byHand, inProgress: true }, null],
    ["merge", { ...byHand, commitCount: 0 }, null],
  ])(
    "says what message a commit that was already made keeps: %s, %o",
    async (how, over, said) => {
      const strategy = how as KeptResume["strategy"];
      rows = [kept(1, { ...over, resume: resumeOf(1, { strategy }) })];
      const user = await openList();
      await toStep(user);
      const text = dialog().textContent ?? "";
      if (said) expect(text).toContain(said);
      else expect(text).not.toMatch(/already (made|committed)/);
    },
  );

  it("shows the line again once its pull request is deleted", async () => {
    rows = [kept(1)];
    const user = await openList();
    await toStep(user);
    await user.click(button("Continue"));
    await waitFor(() => expect(screen.queryByText(/unfinished/)).toBeNull());
    records = [];
    rows = [kept(1)];
    await reread();
    expect(
      await screen.findByText("1 unfinished conflict resolution"),
    ).toBeInTheDocument();
  });

  it("shows the row again though the read after the Continue failed", async () => {
    rows = [kept(1)];
    vi.mocked(createResumedLocalPr).mockImplementation(async () => {
      vi.mocked(gitKeptResolves).mockRejectedValue(new Error("no"));
      return { pr: record("new") };
    });
    const user = await openList();
    await toStep(user);
    await user.click(button("Continue"));
    await waitFor(() => expect(screen.queryByText(/unfinished/)).toBeNull());
    await pause();
    expect(screen.queryByText(/unfinished/)).toBeNull();
    vi.mocked(gitKeptResolves).mockResolvedValue([kept(1)]);
    await reread();
    expect(
      await screen.findByText("1 unfinished conflict resolution"),
    ).toBeInTheDocument();
  });

  it("is done with the pull request in the list, though this list is still read", async () => {
    vi.mocked(createResumedLocalPr).mockImplementation(async () => {
      records = [record("new")];
      vi.mocked(gitKeptResolves).mockReturnValue(new Promise(() => undefined));
      return { pr: records[0] };
    });
    const user = await openList();
    await toStep(user);
    await user.click(button("Continue"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute("data-row", "local:new"),
    );
    expect(
      screen.getByText("2 unfinished conflict resolutions"),
    ).toBeInTheDocument();
  });

  it("stays open over a list that emptied, and then says why nothing was made", async () => {
    rows = [kept(1)];
    const user = await openList();
    const title = await toStep(user);
    await user.type(title, " edited");
    rows = [];
    await reread();
    await pause(250);
    expect(field("Title")).toHaveValue("Title 1 edited");
    await user.click(button("Continue"));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        "Nothing was continued: “Merge 1” is no longer in this list.",
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(host()).toHaveFocus());
  });

  it("closes on Back over a list that emptied", async () => {
    rows = [kept(1)];
    const user = await openList();
    await toStep(user);
    rows = [];
    await reread();
    await user.click(button("Back"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  /** Sends a key on as a repeat of one held from before, which user-event can't press. */
  const asRepeat = (e: KeyboardEvent) => {
    if (e.repeat) return;
    e.stopImmediatePropagation();
    const init: Record<string, unknown> = {};
    // By the prototype: user-event's own fields on the event aren't enumerable.
    for (const name in KeyboardEvent.prototype)
      init[name] = e[name as keyof KeyboardEvent];
    e.target?.dispatchEvent(
      new KeyboardEvent("keydown", { ...init, repeat: true }),
    );
  };
  it.each(["Title", "Back", "Close"])(
    "submits on the submit chord from %s",
    async (name) => {
      const user = await openList();
      await toStep(user);
      const from = name === "Title" ? field(name) : button(name);
      const chord = "{Control>}{Enter}{/Control}";
      act(() => from.focus());
      window.addEventListener("keydown", asRepeat, true);
      await user.keyboard(chord);
      window.removeEventListener("keydown", asRepeat, true);
      await pause();
      expect(createResumedLocalPr).not.toHaveBeenCalled();
      await user.keyboard(chord);
      await waitFor(() =>
        expect(createResumedLocalPr).toHaveBeenCalledTimes(1),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
  );

  it.each([
    [
      "closed",
      "The closed pull request “Other” still has this conflict resolution, so no new one was made. Reopen it to go on.",
    ],
    [
      "merged",
      "The merged pull request “Other” still has this conflict resolution, so no new one was made.",
    ],
  ] as const)(
    "names the %s pull request that has it, in the list",
    async (status, words) => {
      vi.mocked(createResumedLocalPr).mockResolvedValue({
        namedBy: { title: "Other", status },
      });
      const user = await openList();
      await toStep(user);
      await user.click(button("Continue"));
      expect(await within(dialog()).findByText(words)).toBeInTheDocument();
      expect(options()).toHaveLength(3);
      expect(toast.info).not.toHaveBeenCalled();
    },
  );

  it("touches neither the selection nor a dialog that was opened anew meanwhile", async () => {
    const answer = deferred<ResumedLocalPr>();
    vi.mocked(createResumedLocalPr).mockReturnValue(answer.promise);
    const user = await openList();
    await toStep(user);
    await user.click(button("Continue"));
    await waitFor(() => expect(createResumedLocalPr).toHaveBeenCalled());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(await showButton());
    await screen.findByRole("listbox", { name: LIST_NAME });
    // git lets go of the row with the first read after the write.
    vi.mocked(listEveryLocalPr).mockResolvedValue([]);
    rows = rows.filter((r) => r.worktreePath !== kept(1).worktreePath);
    await act(async () => answer.resolve({ pr: record("late") }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await pause(250);
    expect(options()).toHaveLength(2);
    expect(useUiStore.getState().selectedPr).toBeNull();
  });

  it("goes back to the button it came from", async () => {
    const user = await openList();
    await toStep(user);
    await user.click(button("Back"));
    await waitFor(() => expect(button("Continue…")).toHaveFocus());
    expect(options()).toHaveLength(3);
  });

  it.each([
    ["for good", "Merge 2"],
    ["and came back", "Merge 1"],
  ])(
    "lands on what the buttons act on after Back, when the row left %s",
    async (how, name) => {
      const user = await openList();
      await toStep(user);
      rows = [kept(2), kept(3)];
      await reread();
      await pause();
      if (how === "and came back") {
        rows = [kept(1), ...rows];
        await reread();
        await pause();
      }
      await user.click(button("Back"));
      await pause();
      expect(selectedText()).toContain(name);
      if (how === "for good") expect(options()[0]).toHaveFocus();
      else expect(button("Continue…")).toHaveFocus();
    },
  );

  it("writes nothing for a blank title", async () => {
    const user = await openList();
    const title = await toStep(user);
    await user.clear(title);
    await user.type(title, "  {Enter}");
    await pause();
    expect(createResumedLocalPr).not.toHaveBeenCalled();
  });

  it("makes the pull request, selects it and lands on its row", async () => {
    const user = await openList();
    const title = await toStep(user);
    await user.clear(title);
    await user.type(title, " Add the form ");
    await user.type(field("Description"), "Why");
    await user.click(button("Continue"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(createResumedLocalPr).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createResumedLocalPr).mock.calls[0][1]).toMatchObject({
      title: "Add the form",
      body: "Why",
      pendingMerge: { message: "Add the form\n\nWhy", strategy: "squash" },
    });
    expect(toast.success).toHaveBeenCalledWith(
      "Created local PR: Add the form",
    );
    expect(useUiStore.getState().selectedPr).toEqual({
      kind: "local",
      id: "new",
    });
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute("data-row", "local:new"),
    );
  });

  it("lands on the list host when the row isn't drawn", async () => {
    rows = [kept(1)];
    const user = await openList();
    await toStep(user);
    act(() => {
      useUiStore
        .getState()
        .setListFilter(REPO, "prFilterText" as never, "zz" as never);
    });
    records = [];
    vi.mocked(createResumedLocalPr).mockImplementation(async () => {
      rows = [];
      return { pr: record("unseen") };
    });
    await user.click(button("Continue"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(host()).toHaveFocus());
  });

  it("comes back with the reason when the row changed", async () => {
    const user = await openList();
    await toStep(user);
    rows = [kept(1, { resume: resumeOf(1, { opId: "op-9" }) }), kept(2)];
    await user.click(button("Continue"));
    expect(
      await screen.findByText(
        "Nothing was continued: “Merge 1” changed after you opened the list. Check it, then try again.",
      ),
    ).toBeInTheDocument();
    expect(toast.info).not.toHaveBeenCalled();
    await waitFor(() => expect(button("Continue…")).toHaveFocus());
  });

  it("toasts the reason when the row is gone", async () => {
    const user = await openList();
    await toStep(user);
    rows = [kept(2)];
    await user.click(button("Continue"));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        "Nothing was continued: “Merge 1” is no longer in this list.",
      ),
    );
    await waitFor(() => expect(options()[0]).toHaveFocus());
  });

  it("says that a record has it by now", async () => {
    rows = [kept(1)];
    vi.mocked(createResumedLocalPr).mockImplementation(async () => {
      rows = [];
      return { namedBy: { title: "Other", status: "open" } };
    });
    const user = await openList();
    await toStep(user);
    await user.click(button("Continue"));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        "A local pull request has the conflict resolution “Merge 1” by now, so no new one was made.",
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it.each([
    [
      "title",
      { title: { text: "x" }, status: "closed" },
      "The closed pull request “Untitled” still has the conflict resolution “Merge 1”, so no new one was made. Reopen it to go on.",
    ],
    [
      "status",
      { title: "Other", status: "constructor" },
      "A local pull request has the conflict resolution “Merge 1” by now, so no new one was made.",
    ],
  ])(
    "says in words that a record with a damaged %s has it",
    async (_what, over, words) => {
      const { worktreePath } = kept(1);
      const damaged = {
        ...record("bad"),
        ...over,
        pendingMerge: { worktreePath },
      };
      putFile("local-prs.json", JSON.stringify({ [REPO]: [damaged] }));
      const real =
        await vi.importActual<typeof import("@/lib/pulls/local")>(
          "@/lib/pulls/local",
        );
      vi.mocked(createResumedLocalPr).mockImplementation(async (...args) => {
        rows = [];
        return real.createResumedLocalPr(...args);
      });
      const user = await openList();
      await toStep(user);
      await user.click(button("Continue"));
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith(words));
    },
  );

  it.each([
    [
      "closed",
      { namedBy: { title: "Other", status: "closed" } },
      "The closed pull request “Other” still has the conflict resolution “Merge 1”, so no new one was made. Reopen it to go on.",
    ],
    [
      "gone branch",
      null,
      `“Merge 1” wasn't continued: feat-1 no longer exists, so this can't be finished.${TAKE_OUT}`,
    ],
    ["failed", new Error("locked"), "Continuing “Merge 1” failed."],
  ] as const)(
    "names the row once the dialog was closed: %s",
    async (_, answer, words) => {
      const gate = deferred<void>();
      vi.mocked(gitBranchMergeStates).mockImplementation(async () => {
        await gate.promise;
        return [{ merged: false, headExists: answer !== null }];
      });
      vi.mocked(createResumedLocalPr).mockImplementation(async () => {
        if (answer === null || answer instanceof Error) throw answer;
        return answer;
      });
      const user = await openList();
      await toStep(user);
      await user.click(button("Continue"));
      await waitFor(() => expect(gitBranchMergeStates).toHaveBeenCalled());
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await act(async () => gate.resolve());
      if (words.startsWith("Continuing")) {
        await waitFor(() => expect(toast.error).toHaveBeenCalled());
        expect(failure()).toEqual(["locked", words]);
      } else
        await waitFor(() => expect(toast.info).toHaveBeenCalledWith(words));
    },
  );

  it.each([
    [
      { merged: true, headExists: true },
      `feat-1 is already part of main, so a pull request for them would be marked merged at once. Nothing was written.${TAKE_OUT}`,
    ],
    [
      { merged: false, headExists: false },
      `feat-1 no longer exists, so this can't be finished.${TAKE_OUT}`,
    ],
  ])("refuses a pair that would end at once (%#)", async (state, words) => {
    vi.mocked(gitBranchMergeStates).mockResolvedValue([state]);
    const user = await openList();
    await toStep(user);
    await user.click(button("Continue"));
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(createResumedLocalPr).not.toHaveBeenCalled();
  });

  it("keeps the step and its text over a failure", async () => {
    vi.mocked(createResumedLocalPr).mockRejectedValue(new Error("locked"));
    const user = await openList();
    const title = await toStep(user);
    await user.type(title, " edited");
    await user.click(button("Continue"));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(failure()).toEqual(["locked", undefined]);
    await pause();
    expect(field("Title")).toHaveValue("Title 1 edited");
    expect(button("Continue")).not.toHaveAttribute("aria-disabled");
  });

  it("holds its fields and its button while it runs, and runs once", async () => {
    const answer = deferred<ResumedLocalPr>();
    vi.mocked(createResumedLocalPr).mockReturnValue(answer.promise);
    const user = await openList();
    const title = await toStep(user);
    fireEvent.submit(title.closest("form") as HTMLFormElement);
    fireEvent.submit(title.closest("form") as HTMLFormElement);
    await waitFor(() => expect(title).toHaveAttribute("readonly"));
    expect(described(button("Continue"))).toBe("Applying this change…");
    expect(described(button("Back"))).toBe("Applying this change…");
    await user.click(button("Back"));
    expect(title).toBeInTheDocument();
    await waitFor(() => expect(createResumedLocalPr).toHaveBeenCalledTimes(1));
    await act(async () => answer.resolve({ pr: record("new") }));
  });

  it("selects nothing once the user has left the repository, or come back to it", async () => {
    for (const away of [true, false]) {
      const answer = deferred<ResumedLocalPr>();
      vi.mocked(createResumedLocalPr).mockClear();
      vi.mocked(createResumedLocalPr).mockReturnValue(answer.promise);
      const user = await openList();
      await toStep(user);
      await user.click(button("Continue"));
      await waitFor(() => expect(createResumedLocalPr).toHaveBeenCalled());
      act(() =>
        useUiStore.setState((s) => ({
          repoPath: away ? "C:/repos/other" : REPO,
          repoVisit: s.repoVisit + 1,
        })),
      );
      await act(async () => answer.resolve({ pr: record("late") }));
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          `Created local PR: Record late${away ? " in demo" : ""}`,
        ),
      );
      await pause();
      expect(useUiStore.getState().selectedPr).toBeNull();
      cleanup();
      act(() => useUiStore.setState({ repoPath: REPO }));
    }
  });
});
