import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RenameWorktreeDialog } from "@/features/repository/WorktreesDialog";
import type { FolderRelease } from "@/features/terminal/session-shells";
import { releaseFolder } from "@/features/terminal/session-shells";
import {
  cleanedUserWorktreesOptions,
  useMoveUserWorktree,
} from "@/lib/git/queries";
import {
  listUserWorktrees,
  moveUserWorktree,
  type UserWorktree,
} from "@/lib/git/worktree";
import type { TaskDef } from "@/lib/scripts/types";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import {
  isWorktreePromoting,
  WORKTREE_PROMOTING_MESSAGE,
} from "@/lib/stores/worktree-removal";
import { forgetSpy, releaseHandle } from "./folder-release-handle";
import { unmockedCommands } from "./setup";

// `isWindows` is read once at import, and jsdom's empty platform reads as
// neither: these cases spell Windows folders with backslashes.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return true;
  },
}));
vi.mock("@/features/terminal/session-shells", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/terminal/session-shells")
  >()),
  releaseFolder: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
  moveUserWorktree: vi.fn(async () => undefined),
}));
vi.mock("@/lib/stores/worktree-removal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/worktree-removal")>()),
  isWorktreePromoting: vi.fn(() => false),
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
const NEW_WT = "C:/wt/feat-new";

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

