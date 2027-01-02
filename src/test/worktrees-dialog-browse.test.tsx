import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { WorktreesDialog } from "@/features/repository/WorktreesDialog";
import {
  composePickedPath,
  isAbsolutePath,
} from "@/features/repository/worktree-paths";
import { gitBranches, validateRepo } from "@/lib/git/api";
import { cleanedUserWorktreesOptions, worktreeKey } from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";
import {
  addUserWorktree,
  listUserWorktrees,
  lockWorktree,
  moveUserWorktree,
  removeWorktree,
  type UserWorktree,
  worktreeRemoveRefusal,
} from "@/lib/git/worktree";
import {
  deriveDefaultWorktreePath,
  folderKey,
  isBareMainRow,
  rowAtPath,
  sameCheckout,
} from "@/lib/git/worktree-default-path";
import { queryClient } from "@/lib/query-client";
import { listSessions } from "./branch-sessions";
import { summary } from "./fixtures/agent/summaries";
import { releaseHandle } from "./folder-release-handle";
import { unmockedCommands } from "./setup";

/** The refusal read with every axis unknown, as over a folder without a record. */
const DOUBT = vi.hoisted(() => ({
  locked: null,
  lockReason: null,
  dirty: null,
  submodules: null,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranches: vi.fn(async () => []),
  // Shell reads these cases never need answered.
  gitStatus: vi.fn(() => new Promise(() => undefined)),
  gitDefaultBranch: vi.fn(() => new Promise(() => undefined)),
  gitOpState: vi.fn(() => new Promise(() => undefined)),
  // The first call of a promote.
  validateRepo: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  addUserWorktree: vi.fn(async () => undefined),
  listUserWorktrees: vi.fn(),
  lockWorktree: vi.fn(async () => undefined),
  moveUserWorktree: vi.fn(async () => undefined),
  pruneWorktrees: vi.fn(async () => undefined),
  removeWorktree: vi.fn(),
  worktreeNestedRefusal: vi.fn(async () => null),
  worktreeRemoveRefusal: vi.fn(async () => DOUBT),
}));
vi.mock("@/features/terminal/session-shells", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/terminal/session-shells")
  >()),
  releaseFolder: vi.fn(async (folder: string) => releaseHandle(folder)),
}));
// The fixtures are Windows paths, so absolute-path checks answer as Windows.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  isWindows: true,
}));

const REPO = "C:/repos/demo";

const MAIN: UserWorktree = {
  path: REPO,
  branch: "main",
  head: "a".repeat(40),
  isMain: true,
  isDetached: false,
  isLocked: false,
  lockReason: "",
} as UserWorktree;

