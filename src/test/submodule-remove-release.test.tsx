import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderRelease } from "@/features/terminal/session-shells";
import { releaseFolder } from "@/features/terminal/session-shells";
import {
  gitOpState,
  gitSubmoduleChanges,
  gitSubmoduleRemove,
  gitSubmodules,
} from "@/lib/git/api";
import { useRemoveSubmodule } from "@/lib/git/queries";
import { repoIdentityUnmemoized } from "@/lib/git/repo-identity";
import type { SubmoduleChanges, SubmoduleRemoveOutcome } from "@/lib/git/types";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import {
  forgetSpy,
  releaseHandle,
  releaseHandles,
} from "./folder-release-handle";
import { unmockedCommands } from "./setup";

// `isWindows` is read once at import, and jsdom's empty platform reads as
// neither: these cases spell Windows folders with backslashes, except where one
// turns the platform off.
const platform = vi.hoisted(() => ({ windows: true }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return platform.windows;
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
  gitSubmoduleChanges: vi.fn(),
  gitSubmoduleRemove: vi.fn(),
  // The remove's refusal prediction reads these: no operation in progress, and
  // the path is a listed submodule (read at call time, after SUB is set).
  gitOpState: vi.fn(async () => ({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  })),
  gitSubmodules: vi.fn(async () => [{ path: SUB, status: "ok" }]),
  // No unmerged path, and a settled .gitmodules.
  gitStatus: vi.fn(async () => ({ entries: [] })),
}));

vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityUnmemoized: vi.fn(),
}));

// The repository path ends in a separator and the submodule sits at a nested
// path: the folder released is the join a submodule opened as a repo runs in.
const REPO = "C:\\repo\\";
const SUB = "libs/x";
const FOLDER = "C:\\repo/libs/x";

const outcome = (
  over: Partial<SubmoduleRemoveOutcome> = {},
): SubmoduleRemoveOutcome => ({
  refusedDirty: false,
  refusedUnreadable: null,
  refusedEmbedded: null,
  moduleDataDeleted: false,
  moduleDataError: null,
  ...over,
});

const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

// The unstaged side of a checked-out submodule with nothing to lose: the shape
// the remove's own gate lets through.
const changes = (over: Partial<SubmoduleChanges> = {}): SubmoduleChanges => ({
  path: SUB,
  staged: false,
  checkout: "ok",
  reason: null,
  branch: "main",
  detached: false,
  head: HEAD_SHA,
  fromSha: HEAD_SHA,
  toSha: HEAD_SHA,
  rangeKnown: true,
  ahead: [],
  aheadCount: 0,
  behind: [],
  behindCount: 0,
  files: [],
  filesTotal: 0,
  ...over,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const GIT_FOLDER = "C:/repo/.git/modules/libs/x";
/** A row as git spells it, after the submodule's own. */
const worktree = (
  path: string,
  over: Partial<UserWorktree> = {},
): UserWorktree => ({
  path,
  branch: "feat",
  head: HEAD_SHA,
  isMain: false,
  isDetached: false,
  isLocked: false,
  lockReason: "",
  lastActivityMs: 1,
  ...over,
});
const listed = (...rows: UserWorktree[]) =>
  vi
    .mocked(listUserWorktrees)
    .mockResolvedValue([worktree("C:/repo/libs/x", { isMain: true }), ...rows]);

function renderRemove() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useRemoveSubmodule(REPO), { wrapper }).result;
}

const ARGS = {
  path: SUB,
  force: false,
  deleteModuleData: true,
  deleteEmbeddedRepo: false,
};

beforeEach(() => {
  vi.mocked(releaseFolder).mockImplementation(async (f) => releaseHandle(f));
  vi.mocked(gitSubmoduleChanges).mockResolvedValue(changes());
  listed();
  vi.mocked(repoIdentityUnmemoized).mockReset().mockResolvedValue(GIT_FOLDER);
});

afterEach(() => {
  platform.windows = true;
  forgetSpy.mockImplementation(async () => undefined);
  vi.mocked(gitSubmoduleRemove).mockReset();
  vi.mocked(gitSubmoduleChanges).mockReset();
  expect(unmockedCommands).toEqual([]);
});