const worktree = (path: string): UserWorktree => ({
  path,
  branch: "feat",
  head: "a".repeat(40),
  isMain: false,
  isDetached: false,
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function renderWithClient(ui: ReactNode) {
  const qc = client();
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

const moveLine = (name: string) =>
  `“${name}” is still running in this worktree. Renaming the worktree stops it.`;
const ANY_LINE = /is still running in this worktree/;

beforeEach(() => {
  unmockedCommands.length = 0;
  vi.mocked(releaseFolder).mockImplementation(async (f) => releaseHandle(f));
  forgetSpy.mockImplementation(async () => undefined);
  vi.mocked(moveUserWorktree).mockImplementation(async () => undefined);
  vi.mocked(isWorktreePromoting).mockImplementation(() => false);
});

afterEach(() => {
  cleanup();
  useTaskRunStore.setState(useTaskRunStore.getInitialState(), true);
  expect(unmockedCommands).toEqual([]);
});

describe("useMoveUserWorktree stops what runs inside before the move", () => {
  const renderMove = (qc = client()) => {
    return renderHook(() => useMoveUserWorktree(REPO), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
  };

  it("awaits the release, then moves, then forgets the OLD folder once", async () => {
    const release = deferred<FolderRelease>();
    const move = deferred<void>();
    vi.mocked(releaseFolder).mockImplementation(() => release.promise);
    vi.mocked(moveUserWorktree).mockImplementation(() => move.promise);
    const { result } = renderMove();

    let done!: Promise<void>;
    act(() => {
      done = result.current.mutateAsync({ from: WT, to: NEW_WT });
    });
    await waitFor(() => expect(releaseFolder).toHaveBeenCalledWith(WT));
    expect(moveUserWorktree).not.toHaveBeenCalled();

    await act(async () => release.resolve(releaseHandle(WT)));
    await waitFor(() =>
      expect(moveUserWorktree).toHaveBeenCalledWith(REPO, WT, NEW_WT),
    );
    expect(forgetSpy).not.toHaveBeenCalled();

    await act(async () => {
      move.resolve();
      await done;
    });
    expect(forgetSpy).toHaveBeenCalledTimes(1);
    expect(forgetSpy).toHaveBeenCalledWith(WT);
    expect(forgetSpy).not.toHaveBeenCalledWith(NEW_WT);
    expect(releaseFolder).toHaveBeenCalledTimes(1);
  });

  it.each(["lands", "fails"] as const)(
    "stops and moves nothing before its own cleanup, sent once a running one %s",
    async (end) => {
      const clean = deferred<UserWorktree[]>();
      const own = deferred<UserWorktree[]>();
      vi.mocked(listUserWorktrees).mockClear().mockReturnValueOnce(own.promise);
      const qc = client();
      void qc.prefetchQuery({
        ...cleanedUserWorktreesOptions(REPO),
        queryFn: () => clean.promise,
      });
      const { result } = renderMove(qc);
      let done!: Promise<void>;
      act(() => {
        done = result.current.mutateAsync({ from: WT, to: NEW_WT });
      });
      const waits = async (sent: number) => {
        await act(() => new Promise<void>((r) => setTimeout(r, 30)));
        expect(listUserWorktrees).toHaveBeenCalledTimes(sent);
        expect(releaseFolder).not.toHaveBeenCalled();
        expect(moveUserWorktree).not.toHaveBeenCalled();
      };
      await waits(0);
      await act(async () => {
        if (end === "lands") clean.resolve([]);
        else clean.reject(new Error("prune failed"));
      });
      await waits(1);
      await act(async () => {
        own.resolve([]);
        await done;
      });
      expect(releaseFolder).toHaveBeenCalledTimes(1);
      expect(moveUserWorktree).toHaveBeenCalledWith(REPO, WT, NEW_WT);
    },
  );

  it("sends its own cleanup over a fresh one, and stops nothing before it", async () => {
    const clean = deferred<UserWorktree[]>();
    vi.mocked(listUserWorktrees).mockClear().mockReturnValueOnce(clean.promise);
    const qc = client();
    qc.setQueryData(cleanedUserWorktreesOptions(REPO).queryKey, []);
    const { result } = renderMove(qc);
    let done!: Promise<void>;
    act(() => {
      done = result.current.mutateAsync({ from: WT, to: NEW_WT });
    });
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(vi.mocked(listUserWorktrees).mock.calls).toEqual([
      [REPO, { prune: true }],
    ]);
    expect(releaseFolder).not.toHaveBeenCalled();
    await act(async () => {
      clean.resolve([]);
      await done;
    });
    expect(moveUserWorktree).toHaveBeenCalledWith(REPO, WT, NEW_WT);
  });

  it("a rejected release never moves and rejects with that error", async () => {
    const boom = new Error("stop failed");
    vi.mocked(releaseFolder).mockRejectedValue(boom);
    const { result } = renderMove();
    await act(async () => {
      await expect(
        result.current.mutateAsync({ from: WT, to: NEW_WT }),
      ).rejects.toBe(boom);
    });
    expect(moveUserWorktree).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
  });

  it("a rejected move forgets nothing", async () => {
    const refused = new Error("target exists");
    vi.mocked(moveUserWorktree).mockRejectedValue(refused);
    const { result } = renderMove();
    await act(async () => {
      await expect(
        result.current.mutateAsync({ from: WT, to: NEW_WT }),
      ).rejects.toBe(refused);
    });
    expect(releaseFolder).toHaveBeenCalledTimes(1);
    expect(forgetSpy).not.toHaveBeenCalled();
  });
});

describe("RenameWorktreeDialog names each task the rename stops", () => {
  const onClose = vi.fn();
  const renderRename = (wt: UserWorktree | null = worktree(WT)) =>
    renderWithClient(
      <RenameWorktreeDialog repoPath={REPO} worktree={wt} onClose={onClose} />,
    );

  it("shows one line per running task in the worktree, nested ones included, after the form", async () => {
    seed(run("build", WT), run("test", `${WT}/packages/sub`));
    renderRename();
    const build = await screen.findByText(moveLine("build"));
    expect(screen.getByText(moveLine("test"))).toBeInTheDocument();
    expect(build.tagName).toBe("P");
    expect(build).toHaveClass("text-xs", "text-warning", "break-words");
    const input = screen.getByLabelText("Folder name");
    expect(
      input.compareDocumentPosition(build) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("matches the folder in another case and separator", async () => {
    seed(run("build", "c:\\WT\\Feat"));
    renderRename();
    expect(await screen.findByText(moveLine("build"))).toBeInTheDocument();
  });

  it("shows nothing for a prefix-sibling folder, an exited run, or no run", async () => {
    seed(run("build", `${WT}-2`), run("lint", WT, "exited"));
    const { unmount } = renderRename();
    await screen.findByText("Rename worktree");
    expect(screen.queryByText(ANY_LINE)).toBeNull();
    unmount();
    seed();
    renderRename();
    await screen.findByText("Rename worktree");
    expect(screen.queryByText(ANY_LINE)).toBeNull();
  });

  it("wraps a long unbroken task name instead of overflowing", async () => {
    const long = "x".repeat(200);
    seed(run(long, WT));
    renderRename();
    expect(await screen.findByText(moveLine(long))).toHaveClass("break-words");
  });

  it("holds Rename pending through the release and the move, then toasts and closes", async () => {
    const user = userEvent.setup();
    seed(run("build", WT));
    const order: string[] = [];
    const release = deferred<FolderRelease>();
    const move = deferred<void>();
    vi.mocked(releaseFolder).mockImplementation((f) => {
      order.push(`release:${f}`);
      return release.promise;
    });
    vi.mocked(moveUserWorktree).mockImplementation((_r, from, to) => {
      order.push(`move:${from}->${to}`);
      return move.promise;
    });
    renderRename();
    const input = await screen.findByLabelText("Folder name");
    await user.clear(input);
    await user.type(input, "feat-new");
    await user.click(screen.getByRole("button", { name: /^Rename$/ }));

    await waitFor(() => expect(order).toEqual([`release:${WT}`]));
    expect(screen.getByRole("button", { name: /Rename$/ })).toBeDisabled();

    await act(async () => release.resolve(releaseHandle(WT)));
    await waitFor(() =>
      expect(order).toEqual([`release:${WT}`, `move:${WT}->${NEW_WT}`]),
    );
    expect(screen.getByRole("button", { name: /Rename$/ })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => move.resolve());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith("Renamed to feat-new");
    expect(forgetSpy).toHaveBeenCalledWith(WT);
  });

  it("a second Enter while the release runs starts no second rename", async () => {
    const user = userEvent.setup();
    seed(run("build", WT));
    const release = deferred<FolderRelease>();
    vi.mocked(releaseFolder).mockImplementation(() => release.promise);
    renderRename();
    const input = await screen.findByLabelText("Folder name");
    await user.clear(input);
    await user.type(input, "feat-new{Enter}{Enter}");

    await waitFor(() => expect(releaseFolder).toHaveBeenCalledTimes(1));
    await user.type(input, "{Enter}");
    expect(releaseFolder).toHaveBeenCalledTimes(1);
    expect(moveUserWorktree).not.toHaveBeenCalled();

    await act(async () => release.resolve(releaseHandle(WT)));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(releaseFolder).toHaveBeenCalledTimes(1);
    expect(moveUserWorktree).toHaveBeenCalledTimes(1);
    expect(moveUserWorktree).toHaveBeenCalledWith(REPO, WT, NEW_WT);
  });

  it("two submits in one task, before the pending render lands, start one rename", async () => {
    const user = userEvent.setup();
    const release = deferred<FolderRelease>();
    vi.mocked(releaseFolder).mockImplementation(() => release.promise);
    renderRename();
    const input = await screen.findByLabelText("Folder name");
    await user.clear(input);
    await user.type(input, "feat-new");
    const form = (input as HTMLInputElement).form;
    if (!form) throw new Error("the name input sits in no form");
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });

    await act(async () => release.resolve(releaseHandle(WT)));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(releaseFolder).toHaveBeenCalledTimes(1);
    expect(moveUserWorktree).toHaveBeenCalledTimes(1);
  });

  it("a rejected release toasts the error, keeps the dialog open and moves nothing", async () => {
    const user = userEvent.setup();
    seed(run("build", WT));
    vi.mocked(releaseFolder).mockRejectedValue(new Error("stop failed"));
    renderRename();
    const input = await screen.findByLabelText("Folder name");
    await user.clear(input);
    await user.type(input, "feat-new{Enter}");

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(moveUserWorktree).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("Rename worktree")).toBeInTheDocument();
    expect(screen.getByText(moveLine("build"))).toBeInTheDocument();
  });

  it("refuses a promoting worktree before anything stops", async () => {
    const user = userEvent.setup();
    seed(run("build", WT));
    vi.mocked(isWorktreePromoting).mockImplementation(() => true);
    renderRename();
    const input = await screen.findByLabelText("Folder name");
    await user.clear(input);
    await user.type(input, "feat-new{Enter}");

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(WORKTREE_PROMOTING_MESSAGE),
    );
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(moveUserWorktree).not.toHaveBeenCalled();
  });
});