beforeEach(() => {
  vi.mocked(listUserWorktrees).mockResolvedValue([MAIN]);
  vi.mocked(openDialog).mockReset();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

async function openCreate() {
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <WorktreesDialog repoPath={REPO} open onOpenChange={() => undefined} />
    </QueryClientProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Add worktree" }));
  const branch = screen.getByLabelText("Branch name");
  const folder = screen.getByLabelText("Folder") as HTMLInputElement;
  const browse = screen.getByRole("button", {
    name: "Browse for the folder to create it in",
  });
  return { user, branch, folder, browse };
}

async function setBranch(
  user: ReturnType<typeof userEvent.setup>,
  input: HTMLElement,
  name: string,
) {
  await user.clear(input);
  await user.type(input, name);
}

/** The sighted text of `el`: PathText's sr-only name copy removed. */
function shownText(el: Element | null): string {
  if (!el) return "";
  const copy = el.cloneNode(true) as Element;
  for (const sr of copy.querySelectorAll(".sr-only")) sr.remove();
  return copy.textContent ?? "";
}

describe("the cleanup of missing worktrees", () => {
  const cleaning = () =>
    vi.mocked(listUserWorktrees).mock.calls.filter(([, o]) => o.prune);
  const CLEANS = [REPO, { prune: true }];

  it("runs as the manager opens, and not as its form does, even over an older one", async () => {
    vi.mocked(listUserWorktrees).mockClear();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const dialog = (open: boolean) => (
      <QueryClientProvider client={client}>
        <WorktreesDialog
          repoPath={REPO}
          open={open}
          onOpenChange={() => undefined}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(dialog(false));
    expect(listUserWorktrees).not.toHaveBeenCalled();
    rerender(dialog(true));
    const add = await screen.findByRole("button", { name: "Add worktree" });
    await waitFor(() => expect(cleaning()).toEqual([CLEANS]));
    const { queryKey } = cleanedUserWorktreesOptions(REPO);
    await waitFor(() => expect(client.getQueryData(queryKey)).toEqual([MAIN]));
    client.setQueryData(queryKey, [MAIN], { updatedAt: Date.now() - 31_000 });
    fireEvent.click(add);
    await screen.findByLabelText("Branch name");
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(cleaning()).toEqual([CLEANS]);
  });

  const OTHER = "C:/repos/other";
  const OTHER_CLEANS = [OTHER, { prune: true }];
  const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));

  /** The dialog open on `REPO`, and a switch that lands under it. */
  async function renderOpen() {
    vi.mocked(listUserWorktrees).mockClear();
    vi.mocked(addUserWorktree).mockClear();
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const dialog = (repo: string) => (
      <QueryClientProvider client={client}>
        <WorktreesDialog repoPath={repo} open onOpenChange={() => undefined} />
      </QueryClientProvider>
    );
    const { rerender } = render(dialog(REPO));
    await waitFor(() => expect(cleaning()).toEqual([CLEANS]));
    return { user, land: () => rerender(dialog(OTHER)) };
  }

  /** `OTHER` lists `rows`; its cleaning read waits until the test ends it. */
  function holdOtherCleaning(rows: UserWorktree[]) {
    let clean: () => void = () => undefined;
    vi.mocked(listUserWorktrees).mockImplementation(async (repo, opts) => {
      if (repo !== OTHER) return [MAIN];
      if (opts.prune)
        await new Promise<void>((resolve) => {
          clean = resolve;
        });
      return rows;
    });
    return () => clean();
  }

  it("runs ahead of the move for a rename in a list that a repository landed under", async () => {
    const { user, land } = await renderOpen();
    vi.mocked(moveUserWorktree).mockClear();
    const linked = { ...MAIN, path: "C:/wt/feat", branch: "feat" };
    const clean = holdOtherCleaning([
      { ...MAIN, path: OTHER },
      { ...linked, isMain: false },
    ]);
    land();
    await user.click(
      await screen.findByRole("button", { name: "Actions for feat" }),
    );
    expect(cleaning()).toEqual([CLEANS]);
    await user.click(await screen.findByRole("menuitem", { name: "Rename…" }));
    const name = await screen.findByLabelText("Folder name");
    await user.clear(name);
    await user.type(name, "feat-new{Enter}");
    await tick();
    expect(cleaning()).toEqual([CLEANS, OTHER_CLEANS]);
    expect(moveUserWorktree).not.toHaveBeenCalled();
    await act(async () => clean());
    await waitFor(() =>
      expect(vi.mocked(moveUserWorktree).mock.calls).toEqual([
        [OTHER, "C:/wt/feat", "C:/wt/feat-new"],
      ]),
    );
  });

  it.each(["create", "rename"] as const)(
    "runs again ahead of a %s, over a fresh one",
    async (act_) => {
      const linked = { ...MAIN, path: "C:/wt/feat", branch: "feat" };
      const rows = [MAIN, { ...linked, isMain: false }];
      vi.mocked(listUserWorktrees).mockResolvedValue(rows);
      vi.mocked(moveUserWorktree).mockClear();
      const { user } = await renderOpen();
      await screen.findByRole("button", { name: "Actions for feat" });
      if (act_ === "create") {
        await user.click(screen.getByRole("button", { name: "Add worktree" }));
        await user.type(screen.getByLabelText("Branch name"), "feat/login");
      }
      await tick();
      expect(cleaning()).toEqual([CLEANS]);
      let clean: () => void = () => undefined;
      vi.mocked(listUserWorktrees).mockImplementation(async (_repo, opts) => {
        if (opts.prune)
          await new Promise<void>((resolve) => {
            clean = resolve;
          });
        return rows;
      });
      const write = act_ === "create" ? addUserWorktree : moveUserWorktree;
      if (act_ === "create")
        await user.click(
          screen.getByRole("button", { name: "Create worktree" }),
        );
      else {
        await user.click(
          screen.getByRole("button", { name: "Actions for feat" }),
        );
        await user.click(
          await screen.findByRole("menuitem", { name: "Rename…" }),
        );
        const name = await screen.findByLabelText("Folder name");
        await user.clear(name);
        await user.type(name, "feat-new{Enter}");
      }
      await tick();
      expect(cleaning()).toEqual([CLEANS, CLEANS]);
      expect(write).not.toHaveBeenCalled();
      await act(async () => clean());
      await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    },
  );

  it("doesn't run for a repository that landed under the list", async () => {
    const { land } = await renderOpen();
    land();
    await tick();
    expect(listUserWorktrees).toHaveBeenCalledWith(OTHER, { prune: false });
    expect(cleaning()).toEqual([CLEANS]);
  });

  it("doesn't run for the list that a create started before the switch returns to", async () => {
    const { user, land } = await renderOpen();
    await user.click(screen.getByRole("button", { name: "Add worktree" }));
    await user.type(screen.getByLabelText("Branch name"), "feat/login");
    let added: () => void = () => undefined;
    vi.mocked(addUserWorktree).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          added = () => resolve(undefined);
        }),
    );
    await user.click(screen.getByRole("button", { name: "Create worktree" }));
    await waitFor(() => expect(addUserWorktree).toHaveBeenCalledTimes(1));
    expect(vi.mocked(addUserWorktree).mock.calls[0][0]).toBe(REPO);
    land();
    await act(async () => added());
    await screen.findByRole("button", { name: "Add worktree" });
    await tick();
    expect(cleaning().filter(([path]) => path === OTHER)).toEqual([]);
  });

  it("runs ahead of the add for a repository that landed under the form", async () => {
    const { user, land } = await renderOpen();
    await user.click(screen.getByRole("button", { name: "Add worktree" }));
    await user.type(screen.getByLabelText("Branch name"), "feat/login");
    const clean = holdOtherCleaning([{ ...MAIN, path: OTHER }]);
    land();
    await tick();
    expect(cleaning()).toEqual([CLEANS]);
    await user.click(screen.getByRole("button", { name: "Create worktree" }));
    await tick();
    expect(cleaning()).toEqual([CLEANS, OTHER_CLEANS]);
    expect(addUserWorktree).not.toHaveBeenCalled();
    await act(async () => clean());
    await waitFor(() => expect(addUserWorktree).toHaveBeenCalledTimes(1));
    expect(vi.mocked(addUserWorktree).mock.calls[0].slice(0, 3)).toEqual([
      OTHER,
      ".gitdesktop/worktrees/feat-login",
      "feat/login",
    ]);
  });
});