describe("removing a submodule stops what runs in its folder first", () => {
  it("awaits the release of the submodule's folder before the remove, then forgets it after a clean removal", async () => {
    const release = deferred<FolderRelease>();
    vi.mocked(releaseFolder).mockReturnValue(release.promise);
    const done = outcome({ moduleDataDeleted: true });
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(done);
    const result = renderRemove();

    const pending = result.current.mutateAsync(ARGS);
    await vi.waitFor(() => expect(releaseFolder).toHaveBeenCalledWith(FOLDER));
    await Promise.resolve();
    expect(gitSubmoduleRemove).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();

    release.resolve(releaseHandle(FOLDER));
    await expect(pending).resolves.toEqual(done);
    expect(gitSubmoduleRemove).toHaveBeenCalledExactlyOnceWith(
      REPO,
      SUB,
      false,
      true,
      false,
    );
    expect(releaseFolder).toHaveBeenCalledOnce();
    expect(forgetSpy).toHaveBeenCalledExactlyOnceWith(FOLDER);
  });

  it("forgets nothing when the removal was refused as dirty", async () => {
    const refused = outcome({ refusedDirty: true });
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(refused);
    await expect(renderRemove().current.mutateAsync(ARGS)).resolves.toEqual(
      refused,
    );
    expect(releaseFolder).toHaveBeenCalledExactlyOnceWith(FOLDER);
    expect(forgetSpy).not.toHaveBeenCalled();
  });

  it("forgets nothing when the submodule could not be read", async () => {
    const refused = outcome({ refusedUnreadable: "its .git is missing." });
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(refused);
    await expect(renderRemove().current.mutateAsync(ARGS)).resolves.toEqual(
      refused,
    );
    expect(forgetSpy).not.toHaveBeenCalled();
  });

  it("forgets nothing when the folder's own repository couldn't be moved", async () => {
    const refused = outcome({
      refusedEmbedded: "something is already stored there as .github/dep",
    });
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(refused);
    await expect(renderRemove().current.mutateAsync(ARGS)).resolves.toEqual(
      refused,
    );
    expect(releaseFolder).toHaveBeenCalledExactlyOnceWith(FOLDER);
    expect(releaseHandles.at(-1)?.done).toHaveBeenCalledOnce();
    expect(forgetSpy).not.toHaveBeenCalled();
  });

  it("forgets nothing when the remove rejects", async () => {
    vi.mocked(gitSubmoduleRemove).mockRejectedValue(new Error("git failed"));
    await expect(renderRemove().current.mutateAsync(ARGS)).rejects.toThrow(
      "git failed",
    );
    expect(releaseFolder).toHaveBeenCalledOnce();
    expect(forgetSpy).not.toHaveBeenCalled();
  });

  it("never removes when the release rejects", async () => {
    vi.mocked(releaseFolder).mockRejectedValue(
      new Error("Couldn't stop the task"),
    );
    await expect(renderRemove().current.mutateAsync(ARGS)).rejects.toThrow(
      "Couldn't stop the task",
    );
    expect(gitSubmoduleRemove).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
  });

  it("a forced retry releases again and forgets on its own outcome", async () => {
    vi.mocked(gitSubmoduleRemove)
      .mockResolvedValueOnce(outcome({ refusedDirty: true }))
      .mockResolvedValueOnce(outcome());
    const result = renderRemove();
    await result.current.mutateAsync(ARGS);
    expect(forgetSpy).not.toHaveBeenCalled();
    await result.current.mutateAsync({ ...ARGS, force: true });
    expect(releaseFolder).toHaveBeenCalledTimes(2);
    expect(gitSubmoduleRemove).toHaveBeenLastCalledWith(
      REPO,
      SUB,
      true,
      true,
      false,
    );
    expect(forgetSpy).toHaveBeenCalledExactlyOnceWith(FOLDER);
  });
});

