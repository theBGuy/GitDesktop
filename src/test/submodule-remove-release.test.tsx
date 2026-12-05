import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetFolder,
  releaseFolder,
} from "@/features/terminal/session-shells";
import { gitSubmoduleChanges, gitSubmoduleRemove } from "@/lib/git/api";
import { useRemoveSubmodule } from "@/lib/git/queries";
import type { SubmoduleChanges, SubmoduleRemoveOutcome } from "@/lib/git/types";
import { unmockedCommands } from "./setup";

vi.mock("@/features/terminal/session-shells", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/terminal/session-shells")
  >()),
  releaseFolder: vi.fn(async () => undefined),
  forgetFolder: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitSubmoduleChanges: vi.fn(),
  gitSubmoduleRemove: vi.fn(),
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

function renderRemove() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useRemoveSubmodule(REPO), { wrapper }).result;
}

const ARGS = { path: SUB, force: false, deleteModuleData: true };

beforeEach(() => {
  vi.mocked(gitSubmoduleChanges).mockResolvedValue(changes());
});

afterEach(() => {
  vi.mocked(releaseFolder).mockImplementation(async () => undefined);
  vi.mocked(forgetFolder).mockImplementation(async () => undefined);
  vi.mocked(gitSubmoduleRemove).mockReset();
  vi.mocked(gitSubmoduleChanges).mockReset();
  expect(unmockedCommands).toEqual([]);
});

describe("removing a submodule stops what runs in its folder first", () => {
  it("awaits the release of the submodule's folder before the remove, then forgets it after a clean removal", async () => {
    const release = deferred<void>();
    vi.mocked(releaseFolder).mockReturnValue(release.promise);
    const done = outcome({ moduleDataDeleted: true });
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(done);
    const result = renderRemove();

    const pending = result.current.mutateAsync(ARGS);
    await vi.waitFor(() => expect(releaseFolder).toHaveBeenCalledWith(FOLDER));
    await Promise.resolve();
    expect(gitSubmoduleRemove).not.toHaveBeenCalled();
    expect(forgetFolder).not.toHaveBeenCalled();

    release.resolve();
    await expect(pending).resolves.toEqual(done);
    expect(gitSubmoduleRemove).toHaveBeenCalledExactlyOnceWith(
      REPO,
      SUB,
      false,
      true,
    );
    expect(releaseFolder).toHaveBeenCalledOnce();
    expect(forgetFolder).toHaveBeenCalledExactlyOnceWith(FOLDER);
  });

  it("forgets nothing when the removal was refused as dirty", async () => {
    const refused = outcome({ refusedDirty: true });
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(refused);
    await expect(renderRemove().current.mutateAsync(ARGS)).resolves.toEqual(
      refused,
    );
    expect(releaseFolder).toHaveBeenCalledExactlyOnceWith(FOLDER);
    expect(forgetFolder).not.toHaveBeenCalled();
  });

  it("forgets nothing when the submodule could not be read", async () => {
    const refused = outcome({ refusedUnreadable: "its .git is missing." });
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(refused);
    await expect(renderRemove().current.mutateAsync(ARGS)).resolves.toEqual(
      refused,
    );
    expect(forgetFolder).not.toHaveBeenCalled();
  });

  it("forgets nothing when the remove rejects", async () => {
    vi.mocked(gitSubmoduleRemove).mockRejectedValue(new Error("git failed"));
    await expect(renderRemove().current.mutateAsync(ARGS)).rejects.toThrow(
      "git failed",
    );
    expect(releaseFolder).toHaveBeenCalledOnce();
    expect(forgetFolder).not.toHaveBeenCalled();
  });

  it("never removes when the release rejects", async () => {
    vi.mocked(releaseFolder).mockRejectedValue(
      new Error("Couldn't stop the task"),
    );
    await expect(renderRemove().current.mutateAsync(ARGS)).rejects.toThrow(
      "Couldn't stop the task",
    );
    expect(gitSubmoduleRemove).not.toHaveBeenCalled();
    expect(forgetFolder).not.toHaveBeenCalled();
  });

  it("a forced retry releases again and forgets on its own outcome", async () => {
    vi.mocked(gitSubmoduleRemove)
      .mockResolvedValueOnce(outcome({ refusedDirty: true }))
      .mockResolvedValueOnce(outcome());
    const result = renderRemove();
    await result.current.mutateAsync(ARGS);
    expect(forgetFolder).not.toHaveBeenCalled();
    await result.current.mutateAsync({ ...ARGS, force: true });
    expect(releaseFolder).toHaveBeenCalledTimes(2);
    expect(gitSubmoduleRemove).toHaveBeenLastCalledWith(REPO, SUB, true, true);
    expect(forgetFolder).toHaveBeenCalledExactlyOnceWith(FOLDER);
  });
});