describe("Delete worktree over a cleanup that dropped the row", () => {
  const FEAT: UserWorktree = {
    ...MAIN,
    path: "D:/wt/feat",
    branch: "feat",
    isMain: false,
  };
  const leftover = (holds: "empty" | "files") =>
    vi.mocked(worktreeRemoveRefusal).mockResolvedValue({
      ...DOUBT,
      leftover: holds,
    });

  /** The manager open on a cached list that still holds the row, its cleanup
   *  running, and the row's confirm open. */
  async function confirmDuringCleanup() {
    vi.mocked(removeWorktree).mockReset();
    let land!: (rows: UserWorktree[]) => void;
    const held = new Promise<UserWorktree[]>((r) => {
      land = r;
    });
    vi.mocked(listUserWorktrees).mockImplementation(async (_repo, { prune }) =>
      prune ? held : [MAIN],
    );
    // The app's own client, which the removal store settles in.
    queryClient.clear();
    onTestFinished(() => {
      vi.mocked(worktreeRemoveRefusal).mockResolvedValue(DOUBT);
      queryClient.clear();
    });
    queryClient.setQueryData(worktreeKey(REPO), [MAIN, FEAT]);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={queryClient}>
        <WorktreesDialog repoPath={REPO} open onOpenChange={() => undefined} />
      </QueryClientProvider>,
    );
    const remove = () => screen.findByRole("button", { name: "Remove" });
    const confirm = async () => {
      await user.click(
        await screen.findByRole("button", { name: "Actions for feat" }),
      );
      await user.click(
        await screen.findByRole("menuitem", { name: /^Delete worktree/ }),
      );
      await remove();
    };
    await confirm();
    return {
      user,
      confirm,
      press: async () => user.click(await remove()),
      land: (rows: UserWorktree[]) =>
        act(async () => {
          land(rows);
          await new Promise((r) => setTimeout(r, 20));
        }),
    };
  }

  const OUTCOME = {
    branchCleanup: "notRequested" as const,
    branchTip: null,
    branchKeptLocal: null,
    branchUpstream: null,
    branchSession: null,
    tipMoved: null,
  };
  const forces = () =>
    vi
      .mocked(removeWorktree)
      .mock.calls.map(([, path, , force]) => [path, force]);

  it("takes the row off the list, and asks before it forces a folder that holds files", async () => {
    leftover("files");
    const { user, press, land } = await confirmDuringCleanup();
    await land([MAIN]);
    expect(
      screen.queryByRole("button", { name: "Actions for feat", hidden: true }),
    ).toBeNull();
    await press();
    const force = await screen.findByRole("button", { name: "Force remove" });
    expect(removeWorktree).not.toHaveBeenCalled();
    vi.mocked(removeWorktree).mockResolvedValueOnce(OUTCOME);
    await user.click(force);
    await waitFor(() => expect(forces()).toEqual([[FEAT.path, true]]));
  });

  it("asks as well when the look failed and the removal itself refuses", async () => {
    const { user, press, land } = await confirmDuringCleanup();
    await land([MAIN]);
    vi.mocked(worktreeRemoveRefusal).mockRejectedValue(
      new Error("look failed"),
    );
    const refusal = `fatal: '${FEAT.path}' contains modified or untracked files, use --force to delete it`;
    vi.mocked(removeWorktree)
      .mockRejectedValueOnce({
        kind: "git",
        message: refusal,
        code: 128,
        stderr: refusal,
      })
      .mockResolvedValueOnce(OUTCOME);
    await press();
    await user.click(
      await screen.findByRole("button", { name: "Force remove" }),
    );
    await waitFor(() =>
      expect(forces()).toEqual([
        [FEAT.path, false],
        [FEAT.path, true],
      ]),
    );
  });

  it("removes a folder without a file unasked", async () => {
    leftover("empty");
    const { press, land } = await confirmDuringCleanup();
    await land([MAIN]);
    vi.mocked(removeWorktree).mockResolvedValueOnce(OUTCOME);
    await press();
    await waitFor(() => expect(forces()).toEqual([[FEAT.path, false]]));
  });

  it("asks again over the rest that its own failed removal left", async () => {
    const { press, land } = await confirmDuringCleanup();
    await land([MAIN, FEAT]);
    vi.mocked(removeWorktree).mockRejectedValueOnce({
      kind: "command",
      message: "folder held",
    });
    await press();
    await waitFor(() => expect(removeWorktree).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Force remove" })).toBeNull();
    // Git dropped the record before its delete of the folder failed.
    leftover("files");
    await press();
    await screen.findByRole("button", { name: "Force remove" });
    expect(forces()).toEqual([[FEAT.path, false]]);
  });
});