describe("an unforced remove the gate is certain to refuse keeps the submodule's tasks running", () => {
  const refusedCases: [string, Partial<SubmoduleChanges>][] = [
    [
      "files changed inside",
      {
        files: [{ path: "a.txt", staged: null, unstaged: "modified" }],
        filesTotal: 1,
      },
    ],
    ["a HEAD off the recorded commit", { toSha: OTHER_SHA }],
    ["an unborn HEAD", { head: null, branch: null, toSha: null }],
  ];

  it.each(refusedCases)(
    "%s: answered with the backend's dirty refusal; nothing stops and the remove never runs",
    async (_name, over) => {
      vi.mocked(gitSubmoduleChanges).mockResolvedValue(changes(over));
      await expect(renderRemove().current.mutateAsync(ARGS)).resolves.toEqual(
        outcome({ refusedDirty: true }),
      );
      expect(gitSubmoduleChanges).toHaveBeenCalledExactlyOnceWith(
        REPO,
        SUB,
        false,
      );
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(gitSubmoduleRemove).not.toHaveBeenCalled();
      expect(forgetSpy).not.toHaveBeenCalled();
    },
  );

  const releasedCases: [string, () => void][] = [
    ["a clean checkout", () => undefined],
    [
      "an uninitialized submodule",
      () =>
        vi.mocked(gitSubmoduleChanges).mockResolvedValue(
          changes({
            checkout: "notInitialized",
            branch: null,
            head: null,
            toSha: null,
          }),
        ),
    ],
    [
      "a missing checkout",
      () =>
        vi.mocked(gitSubmoduleChanges).mockResolvedValue(
          changes({
            checkout: "missing",
            branch: null,
            head: null,
            toSha: null,
          }),
        ),
    ],
    [
      "a checkout replaced by a file",
      () =>
        vi.mocked(gitSubmoduleChanges).mockResolvedValue(
          changes({
            checkout: "replaced",
            branch: null,
            head: null,
            toSha: null,
          }),
        ),
    ],
    [
      "a failed read",
      () =>
        vi
          .mocked(gitSubmoduleChanges)
          .mockRejectedValue(new Error("read failed")),
    ],
    // Doubt: the backend can't tell what an unreadable checkout holds.
    [
      "an unreadable checkout",
      () =>
        vi.mocked(gitSubmoduleChanges).mockResolvedValue(
          changes({
            checkout: "unreadable",
            reason: "its status read failed",
            branch: null,
            head: null,
            toSha: null,
          }),
        ),
    ],
  ];

  it.each(releasedCases)(
    "%s: the release is awaited before the remove",
    async (_name, arrange) => {
      arrange();
      const release = deferred<FolderRelease>();
      vi.mocked(releaseFolder).mockReturnValue(release.promise);
      vi.mocked(gitSubmoduleRemove).mockResolvedValue(outcome());
      const pending = renderRemove().current.mutateAsync(ARGS);
      await vi.waitFor(() =>
        expect(releaseFolder).toHaveBeenCalledExactlyOnceWith(FOLDER),
      );
      await Promise.resolve();
      expect(gitSubmoduleRemove).not.toHaveBeenCalled();
      release.resolve(releaseHandle(FOLDER));
      await expect(pending).resolves.toEqual(outcome());
      expect(gitSubmoduleChanges).toHaveBeenCalledOnce();
      expect(gitSubmoduleRemove).toHaveBeenCalledOnce();
    },
  );

  it("a forced remove runs no refusal probe and releases before the remove", async () => {
    const order: string[] = [];
    vi.mocked(releaseFolder).mockImplementation(async (f) => {
      order.push(`release:${f}`);
      return releaseHandle(f);
    });
    vi.mocked(gitSubmoduleRemove).mockImplementation(async () => {
      order.push("remove");
      return outcome();
    });
    await renderRemove().current.mutateAsync({ ...ARGS, force: true });
    expect(gitSubmoduleChanges).not.toHaveBeenCalled();
    expect(gitOpState).not.toHaveBeenCalled();
    expect(gitSubmodules).not.toHaveBeenCalled();
    expect(order).toEqual([`release:${FOLDER}`, "remove"]);
  });

  it("a predicted dirty refusal, then the forced retry: one release, then the remove, then one forget", async () => {
    vi.mocked(gitSubmoduleChanges).mockResolvedValue(
      changes({
        files: [{ path: "new.txt", staged: null, unstaged: "untracked" }],
        filesTotal: 1,
      }),
    );
    const order: string[] = [];
    vi.mocked(releaseFolder).mockImplementation(async (f) => {
      order.push(`release:${f}`);
      return releaseHandle(f);
    });
    vi.mocked(gitSubmoduleRemove).mockImplementation(async (_r, _p, force) => {
      order.push(`remove:${force}`);
      return force ? outcome() : outcome({ refusedDirty: true });
    });
    forgetSpy.mockImplementation(async (f) => {
      order.push(`forget:${f}`);
    });
    const result = renderRemove();
    await expect(result.current.mutateAsync(ARGS)).resolves.toEqual(
      outcome({ refusedDirty: true }),
    );
    expect(order).toEqual([]);
    await result.current.mutateAsync({ ...ARGS, force: true });
    expect(order).toEqual([
      `release:${FOLDER}`,
      "remove:true",
      `forget:${FOLDER}`,
    ]);
    expect(gitSubmoduleChanges).toHaveBeenCalledOnce();
  });

  it("a predicted refusal releases nothing, so it leaves nothing to lift", async () => {
    vi.mocked(gitSubmoduleChanges).mockResolvedValue(
      changes({ toSha: OTHER_SHA }),
    );
    await renderRemove().current.mutateAsync(ARGS);
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
  });
});