describe("an unforced remove the gate is expected to refuse keeps the submodule's tasks running", () => {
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
    [
      "an unreadable checkout",
      {
        checkout: "unreadable",
        reason: "its status read failed",
        branch: null,
        head: null,
        toSha: null,
      },
    ],
  ];

  it.each(refusedCases)(
    "%s: no release, the unforced remove still runs",
    async (_name, over) => {
      vi.mocked(gitSubmoduleChanges).mockResolvedValue(changes(over));
      const refused = outcome({ refusedDirty: true });
      vi.mocked(gitSubmoduleRemove).mockResolvedValue(refused);
      await expect(renderRemove().current.mutateAsync(ARGS)).resolves.toEqual(
        refused,
      );
      expect(gitSubmoduleChanges).toHaveBeenCalledExactlyOnceWith(
        REPO,
        SUB,
        false,
      );
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(gitSubmoduleRemove).toHaveBeenCalledExactlyOnceWith(
        REPO,
        SUB,
        false,
        true,
      );
      expect(forgetFolder).not.toHaveBeenCalled();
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
  ];

  it.each(releasedCases)(
    "%s: the release is awaited before the remove",
    async (_name, arrange) => {
      arrange();
      const release = deferred<void>();
      vi.mocked(releaseFolder).mockReturnValue(release.promise);
      vi.mocked(gitSubmoduleRemove).mockResolvedValue(outcome());
      const pending = renderRemove().current.mutateAsync(ARGS);
      await vi.waitFor(() =>
        expect(releaseFolder).toHaveBeenCalledExactlyOnceWith(FOLDER),
      );
      await Promise.resolve();
      expect(gitSubmoduleRemove).not.toHaveBeenCalled();
      release.resolve();
      await expect(pending).resolves.toEqual(outcome());
      expect(gitSubmoduleChanges).toHaveBeenCalledOnce();
      expect(gitSubmoduleRemove).toHaveBeenCalledOnce();
    },
  );

  it("a forced remove never reads the submodule and releases before the remove", async () => {
    const order: string[] = [];
    vi.mocked(releaseFolder).mockImplementation(async (f) => {
      order.push(`release:${f}`);
    });
    vi.mocked(gitSubmoduleRemove).mockImplementation(async () => {
      order.push("remove");
      return outcome();
    });
    await renderRemove().current.mutateAsync({ ...ARGS, force: true });
    expect(gitSubmoduleChanges).not.toHaveBeenCalled();
    expect(order).toEqual([`release:${FOLDER}`, "remove"]);
  });

  it("a dirty refusal, then the forced retry: one release, then the remove, then one forget", async () => {
    vi.mocked(gitSubmoduleChanges).mockResolvedValue(
      changes({
        files: [{ path: "new.txt", staged: null, unstaged: "untracked" }],
        filesTotal: 1,
      }),
    );
    const order: string[] = [];
    vi.mocked(releaseFolder).mockImplementation(async (f) => {
      order.push(`release:${f}`);
    });
    vi.mocked(gitSubmoduleRemove).mockImplementation(async (_r, _p, force) => {
      order.push(`remove:${force}`);
      return force ? outcome() : outcome({ refusedDirty: true });
    });
    vi.mocked(forgetFolder).mockImplementation(async (f) => {
      order.push(`forget:${f}`);
    });
    const result = renderRemove();
    await expect(result.current.mutateAsync(ARGS)).resolves.toEqual(
      outcome({ refusedDirty: true }),
    );
    expect(order).toEqual(["remove:false"]);
    await result.current.mutateAsync({ ...ARGS, force: true });
    expect(order).toEqual([
      "remove:false",
      `release:${FOLDER}`,
      "remove:true",
      `forget:${FOLDER}`,
    ]);
    expect(gitSubmoduleChanges).toHaveBeenCalledOnce();
  });

  it("a predicted refusal the remove does not make still forgets the folder, with no release", async () => {
    vi.mocked(gitSubmoduleChanges).mockResolvedValue(
      changes({ toSha: OTHER_SHA }),
    );
    vi.mocked(gitSubmoduleRemove).mockResolvedValue(outcome());
    await renderRemove().current.mutateAsync(ARGS);
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(forgetFolder).toHaveBeenCalledExactlyOnceWith(FOLDER);
  });
});