describe("a dialog that names a worktree, as another repository lands", () => {
  const OTHER = "C:/repos/other";
  const FEAT: UserWorktree = {
    ...MAIN,
    path: "D:/wt/feat",
    branch: "feat",
    isMain: false,
  };
  const writes = [removeWorktree, moveUserWorktree, lockWorktree, validateRepo];

  async function openOver(item: RegExp, title: string) {
    for (const write of writes) vi.mocked(write).mockClear();
    vi.mocked(listUserWorktrees).mockImplementation(async (repo) => [
      { ...MAIN, path: repo },
      ...(repo === REPO ? [FEAT] : [{ ...FEAT, path: "D:/wt/other" }]),
    ]);
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = (repo: string) => (
      <QueryClientProvider client={client}>
        <WorktreesDialog repoPath={repo} open onOpenChange={() => undefined} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(REPO));
    const open = async () => {
      await user.click(
        await screen.findByRole("button", { name: "Actions for feat" }),
      );
      await user.click(await screen.findByRole("menuitem", { name: item }));
      return screen.findByRole("dialog", { name: title });
    };
    await open();
    return { user, open, land: () => rerender(view(OTHER)) };
  }

  it.each<[string, RegExp, string]>([
    ["Delete", /^Delete worktree/, "Delete this worktree?"],
    ["Rename", /^Rename/, "Rename worktree"],
    ["Lock", /^Lock/, "Lock worktree"],
    ["Promote", /^Promote/, "Promote to main workspace?"],
  ])("%s closes and sends nothing", async (_name, item, title) => {
    const { land } = await openOver(item, title);
    land();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: title })).toBeNull(),
    );
    expect(screen.getByRole("dialog", { name: "Worktrees" })).toBeVisible();
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });

  it("keeps the next repository's Rename open as the first one's move ends", async () => {
    const { user, open, land } = await openOver(/^Rename/, "Rename worktree");
    let end: () => void = () => undefined;
    vi.mocked(moveUserWorktree).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          end = resolve;
        }),
    );
    await user.type(screen.getByLabelText("Folder name"), "-2{Enter}");
    await waitFor(() => expect(moveUserWorktree).toHaveBeenCalledTimes(1));
    land();
    await screen.findByText("D:/wt/other");
    await open();
    await act(async () => {
      end();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(
      screen.getByRole("dialog", { name: "Rename worktree" }),
    ).toBeVisible();
    expect(moveUserWorktree).toHaveBeenCalledTimes(1);
  });
});