describe("a worktree inside the submodule's folder", () => {
  const INSIDE = "C:/Repo/libs/x/wt/feat";
  const REFUSAL = {
    kind: "invalidArgument",
    message:
      "invalid argument: Can't remove the submodule while a worktree is inside its folder — remove the worktree at C:\\Repo\\libs\\x\\wt\\feat first.",
  };

  it.each([false, true])(
    "refuses in the backend's words, stops nothing and never asks it (force %s)",
    async (force) => {
      listed(worktree("C:/elsewhere"), worktree(INSIDE));
      vi.mocked(gitSubmoduleRemove).mockResolvedValue(outcome());
      await expect(
        renderRemove().current.mutateAsync({ ...ARGS, force }),
      ).rejects.toEqual(REFUSAL);
      expect(listUserWorktrees).toHaveBeenCalledExactlyOnceWith(FOLDER, {
        prune: false,
      });
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(gitSubmoduleRemove).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["off Windows, in another letter case, doesn't refuse", false, true, false],
    ["off Windows, in the same spelling, refuses", false, false, true],
    ["on Windows, in another letter case, refuses", true, true, true],
  ])("a Git folder %s", async (_n, windows, otherCase, refuses) => {
    platform.windows = windows;
    const inside = `${FOLDER}/wt`;
    listed(worktree(inside));
    vi.mocked(repoIdentityUnmemoized).mockImplementation(async (p) =>
      p === inside && otherCase ? GIT_FOLDER.toUpperCase() : GIT_FOLDER,
    );
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(outcome());
    const removal = renderRemove().current.mutateAsync(ARGS);
    if (refuses)
      await expect(removal).rejects.toMatchObject({ kind: "invalidArgument" });
    else await expect(removal).resolves.toEqual(outcome());
    expect(repoIdentityUnmemoized).toHaveBeenCalledTimes(2);
    expect(gitSubmoduleRemove).toHaveBeenCalledTimes(refuses ? 0 : 1);
  });

  it("waits behind the dirty answer of an unforced remove", async () => {
    listed(worktree(INSIDE));
    vi.mocked(gitSubmoduleChanges).mockResolvedValue(
      changes({ filesTotal: 1 }),
    );
    const result = renderRemove();
    await expect(result.current.mutateAsync(ARGS)).resolves.toEqual(
      outcome({ refusedDirty: true }),
    );
    await expect(
      result.current.mutateAsync({ ...ARGS, force: true }),
    ).rejects.toEqual(REFUSAL);
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(gitSubmoduleRemove).not.toHaveBeenCalled();
  });

  it.each<[string, () => unknown]>([
    ["elsewhere", () => listed(worktree("C:/worktrees/feat"))],
    [
      "beside it under a longer name",
      () => listed(worktree("C:/repo/libs/x2")),
    ],
    ["at the folder itself", () => listed(worktree("C:/repo/libs/x"))],
    [
      "in its own .git folder",
      () => listed(worktree("C:/repo/libs/x/.git/modules/y/wt")),
    ],
    [
      "locked, its folder gone",
      () => listed(worktree(INSIDE, { isLocked: true, lastActivityMs: null })),
    ],
    [
      "replaced by another repository",
      () => {
        listed(worktree(INSIDE));
        vi.mocked(repoIdentityUnmemoized).mockImplementation(async (p) =>
          p === INSIDE ? `${INSIDE}/.git` : GIT_FOLDER,
        );
      },
    ],
    [
      "whose repository can't be read",
      () => {
        listed(worktree(INSIDE));
        vi.mocked(repoIdentityUnmemoized).mockRejectedValue(new Error("git"));
      },
    ],
    [
      "that no list tells of",
      () => vi.mocked(listUserWorktrees).mockRejectedValue(new Error("git")),
    ],
  ])("doesn't refuse when it is %s", async (_n, arrange) => {
    arrange();
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(outcome());
    for (const force of [false, true])
      await expect(
        renderRemove().current.mutateAsync({ ...ARGS, force }),
      ).resolves.toEqual(outcome());
    expect(releaseFolder).toHaveBeenCalledTimes(2);
    expect(gitSubmoduleRemove).toHaveBeenCalledTimes(2);
  });
});
