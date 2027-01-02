import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteWorktreeDialog } from "@/features/repository/DeleteWorktreeDialog";
import { PromoteWorktreeDialog } from "@/features/repository/PromoteWorktreeDialog";
import { RemoveRepoDialog } from "@/features/repository/RepoDialogs";
import type { FolderRelease } from "@/features/terminal/session-shells";
import { releaseFolder } from "@/features/terminal/session-shells";
import {
  deleteRepoFolder,
  gitBranches,
  gitDefaultBranch,
  gitOpState,
  gitStatus,
} from "@/lib/git/api";
import type { RepoOpState } from "@/lib/git/types";
import {
  listUserWorktrees,
  pruneWorktrees,
  removeWorktree,
  type UserWorktree,
  type WorktreeRemoveRefusal,
} from "@/lib/git/worktree";
import { isWindows } from "@/lib/hotkeys/binding";
import {
  closeRepoTab,
  closeRepoTabAt,
  type RepoTabEntry,
  type TabSaveFailure,
} from "@/lib/repo-tabs/store";
import type { TaskDef } from "@/lib/scripts/types";
import type { RecentRepo } from "@/lib/settings/api";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import type { AppError } from "@/lib/tauri/invoke";
import { forgetSpy, releaseHandle } from "./folder-release-handle";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => ({
  removeRecent: null as null | ((path: string) => Promise<unknown>),
  tabs: [] as RepoTabEntry[],
  // Whether the tab list was read; the fixture's tabs stand for a read list.
  read: true,
  // The removal's refusal read: nothing certain unless a case says so.
  refusal: vi.fn(
    async (
      _args?: Record<string, unknown>,
    ): Promise<WorktreeRemoveRefusal> => ({
      locked: false,
      lockReason: null,
      dirty: false,
      submodules: false,
    }),
  ),
  // The look for another worktree inside: none unless a case says so.
  nested: vi.fn(
    async (_args?: Record<string, unknown>): Promise<AppError | null> => null,
  ),
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "git_worktree_nested_refusal") return h.nested(args);
      if (cmd === "git_worktree_remove_refusal") return h.refusal(args);
      return actual.invoke(cmd, args);
    }),
  };
});
// `isWindows` is read once at import, and jsdom's empty platform reads as
// neither: a getter lets a case pick the platform the folder spellings need.
const platformIs = vi.hoisted(() => ({ windows: true }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return platformIs.windows;
  },
}));

vi.mock("@/features/terminal/session-shells", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/terminal/session-shells")
  >()),
  releaseFolder: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  deleteRepoFolder: vi.fn(),
  gitBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitOpState: vi.fn(),
  gitStatus: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
  pruneWorktrees: vi.fn(),
  removeWorktree: vi.fn(),
}));
// The recents write is a settings round-trip this file doesn't exercise.
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useRemoveRecentRepo: () => ({
    mutateAsync: (path: string) => h.removeRecent?.(path),
  }),
}));
// The tab list a removal reads, and the store's close; every other export
// stays real, since the UI store's subscribers listen for tab changes.
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  getRepoTabs: vi.fn(() => h.tabs),
  repoTabsRead: vi.fn(() => h.read),
  closeRepoTab: vi.fn(async () => null),
  closeRepoTabAt: vi.fn(async (): Promise<TabSaveFailure> => null),
}));
vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}));

const REPO = "C:/repo";
const WT = "C:/wt/feat";
const MAIN = "C:/repo-main";
const TRASH = isWindows ? "Recycle Bin" : "Trash";

const QUIET_OP_STATE: RepoOpState = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
  editPaused: false,
  rebaseStop: null,
};

let seq = 0;
function task(name: string): TaskDef {
  seq++;
  return {
    id: `t${seq}`,
    name,
    description: "",
    interpreter: "bash",
    source: { kind: "inline", body: "echo hi" },
    args: "",
    argDocs: [],
    confirmBeforeRun: false,
    scope: "global",
    runConfirmedIn: [],
  };
}