describe("the branches a new worktree can take", () => {
  it("leaves out one that an open agent session has in its folder", async () => {
    const row = (name: string, session: string | null = null) =>
      ({ name, session }) as Branch;
    vi.mocked(gitBranches).mockResolvedValue([
      row("main"),
      row("plain"),
      row("opened", "s1"),
      row("kept", "s2"),
      row("unknown", "s3"),
    ]);
    onTestFinished(() => void vi.mocked(gitBranches).mockResolvedValue([]));
    listSessions([summary("s1"), summary("s2", { kept: true })]);
    const { user } = await openCreate();
    await user.click(screen.getByRole("radio", { name: "Existing branch" }));
    await user.click(await screen.findByLabelText("Branch"));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "plain",
      "kept",
      "unknown",
    ]);
  });
});

describe("WorktreesDialog folder Browse", () => {
  it("derives the in-repo path exactly as the shared helper does", async () => {
    const { user, branch, folder } = await openCreate();
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await setBranch(user, branch, "feat/login");
    expect(folder.value).toBe(
      deriveDefaultWorktreePath(REPO, [MAIN], "feat/login"),
    );
    expect(folder.value).toBe(".gitdesktop/worktrees/feat-login");
  });

  it("an empty branch keeps the folder empty and the branch hint", async () => {
    const { folder } = await openCreate();
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    expect(folder.value).toBe("");
    expect(
      screen.getByText("Enter a branch name and folder to continue."),
    ).toBeTruthy();
  });

  it("from a linked checkout the default sits under the main worktree", async () => {
    vi.mocked(listUserWorktrees).mockResolvedValue([
      { ...MAIN, path: "C:/repos/main" },
      { ...MAIN, path: REPO, branch: "other", isMain: false },
    ]);
    const { user, branch, folder } = await openCreate();
    await setBranch(user, branch, "feat/login");
    await waitFor(() =>
      expect(folder.value).toBe(
        "C:/repos/main/.gitdesktop/worktrees/feat-login",
      ),
    );
  });

  it("holds Create while the worktree list hasn't named the main checkout", async () => {
    vi.mocked(listUserWorktrees).mockImplementation(
      () => new Promise(() => undefined),
    );
    const { user, branch, folder } = await openCreate();
    await setBranch(user, branch, "feat/login");
    expect(folder.value).toBe("");
    expect(folder.placeholder).toBe("Finding the main worktree…");
    expect(screen.getByText("Finding the main worktree…")).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Create worktree",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("a failed worktree list leaves the folder for the user to type", async () => {
    vi.mocked(listUserWorktrees).mockRejectedValue(new Error("read failed"));
    const { user, branch, folder } = await openCreate();
    await setBranch(user, branch, "feat/login");
    const create = screen.getByRole("button", {
      name: "Create worktree",
    }) as HTMLButtonElement;
    await waitFor(() =>
      expect(folder.placeholder).toBe("Path for the new worktree"),
    );
    expect(folder.value).toBe("");
    expect(
      screen.getByText("Enter a branch name and folder to continue."),
    ).toBeTruthy();
    expect(create.disabled).toBe(true);
    await user.type(folder, "E:/x/y");
    expect(create.disabled).toBe(false);
  });

  it("the Full path row resolves the folder and tracks edits", async () => {
    const { user, branch, folder } = await openCreate();
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await setBranch(user, branch, "feat/login");
    const rowId = folder.getAttribute("aria-describedby");
    expect(rowId).toBeTruthy();
    const row = document.getElementById(rowId as string) as HTMLElement;
    expect(screen.getByText("Full path")).toBeTruthy();
    expect(shownText(row)).toBe(
      "C:/repos/demo/.gitdesktop/worktrees/feat-login",
    );
    expect(row.querySelectorAll(".sr-only")).toHaveLength(1);
    expect(row.querySelector(".sr-only")?.textContent ?? "").toBe(
      "C:/repos/demo/.gitdesktop/worktrees/feat-login",
    );
    expect(row.tabIndex).toBe(-1);
    await user.clear(folder);
    expect(row.textContent).toBe("");
    await user.type(folder, "../review");
    expect(shownText(row)).toBe("C:/repos/review");
    expect(row.querySelectorAll(".sr-only")).toHaveLength(1);
    expect(row.querySelector(".sr-only")?.textContent ?? "").toBe(
      "C:/repos/review",
    );
  });

  it("clipped folder text and Full path show their tooltips", async () => {
    const { user, branch, folder } = await openCreate();
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await setBranch(user, branch, "feat/login");
    fireEvent.mouseEnter(folder);
    expect(folder.getAttribute("title")).toBeNull();
    clip(folder);
    fireEvent.mouseEnter(folder);
    expect(folder.getAttribute("title")).toBe(
      ".gitdesktop/worktrees/feat-login",
    );
    const row = document.getElementById(
      folder.getAttribute("aria-describedby") as string,
    ) as HTMLElement;
    const pathText = row.firstElementChild as HTMLElement;
    clip(pathText.firstElementChild as HTMLElement);
    fireEvent.mouseEnter(pathText);
    expect(pathText.getAttribute("title")).toBe(
      "C:/repos/demo/.gitdesktop/worktrees/feat-login",
    );
  });

  it("a pick becomes the parent and the leaf keeps following the branch", async () => {
    const { user, branch, folder, browse } = await openCreate();
    await setBranch(user, branch, "feat/login");
    vi.mocked(openDialog).mockResolvedValue("D:\\picked");
    await user.click(browse);
    await waitFor(() => expect(folder.value).toBe("D:/picked/feat-login"));
    // Browse never latches the field: a branch edit re-derives the leaf.
    await setBranch(user, branch, "fix/x");
    expect(folder.value).toBe("D:/picked/fix-x");
  });

  it("a direct edit still latches the whole field", async () => {
    const { user, branch, folder } = await openCreate();
    await setBranch(user, branch, "feat/login");
    await user.clear(folder);
    await user.type(folder, "E:/typed/mine");
    await setBranch(user, branch, "fix/x");
    expect(folder.value).toBe("E:/typed/mine");
  });

  it("a pick after a direct edit keeps the typed leaf and the latch", async () => {
    const { user, branch, folder, browse } = await openCreate();
    await setBranch(user, branch, "feat/login");
    await user.clear(folder);
    await user.type(folder, "E:/typed/mine");
    vi.mocked(openDialog).mockResolvedValue("F:/other/");
    await user.click(browse);
    await waitFor(() => expect(folder.value).toBe("F:/other/mine"));
    await setBranch(user, branch, "fix/x");
    expect(folder.value).toBe("F:/other/mine");
  });

  it.each(["C:\\", "C:/"])(
    "a pick after typing the drive root %j takes the derived leaf",
    async (root) => {
      const { user, branch, folder, browse } = await openCreate();
      await setBranch(user, branch, "feat/login");
      await user.clear(folder);
      await user.type(folder, root);
      vi.mocked(openDialog).mockResolvedValue("D:/reviews");
      await user.click(browse);
      await waitFor(() => expect(folder.value).toBe("D:/reviews/feat-login"));
      expect(composePickedPath("D:/reviews", root, `${REPO}-pr-7`)).toBe(
        "D:/reviews/demo-pr-7",
      );
    },
  );

  it.each([
    // [path, absolute on Windows, absolute on macOS/Linux]
    ["C:\\x", true, false],
    ["c:/x", true, false],
    ["\\\\server\\share", true, false],
    ["//server/s", true, true],
    ["/home", false, true],
    ["\\x", false, false],
    ["C:x", false, false],
    ["../review", false, false],
    ["review", false, false],
    ["", false, false],
  ])("%j is absolute: Windows %s, elsewhere %s", (p, windows, posix) => {
    expect(isAbsolutePath(p, true)).toBe(windows);
    expect(isAbsolutePath(p, false)).toBe(posix);
  });

  it("a cancelled pick leaves the field as it was", async () => {
    const { user, branch, folder, browse } = await openCreate();
    await setBranch(user, branch, "feat/login");
    vi.mocked(openDialog).mockResolvedValue(null);
    await user.click(browse);
    expect(folder.value).toBe(".gitdesktop/worktrees/feat-login");
  });
  it("a pick before any branch keeps the field empty until a leaf derives", async () => {
    const { user, branch, folder, browse } = await openCreate();
    vi.mocked(openDialog).mockResolvedValue("D:/picked");
    await user.click(browse);
    await waitFor(() => expect(openDialog).toHaveBeenCalled());
    expect(folder.value).toBe("");
    await setBranch(user, branch, "feat/login");
    expect(folder.value).toBe("D:/picked/feat-login");
  });
});