function run(
  name: string,
  folder: string,
  status: ActiveRun["status"] = "running",
): ActiveRun {
  seq++;
  return {
    task: task(name),
    args: "",
    token: seq,
    status,
    code: status === "running" ? null : 0,
    folder,
    repoName: "demo",
    startedAt: 0,
    seen: true,
  };
}

function seed(...runs: ActiveRun[]) {
  useTaskRunStore.setState({
    runs: Object.fromEntries(runs.map((r) => [taskFolderKey(r.folder), r])),
  });
}

const worktree = (path: string, isMain = false): UserWorktree => ({
  path,
  branch: isMain ? "main" : "feat",
  head: "a".repeat(40),
  isMain,
  isDetached: false,
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
});

const recent: RecentRepo = {
  path: REPO,
  name: "repo",
  lastOpenedAt: "2026-12-01T00:00:00Z",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderWithClient(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

const deleteLine = (name: string) =>
  `“${name}” is still running in this worktree. Removing the worktree stops it.`;
const promoteLine = (name: string) =>
  `“${name}” is still running in this worktree. Promoting removes the worktree, which stops it.`;
const trashLine = (name: string) =>
  `“${name}” is still running in this folder. Moving the folder to the ${TRASH} stops it.`;
const ANY_LINE = /is still running in this (worktree|folder)/;

beforeEach(() => {
  unmockedCommands.length = 0;
  platformIs.windows = true;
  // A queued answer a failing case left unspent never reaches the next case.
  h.nested.mockReset();
  h.nested.mockResolvedValue(null);
  vi.mocked(gitBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitOpState).mockResolvedValue(QUIET_OP_STATE);
  vi.mocked(gitStatus).mockResolvedValue({
    entries: [],
    branch: { name: "main" },
  } as unknown as Awaited<ReturnType<typeof gitStatus>>);
  vi.mocked(listUserWorktrees).mockResolvedValue([
    worktree(MAIN, true),
    worktree(WT),
  ]);
  vi.mocked(deleteRepoFolder).mockResolvedValue(undefined);
  vi.mocked(releaseFolder).mockImplementation(async (f) => releaseHandle(f));
  forgetSpy.mockImplementation(async () => undefined);
  h.removeRecent = async () => undefined;
  h.tabs = [];
  vi.mocked(closeRepoTab).mockClear();
  vi.mocked(closeRepoTabAt).mockClear();
  h.read = true;
});

afterEach(() => {
  cleanup();
  useTaskRunStore.setState(useTaskRunStore.getInitialState(), true);
  expect(unmockedCommands).toEqual([]);
});

describe("DeleteWorktreeDialog names each task the removal stops", () => {
  const renderDelete = () =>
    renderWithClient(
      <DeleteWorktreeDialog
        repoPath={MAIN}
        worktree={worktree(WT)}
        onClose={() => undefined}
      />,
    );

  it("shows one line per running task in the worktree, nested ones included", async () => {
    seed(run("build", WT), run("test", `${WT}/packages/sub`));
    renderDelete();
    expect(await screen.findByText(deleteLine("build"))).toBeInTheDocument();
    expect(screen.getByText(deleteLine("test"))).toBeInTheDocument();
  });

  it("matches the folder in another case and separator", async () => {
    seed(run("build", "c:\\WT\\Feat"));
    renderDelete();
    expect(await screen.findByText(deleteLine("build"))).toBeInTheDocument();
  });

  it("off Windows, reads a backslash as part of a folder name", async () => {
    platformIs.windows = false;
    seed(run("build", "C:/wt\\feat"));
    renderDelete();
    await screen.findByText("Delete this worktree?");
    expect(screen.queryByText(ANY_LINE)).toBeNull();
  });

  it("shows nothing for a prefix-sibling folder", async () => {
    seed(run("build", `${WT}-2`));
    renderDelete();
    await screen.findByText("Delete this worktree?");
    expect(screen.queryByText(/is still running in this worktree/)).toBeNull();
  });

  it("shows nothing for an exited run, or with no run at all", async () => {
    seed(run("build", WT, "exited"));
    const { unmount } = renderDelete();
    await screen.findByText("Delete this worktree?");
    expect(screen.queryByText(ANY_LINE)).toBeNull();
    unmount();
    seed();
    renderDelete();
    await screen.findByText("Delete this worktree?");
    expect(screen.queryByText(ANY_LINE)).toBeNull();
  });

  it("wraps a long unbroken task name instead of overflowing", async () => {
    const long = "x".repeat(200);
    seed(run(long, WT));
    renderDelete();
    expect(await screen.findByText(deleteLine(long))).toHaveClass(
      "break-words",
    );
  });

  it("a removal git is certain to refuse on a dirty worktree leaves the task running, never runs git, and Force remove stops it first", async () => {
    const user = userEvent.setup();
    seed(run("build", WT));
    h.refusal.mockResolvedValueOnce({
      locked: false,
      lockReason: null,
      dirty: true,
      submodules: false,
    });
    const order: string[] = [];
    vi.mocked(releaseFolder).mockImplementation(async (f) => {
      order.push(`release:${f}`);
      return releaseHandle(f);
    });
    vi.mocked(removeWorktree).mockImplementationOnce(
      async (_r, _p, _b, force) => {
        order.push(`remove:${force}`);
        return {
          branchCleanup: "notRequested",
          branchTip: null,
          branchKeptLocal: null,
          branchUpstream: null,
          branchSession: null,
          tipMoved: null,
        };
      },
    );
    vi.mocked(pruneWorktrees).mockResolvedValue(undefined);
    const onClose = vi.fn();
    renderWithClient(
      <DeleteWorktreeDialog
        repoPath={MAIN}
        worktree={worktree(WT)}
        onClose={onClose}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    expect(
      await screen.findByRole("button", { name: "Force remove" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "This worktree has uncommitted changes. Force-removing discards them.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(deleteLine("build"))).toBeInTheDocument();
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(order).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Force remove" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(order).toEqual([`release:${WT}`, "remove:true"]);
    // The forced retry stops first without reading the refusal.
    expect(h.refusal).toHaveBeenCalledExactlyOnceWith({
      repoPath: MAIN,
      path: WT,
    });
  });
});

describe("DeleteWorktreeDialog names the refusal git gave", () => {
  const LOCKED_LINE = (reason: string) =>
    `This worktree is locked${reason ? ` (${reason})` : ""}. Removing it forces it.`;
  const DIRTY_LINE =
    "This worktree has uncommitted changes. Force-removing discards them.";
  // A folder whose name alone reads as git's lock refusal: the path strip
  // keeps it from deciding the line.
  const LOCK_NAMED = "C:/wt/locked working tree";
  const lockRefusal = (reason: string | null) =>
    reason === null
      ? "fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
      : `fatal: cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`;
  const dirtyRefusal = (path: string) =>
    `fatal: '${path}' contains modified or untracked files, use --force to delete it`;

  const CASES: [string, string, string, string][] = [
    [
      "a lock with git's reason",
      WT,
      lockRefusal("on a USB drive"),
      LOCKED_LINE("on a USB drive"),
    ],
    // The reason runs on to git's "use" line; the dialog's text collapses it.
    [
      "a lock with a two-line reason",
      WT,
      lockRefusal("on a USB drive\nuntil Friday"),
      LOCKED_LINE("on a USB drive until Friday"),
    ],
    // Only git's LAST "use" line closes the reason.
    [
      "a lock whose reason holds git's advice line",
      WT,
      lockRefusal(
        "kept\nuse 'remove -f -f' to override or unlock first\nby ci",
      ),
      LOCKED_LINE("kept use 'remove -f -f' to override or unlock first by ci"),
    ],
    [
      "a lock refusal ending in a newline",
      WT,
      `${lockRefusal("on a USB drive")}\n`,
      LOCKED_LINE("on a USB drive"),
    ],
    ["a lock naming no reason", WT, lockRefusal(null), LOCKED_LINE("")],
    ["a dirty tree", WT, dirtyRefusal(WT), DIRTY_LINE],
    [
      "a dirty tree in a folder named for a lock",
      LOCK_NAMED,
      dirtyRefusal(LOCK_NAMED),
      DIRTY_LINE,
    ],
  ];

  it.each(CASES)(
    "%s on a worktree listed unlocked shows that refusal's line alone",
    async (_name, path, refusal, line) => {
      const user = userEvent.setup();
      vi.mocked(removeWorktree).mockRejectedValueOnce(new Error(refusal));
      renderWithClient(
        <DeleteWorktreeDialog
          repoPath={MAIN}
          worktree={worktree(path)}
          onClose={() => undefined}
        />,
      );
      await user.click(await screen.findByRole("button", { name: "Remove" }));
      expect(
        await screen.findByRole("button", { name: "Force remove" }),
      ).toBeInTheDocument();
      expect(screen.getByText(line)).toBeInTheDocument();
      const other = line === DIRTY_LINE ? /is locked/ : DIRTY_LINE;
      expect(screen.queryByText(other)).toBeNull();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("a worktree listed locked opens on the locked line and Force remove", async () => {
    renderWithClient(
      <DeleteWorktreeDialog
        repoPath={MAIN}
        worktree={{ ...worktree(WT), isLocked: true, lockReason: "in use" }}
        onClose={() => undefined}
      />,
    );
    expect(
      await screen.findByRole("button", { name: "Force remove" }),
    ).toBeInTheDocument();
    expect(screen.getByText(LOCKED_LINE("in use"))).toBeInTheDocument();
    expect(screen.queryByText(DIRTY_LINE)).toBeNull();
  });
});

describe("DeleteWorktreeDialog over another worktree inside the folder", () => {
  const sentenceFor = (inner: string) =>
    `Can't remove the worktree while another one is inside its folder — remove or move the one at ${inner} first.`;
  const nestedAt = (inner: string): AppError => ({
    kind: "invalidArgument",
    message: `invalid argument: ${sentenceFor(inner)}`,
  });
  const openOn = (isLocked: boolean) => {
    const onClose = vi.fn();
    renderWithClient(
      <DeleteWorktreeDialog
        repoPath={MAIN}
        worktree={{ ...worktree(WT), isLocked }}
        onClose={onClose}
      />,
    );
    return onClose;
  };

  // Each folder name is a word the dialog reads git's refusals by.
  const FOLDERS = ["feat", "force-push", "locked-tools", "untracked-x"];

  it.each(FOLDERS)(
    "names %s, stops nothing and offers no force",
    async (folder) => {
      const user = userEvent.setup();
      const inner = `${WT}/.claude/worktrees/${folder}`;
      h.nested.mockResolvedValueOnce(nestedAt(inner));
      const onClose = openOn(false);
      await user.click(await screen.findByRole("button", { name: "Remove" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
      expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(sentenceFor(inner));
      expect(h.nested).toHaveBeenCalledExactlyOnceWith({
        repoPath: MAIN,
        path: WT,
      });
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(pruneWorktrees).not.toHaveBeenCalled();
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Force remove" })).toBeNull();
      expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it("refuses a forced removal too, and leaves the dialog usable", async () => {
    const user = userEvent.setup();
    const inner = `${WT}/.claude/worktrees/feat`;
    h.nested.mockResolvedValueOnce(nestedAt(inner));
    const onClose = openOn(true);
    await user.click(
      await screen.findByRole("button", { name: "Force remove" }),
    );
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(sentenceFor(inner));
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(pruneWorktrees).not.toHaveBeenCalled();
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Force remove" })).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    [false, "Remove"],
    [true, "Force remove"],
  ])(
    "shows the backend's own refusal the same, asked once (forced: %s)",
    async (isLocked, button) => {
      const user = userEvent.setup();
      const inner = `${WT}/.claude/worktrees/force-push`;
      vi.mocked(removeWorktree).mockRejectedValueOnce(nestedAt(inner));
      const onClose = openOn(isLocked);
      await user.click(await screen.findByRole("button", { name: button }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
      expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(sentenceFor(inner));
      expect(removeWorktree).toHaveBeenCalledOnce();
      expect(pruneWorktrees).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: button })).toBeEnabled();
      expect(onClose).not.toHaveBeenCalled();
    },
  );
});

describe("DeleteWorktreeDialog over another worktree at the path by now", () => {
  const shown = { ...worktree(WT), branch: "my/feat", head: "c".repeat(40) };
  const message = `invalid argument: Nothing was removed: the worktree at ${WT} is on locked/force now, and you chose the one on my/feat.`;
  beforeEach(() => {
    h.refusal.mockReset();
    // The other one comes after the page's own look, unless a case says so.
    vi.mocked(listUserWorktrees).mockResolvedValue([shown]);
  });

  const other = { ...shown, branch: "locked/force", head: "d".repeat(40) };
  const detached = { branch: "", isDetached: true };
  it.each<[string, UserWorktree, UserWorktree, string, string]>([
    ["another branch", shown, other, "locked/force", "my/feat"],
    [
      "another commit without a branch",
      { ...shown, ...detached },
      { ...other, ...detached },
      "commit ddddddd",
      "commit ccccccc",
    ],
    [
      "a branch in a detached one's place",
      { ...shown, ...detached },
      shown,
      "my/feat",
      "commit ccccccc",
    ],
  ])(
    "names %s before its files, stops nothing and offers no force",
    async (_name, chosen, there, now, was) => {
      vi.mocked(listUserWorktrees).mockResolvedValue([there]);
      h.refusal.mockResolvedValue({
        locked: false,
        lockReason: null,
        dirty: true,
        submodules: false,
      });
      for (const isLocked of [false, true]) {
        const user = userEvent.setup();
        renderWithClient(
          <DeleteWorktreeDialog
            repoPath={MAIN}
            worktree={{ ...chosen, isLocked }}
            onClose={vi.fn()}
          />,
        );
        const name = isLocked ? "Force remove" : "Remove";
        await user.click(await screen.findByRole("button", { name }));
        await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
        expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
          `Nothing was removed: the worktree at ${WT} is on ${now} now, and you chose the one on ${was}.`,
        );
        expect(screen.getByRole("button", { name })).toBeEnabled();
        cleanup();
        vi.mocked(toast.error).mockClear();
      }
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(pruneWorktrees).not.toHaveBeenCalled();
    },
  );

  // Git names the config file it can't read, and that path can hold any word.
  it.each([
    [false, "Remove"],
    [true, "Force remove"],
  ])(
    "toasts a list that can't be read once, and offers no force (forced: %s)",
    async (isLocked, name) => {
      const failed =
        "fatal: bad config line 1 in file C:/locked/untracked/force/.gitconfig";
      vi.mocked(listUserWorktrees).mockRejectedValue({
        kind: "git",
        message: failed,
        stderr: failed,
        code: 128,
      });
      const user = userEvent.setup();
      const onClose = vi.fn();
      renderWithClient(
        <DeleteWorktreeDialog
          repoPath={MAIN}
          worktree={{ ...shown, isLocked }}
          onClose={onClose}
        />,
      );
      await user.click(await screen.findByRole("button", { name }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
      expect(vi.mocked(toast.error).mock.calls[0][0]).toContain(
        "bad config line 1",
      );
      expect(await screen.findByRole("button", { name })).toBeEnabled();
      const force = screen.queryAllByRole("button", { name: "Force remove" });
      expect(force).toHaveLength(isLocked ? 1 : 0);
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it("toasts the refusal of an unforced removal, and offers no force", async () => {
    const user = userEvent.setup();
    vi.mocked(removeWorktree).mockRejectedValueOnce({
      kind: "invalidArgument",
      message,
    });
    renderWithClient(
      <DeleteWorktreeDialog
        repoPath={MAIN}
        worktree={shown}
        onClose={vi.fn()}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    const { branch, head } = shown;
    expect(vi.mocked(removeWorktree).mock.calls).toStrictEqual([
      [MAIN, WT, null, false, undefined, undefined, { branch, head }],
    ]);
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Force remove" })).toBeNull();
  });

  it("names the worktree it showed to force too, and toasts the refusal", async () => {
    const user = userEvent.setup();
    vi.mocked(removeWorktree)
      .mockRejectedValueOnce(
        new Error(
          `fatal: '${WT}' contains modified or untracked files, use --force to delete it`,
        ),
      )
      .mockRejectedValueOnce({ kind: "invalidArgument", message });
    const onClose = vi.fn();
    renderWithClient(
      <DeleteWorktreeDialog
        repoPath={MAIN}
        worktree={shown}
        onClose={onClose}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    await user.click(
      await screen.findByRole("button", { name: "Force remove" }),
    );
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
      `Nothing was removed: the worktree at ${WT} is on locked/force now, and you chose the one on my/feat.`,
    );
    const { branch, head } = shown;
    expect(vi.mocked(removeWorktree).mock.calls).toStrictEqual([
      [MAIN, WT, null, false, undefined, undefined, { branch, head }],
      [MAIN, WT, null, true, undefined, undefined, { branch, head }],
    ]);
    expect(screen.queryByText(/is locked/)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("PromoteWorktreeDialog names each task the promote stops", () => {
  it("shows its own sentence for a running task in the worktree", async () => {
    seed(run("build", WT), run("lint", `${WT}-2`));
    renderWithClient(
      <PromoteWorktreeDialog
        repoPath={MAIN}
        worktree={worktree(WT)}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText(promoteLine("build"))).toBeInTheDocument();
    expect(screen.queryByText(promoteLine("lint"))).toBeNull();
    expect(screen.queryByText(deleteLine("build"))).toBeNull();
  });
});

describe("RemoveRepoDialog stops tasks only on a move to the trash", () => {
  const renderRemove = (onClose = () => undefined) =>
    renderWithClient(<RemoveRepoDialog repo={recent} onClose={onClose} />);
  const tickTrash = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByRole("checkbox"));

  it("shows the line only while the trash box is ticked, nested runs included", async () => {
    const user = userEvent.setup();
    seed(run("build", REPO), run("serve", `${REPO}/.worktrees/x`));
    renderRemove();
    await screen.findByText(/Remove repo\?/);
    expect(screen.queryByText(ANY_LINE)).toBeNull();
    await tickTrash(user);
    expect(screen.getByText(trashLine("build"))).toBeInTheDocument();
    expect(screen.getByText(trashLine("serve"))).toBeInTheDocument();
    await tickTrash(user);
    expect(screen.queryByText(ANY_LINE)).toBeNull();
  });

  it("releases before the move to the trash and forgets once it landed", async () => {
    const user = userEvent.setup();
    const release = deferred<FolderRelease>();
    const trash = deferred<void>();
    vi.mocked(releaseFolder).mockReturnValueOnce(release.promise);
    vi.mocked(deleteRepoFolder).mockReturnValueOnce(trash.promise);
    const onClose = vi.fn();
    renderRemove(onClose);
    await tickTrash(user);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    // The release is pending: nothing has moved yet.
    expect(deleteRepoFolder).not.toHaveBeenCalled();
    expect(releaseFolder).toHaveBeenCalledWith(REPO);
    release.resolve(releaseHandle(REPO));
    await waitFor(() => expect(deleteRepoFolder).toHaveBeenCalledWith(REPO));
    expect(forgetSpy).not.toHaveBeenCalled();
    trash.resolve();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(forgetSpy).toHaveBeenCalledTimes(1);
    expect(forgetSpy).toHaveBeenCalledWith(REPO);
  });

  it("moves nothing and forgets nothing when the release rejects", async () => {
    const user = userEvent.setup();
    vi.mocked(releaseFolder).mockRejectedValueOnce(
      new Error("Couldn't stop the task"),
    );
    const onClose = vi.fn();
    renderRemove(onClose);
    await tickTrash(user);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(deleteRepoFolder).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("forgets nothing when the move to the trash fails", async () => {
    const user = userEvent.setup();
    vi.mocked(deleteRepoFolder).mockRejectedValueOnce(
      new Error("The folder is in use"),
    );
    renderRemove();
    await tickTrash(user);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(releaseFolder).toHaveBeenCalledWith(REPO);
    expect(forgetSpy).not.toHaveBeenCalled();
  });

  it("releases nothing when the folder stays", async () => {
    const user = userEvent.setup();
    seed(run("build", REPO));
    const onClose = vi.fn();
    renderRemove(onClose);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(deleteRepoFolder).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
  });
});

describe("RemoveRepoDialog closes the removed repository's tab", () => {
  const TAB: RepoTabEntry = {
    identity: "C:/repo/.git",
    path: REPO,
    name: "repo",
  };
  const OTHER: RepoTabEntry = {
    identity: "C:/other/.git",
    path: "C:/other",
    name: "other",
  };
  const MAIN_TAB: RepoTabEntry = {
    identity: "C:/repo-main/.git",
    path: MAIN,
    name: "repo-main",
  };
  const worktreeRow: RecentRepo = {
    path: WT,
    name: "feat",
    lastOpenedAt: "2026-12-01T00:00:00Z",
  };
  const renderRemove = (repo = recent, onClose = () => undefined) =>
    renderWithClient(<RemoveRepoDialog repo={repo} onClose={onClose} />);
  const clickRemove = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByRole("button", { name: "Remove" }));
  const tickTrash = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByRole("checkbox"));
  // The request settled once its finally re-enabled the button.
  const settled = () =>
    waitFor(() =>
      expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled(),
    );
  const deferWrite = () => {
    const write = deferred<void>();
    const calls = vi.fn((_path: string) => write.promise);
    h.removeRecent = calls;
    return { write, calls };
  };

  afterEach(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
  });

  it("closes the tab once, only after the recents write resolved", async () => {
    const user = userEvent.setup();
    h.tabs = [OTHER, TAB];
    const { write, calls } = deferWrite();
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(calls).toHaveBeenCalledWith(REPO));
    expect(closeRepoTab).not.toHaveBeenCalled();
    write.resolve();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith("C:/repo/.git");
  });

  it("matches the tab's folder in another case and separator", async () => {
    const user = userEvent.setup();
    h.tabs = [{ ...TAB, path: "c:\\REPO" }];
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith("C:/repo/.git");
  });

  it("closes the tab after a move to the trash landed", async () => {
    const user = userEvent.setup();
    h.tabs = [TAB];
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await tickTrash(user);
    await clickRemove(user);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(deleteRepoFolder).toHaveBeenCalledWith(REPO);
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith("C:/repo/.git");
  });

  it("closes no tab when none shows the removed folder", async () => {
    const user = userEvent.setup();
    h.tabs = [OTHER];
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTab).not.toHaveBeenCalled();
  });

  it("keeps the repository's tab when a linked worktree's row is removed", async () => {
    const user = userEvent.setup();
    h.tabs = [MAIN_TAB];
    const onClose = vi.fn();
    renderRemove(worktreeRow, onClose);
    await clickRemove(user);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTab).not.toHaveBeenCalled();
  });

  it.each([
    ["the recents write rejects", false, false],
    ["the move to the trash fails", true, true],
    ["the recents write rejects after the trash", true, false],
  ])("closes no tab when %s", async (_name, trash, trashFails) => {
    const user = userEvent.setup();
    h.tabs = [TAB];
    if (trashFails) {
      vi.mocked(deleteRepoFolder).mockRejectedValueOnce(
        new Error("The folder is in use"),
      );
    } else {
      h.removeRecent = async () => {
        throw new Error("Couldn't save settings");
      };
    }
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    if (trash) await tickTrash(user);
    await clickRemove(user);
    await settled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(closeRepoTab).not.toHaveBeenCalled();
  });

  it("closes no tab when the release rejects", async () => {
    const user = userEvent.setup();
    h.tabs = [TAB];
    const calls = vi.fn(async (_path: string) => undefined);
    h.removeRecent = calls;
    vi.mocked(releaseFolder).mockRejectedValueOnce(
      new Error("Couldn't stop the task"),
    );
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await tickTrash(user);
    await clickRemove(user);
    await settled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(deleteRepoFolder).not.toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(closeRepoTab).not.toHaveBeenCalled();
  });

  it("closes the on-screen repository and its tab", async () => {
    const user = userEvent.setup();
    useUiStore.setState({ repoPath: REPO, repoName: "repo" });
    h.tabs = [TAB];
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(useUiStore.getState().repoPath).toBeNull();
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith("C:/repo/.git");
  });

  it("still closes the tab when the dialog unmounts before the write settles", async () => {
    const user = userEvent.setup();
    useUiStore.setState({ repoPath: REPO, repoName: "repo" });
    h.tabs = [TAB];
    const { write, calls } = deferWrite();
    const { unmount } = renderRemove();
    await clickRemove(user);
    await waitFor(() => expect(calls).toHaveBeenCalledWith(REPO));
    unmount();
    write.resolve();
    await waitFor(() =>
      expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith("C:/repo/.git"),
    );
  });

  it.each([
    ["re-pointed to another repository", [OTHER]],
    ["closed", []],
    [
      "re-homed to another folder",
      [{ ...TAB, path: "C:/moved", name: "moved" }],
    ],
  ])(
    "closes no tab that was %s during the write",
    async (_name, after: RepoTabEntry[]) => {
      const user = userEvent.setup();
      h.tabs = [TAB];
      const { write, calls } = deferWrite();
      const onClose = vi.fn();
      renderRemove(recent, onClose);
      await clickRemove(user);
      await waitFor(() => expect(calls).toHaveBeenCalledWith(REPO));
      h.tabs = after;
      write.resolve();
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(closeRepoTab).not.toHaveBeenCalled();
    },
  );

  it("closes no tab healed to another identity at the same folder during the write", async () => {
    const user = userEvent.setup();
    h.tabs = [TAB];
    const { write, calls } = deferWrite();
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(calls).toHaveBeenCalledWith(REPO));
    h.tabs = [{ ...TAB, identity: "C:/healed/.git" }];
    write.resolve();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTab).not.toHaveBeenCalled();
  });

  it("closes no tab the repository gained during the write", async () => {
    const user = userEvent.setup();
    const { write, calls } = deferWrite();
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(calls).toHaveBeenCalledWith(REPO));
    h.tabs = [TAB];
    write.resolve();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTab).not.toHaveBeenCalled();
  });
  it("Remove... before the tab list was read queues a close by folder", async () => {
    const user = userEvent.setup();
    h.read = false;
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTabAt).toHaveBeenCalledWith(REPO);
    expect(closeRepoTabAt).toHaveBeenCalledTimes(1);
    expect(closeRepoTab).not.toHaveBeenCalled();
  });

  it("a failed save of the queued close shows no notice", async () => {
    const user = userEvent.setup();
    h.read = false;
    const error = new Error("Couldn't save the tab list");
    vi.mocked(closeRepoTabAt).mockResolvedValueOnce({ error });
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTabAt).toHaveBeenCalledWith(REPO);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a failed removal before the tab list was read queues nothing", async () => {
    const user = userEvent.setup();
    h.read = false;
    h.removeRecent = async () => {
      throw new Error("Couldn't save settings");
    };
    renderRemove();
    await clickRemove(user);
    await settled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(closeRepoTabAt).not.toHaveBeenCalled();
  });

  it("a pinned tab closes by its identity, never by folder", async () => {
    const user = userEvent.setup();
    h.tabs = [TAB];
    // Unread too, so only the pin keeps the close by folder from queuing.
    h.read = false;
    const onClose = vi.fn();
    renderRemove(recent, onClose);
    await clickRemove(user);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(closeRepoTab).toHaveBeenCalledExactlyOnceWith("C:/repo/.git");
    expect(closeRepoTabAt).not.toHaveBeenCalled();
  });
});