/** jsdom lays nothing out, so a clip is stubbed: content wider than its box. */
function clip(el: HTMLElement) {
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: 400 });
  Object.defineProperty(el, "clientWidth", { configurable: true, value: 100 });
}

function row(over: Partial<UserWorktree>): UserWorktree {
  return { ...MAIN, ...over };
}

const BARE_MAIN = row({
  path: "C:/repos/app.git",
  head: "",
  branch: "",
  isMain: true,
  isDetached: false,
});

describe("rowAtPath", () => {
  const rows = [
    row({ path: "/r/main" }),
    row({ path: "/r/Review", isMain: false, head: "1".repeat(40) }),
    row({ path: "/r/review", isMain: false, head: "2".repeat(40) }),
  ];

  it("on a case-sensitive host picks the row written, not its case twin", () => {
    const linux = { windows: false, caseInsensitive: false };
    expect(rowAtPath(rows, "/r/review", linux)?.path).toBe("/r/review");
    expect(rowAtPath(rows, "/r/Review/", linux)?.path).toBe("/r/Review");
    expect(rowAtPath(rows, "/r/REVIEW", linux)).toBeUndefined();
  });

  it("on Windows folds case and separators", () => {
    expect(rowAtPath(rows, "\\r\\REVIEW", { windows: true })?.path).toBe(
      "/r/Review",
    );
  });

  // A case-sensitive folder can be on either system.
  it("on a Mac picks the row written, in either order", () => {
    const mac = { windows: false, caseInsensitive: true };
    for (const listed of [rows, [...rows].reverse()]) {
      expect(rowAtPath(listed, "/r/review/", mac)?.path).toBe("/r/review");
      expect(rowAtPath(listed, "/r/Review/", mac)?.path).toBe("/r/Review");
      expect(rowAtPath(listed, "/r/REVIEW/", mac)).toBe(
        listed.find((w) => w.path !== "/r/main"),
      );
    }
    expect(rowAtPath(rows, "/r/other", mac)).toBeUndefined();
  });

  it("on Windows picks the first one listed, as the backend does", () => {
    for (const listed of [rows, [...rows].reverse()]) {
      const first = listed.find((w) => w.path !== "/r/main");
      for (const name of ["review", "Review", "REVIEW"]) {
        const path = `\\r\\${name}\\`;
        expect(rowAtPath(listed, path, { windows: true })).toBe(first);
      }
    }
    const other = "\\r\\other";
    expect(rowAtPath(rows, other, { windows: true })).toBeUndefined();
  });

  it("holds keep folding everywhere, so they can only over-hold", () => {
    expect(folderKey("/r/Review")).toBe(folderKey("/r/review"));
  });
});

// The dialog's current-row marker, switch-to-self skip and rename no-op all
// compare through sameCheckout.
describe("sameCheckout", () => {
  const linux = { windows: false, caseInsensitive: false };
  it("on Linux a case-only rename is a real rename, on Windows a no-op", () => {
    expect(sameCheckout("/r/Review", "/r/review", linux)).toBe(false);
    expect(
      sameCheckout("C:/r/Review", "C:\\r\\review", { windows: true }),
    ).toBe(true);
  });

  it("on Linux a case twin of the open checkout is not the current row", () => {
    expect(sameCheckout("/r/review", "/r/Review", linux)).toBe(false);
    expect(sameCheckout("/r/Review/", "/r/Review", linux)).toBe(true);
  });
});

describe("deriveDefaultWorktreePath", () => {
  it.each<[string, UserWorktree[] | undefined, string, string | null]>([
    // [repoPath, rows, leaf, default]
    [REPO, [MAIN], "pr-7", ".gitdesktop/worktrees/pr-7"],
    [REPO, [MAIN], "feat/login", ".gitdesktop/worktrees/feat-login"],
    [REPO, [MAIN], "a\\b//c", ".gitdesktop/worktrees/a-b-c"],
    [REPO, [MAIN], "  x  ", ".gitdesktop/worktrees/x"],
    [REPO, [MAIN], "/", ".gitdesktop/worktrees/-"],
    [REPO, [MAIN], "", ""],
    [REPO, [MAIN], "   ", ""],
    ["C:\\repos\\demo", [MAIN], "pr-7", ".gitdesktop/worktrees/pr-7"],
    ["C:/repos/demo/", [MAIN], "pr-7", ".gitdesktop/worktrees/pr-7"],
    // A case-differing spelling of main gets the absolute form: same folder.
    [
      "c:/repos/demo/",
      [MAIN],
      "pr-7",
      "C:/repos/demo/.gitdesktop/worktrees/pr-7",
    ],
    [
      "C:/Repos/Demo",
      [MAIN],
      "pr-7",
      "C:/repos/demo/.gitdesktop/worktrees/pr-7",
    ],
    [
      "C:/repos/demo-linked",
      [MAIN, row({ path: "C:/repos/demo-linked", isMain: false })],
      "pr-7",
      "C:/repos/demo/.gitdesktop/worktrees/pr-7",
    ],
    [
      "C:/repos/demo-linked",
      [
        row({ path: "C:\\repos\\demo\\" }),
        row({ path: "C:/repos/demo-linked", isMain: false }),
      ],
      "pr-7",
      "C:/repos/demo/.gitdesktop/worktrees/pr-7",
    ],
    [
      "C:/repos/demo-linked",
      [MAIN, row({ path: "C:/repos/demo-linked", isMain: false })],
      "",
      "",
    ],
    [REPO, undefined, "pr-7", null],
    [REPO, undefined, "", null],
    ["C:/repos/app-wt", [BARE_MAIN], "pr-7", "C:/repos/app.git-pr-7"],
    [REPO, [], "feat/login", "C:/repos/demo-feat-login"],
  ])("%j with %j and leaf %j defaults to %j", (repoPath, rows, leaf, want) => {
    expect(deriveDefaultWorktreePath(repoPath, rows, leaf)).toBe(want);
  });

  // A linked checkout whose path differs from main's only by case.
  const caseRows = [
    row({ path: "/tmp/Repo" }),
    row({ path: "/tmp/repo", isMain: false }),
  ];
  // The volume's case rule is unknowable here, so a case-only match anchors
  // under main on every platform: right on both volume types.
  it.each<[string, boolean, boolean]>([
    ["Linux", false, false],
    ["macOS (either APFS flavor)", false, true],
    ["Windows", true, true],
  ])(
    "a case-only match on %s takes the absolute default",
    (_label, windows, caseInsensitive) => {
      expect(
        deriveDefaultWorktreePath("/tmp/repo", caseRows, "pr-7", {
          windows,
          caseInsensitive,
        }),
      ).toBe("/tmp/Repo/.gitdesktop/worktrees/pr-7");
    },
  );

  it("an exact match keeps the relative default", () => {
    expect(
      deriveDefaultWorktreePath("/tmp/Repo/", caseRows, "pr-7", {
        windows: false,
        caseInsensitive: true,
      }),
    ).toBe(".gitdesktop/worktrees/pr-7");
  });

  // Off Windows a `\` in a git-reported path is part of a folder name.
  it.each<[string, string, UserWorktree[], string]>([
    [
      "a linked checkout named team\\repo is not main's team/repo",
      "/tmp/team\\repo",
      [
        row({ path: "/tmp/team/repo" }),
        row({ path: "/tmp/team\\repo", isMain: false }),
      ],
      "/tmp/team/repo/.gitdesktop/worktrees/pr-7",
    ],
    [
      "a main with a backslash anchors under it verbatim",
      "/tmp/linked",
      [
        row({ path: "/tmp/a\\b/repo/" }),
        row({ path: "/tmp/linked", isMain: false }),
      ],
      "/tmp/a\\b/repo/.gitdesktop/worktrees/pr-7",
    ],
    [
      "a bare main's sibling splits on / only",
      "/tmp/wt",
      [row({ path: "/tmp/a\\b.git", head: "", branch: "", isDetached: false })],
      "/tmp/a\\b.git-pr-7",
    ],
  ])("on POSIX %s", (_label, repoPath, rows, want) => {
    for (const caseInsensitive of [false, true])
      expect(
        deriveDefaultWorktreePath(repoPath, rows, "pr-7", {
          windows: false,
          caseInsensitive,
        }),
      ).toBe(want);
  });

  it.each<[string, UserWorktree, boolean]>([
    ["a bare main", BARE_MAIN, true],
    ["a detached main", row({ isDetached: true, branch: "" }), false],
    // Null oid at SHA-256 width; isBareMainRow is width-free (oid-width guard).
    ["an unborn main", row({ head: "0".repeat(64), branch: "main" }), false],
    [
      "a non-main row with no head or branch",
      row({ isMain: false, head: "", branch: "" }),
      false,
    ],
  ])("isBareMainRow: %s is %s", (_name, w, want) => {
    expect(isBareMainRow(w)).toBe(want);
  });
});
