import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitCommitRange, gitRangeFileDiff, gitRangeFiles } from "@/lib/git/api";
import {
  useCommitRange,
  useRangeFileDiff,
  useRangeFiles,
} from "@/lib/git/queries";
import type { CommitRange, FileDiff, RangeFile } from "@/lib/git/types";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitCommitRange: vi.fn(),
  gitRangeFiles: vi.fn(),
  gitRangeFileDiff: vi.fn(),
}));

const FROM = "a".repeat(40);
const TO = "b".repeat(40);

const UNRELATED: CommitRange = { kind: "unrelated" };

const row = (path: string): RangeFile => ({
  path,
  added: 1,
  deleted: 0,
  isBinary: false,
  kind: "modified",
});
const diffOf = (filePath: string): FileDiff => ({
  filePath,
  isBinary: false,
  isTruncated: false,
  text: "@@ -1 +1 @@\n-a\n+b\n",
});

function setup(hide = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryDefaults(settingsKeys.settings, { staleTime: Infinity });
  client.setQueryData(settingsKeys.settings, {
    ...DEFAULT_SETTINGS,
    diffHideWhitespace: hide,
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const keys = () =>
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey)
      .filter((key) => key[0] === "repo");
  return { wrapper, keys };
}

/** Lets the pending reads and `ms` of poll timers run. */
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(gitCommitRange).mockReset().mockResolvedValue(UNRELATED);
  vi.mocked(gitRangeFiles)
    .mockReset()
    .mockResolvedValue([row("x")]);
  vi.mocked(gitRangeFileDiff)
    .mockReset()
    .mockImplementation(async (_dir, _from, _to, path) => diffOf(path));
});
afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

const once = { enabled: true, poll: false } as const;

describe("useRangeFiles", () => {
  it("keys on the folder and both ends, and sends them as given", async () => {
    const { wrapper, keys } = setup();
    const { result } = renderHook(() => useRangeFiles("/r", "", null, once), {
      wrapper,
    });
    await pass();
    expect(result.current.data).toEqual([row("x")]);
    expect(vi.mocked(gitRangeFiles).mock.calls).toEqual([["/r", "", null]]);
    expect(keys()).toEqual([["repo", "/r", "range", "", null, "files"]]);
  });

  it("keeps the last list for another range of the folder, not another folder", async () => {
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ dir, to }: { dir: string; to: string | null }) =>
        useRangeFiles(dir, FROM, to, once),
      { wrapper, initialProps: { dir: "/r", to: TO as string | null } },
    );
    await pass();
    vi.mocked(gitRangeFiles).mockReturnValue(new Promise(() => undefined));
    rerender({ dir: "/r", to: null });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data).toEqual([row("x")]);
    rerender({ dir: "/other", to: null });
    expect(result.current.data).toBeUndefined();
  });
});

describe("useRangeFileDiff", () => {
  it.each([true, false])(
    "keys on every axis with Hide whitespace (%s) last, and reads by it",
    async (hide) => {
      const { wrapper, keys } = setup(hide);
      const { result } = renderHook(
        () => useRangeFileDiff("/r", FROM, TO, "x", once),
        { wrapper },
      );
      await pass();
      expect(result.current.data).toMatchObject({
        filePath: "x",
        whitespaceHidden: hide,
      });
      expect(vi.mocked(gitRangeFileDiff).mock.calls).toEqual([
        ["/r", FROM, TO, "x", hide],
      ]);
      expect(keys()).toEqual([
        ["repo", "/r", "range", FROM, TO, "range-diff", "x", hide],
      ]);
    },
  );

  it("stops polling after an error and polls again once a read succeeds", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(
      () =>
        useRangeFileDiff("/r", FROM, null, "x", { enabled: true, poll: 1500 }),
      { wrapper },
    );
    await pass();
    await pass(1500);
    expect(gitRangeFileDiff).toHaveBeenCalledTimes(2);
    vi.mocked(gitRangeFileDiff).mockRejectedValueOnce(new Error("no"));
    // Read before the failure too: react-query re-renders only for fields already read.
    expect(result.current.isError).toBe(false);
    await pass(1500);
    await pass(10);
    expect(result.current.isError).toBe(true);
    await pass(6000);
    expect(gitRangeFileDiff).toHaveBeenCalledTimes(3);
    await act(() => result.current.refetch());
    await pass(1500);
    expect(gitRangeFileDiff).toHaveBeenCalledTimes(5);
  });
});

describe("both range reads", () => {
  const reads = [
    ["files", gitRangeFiles, useRangeFiles],
    [
      "file diff",
      gitRangeFileDiff,
      (
        dir: string,
        from: string | null,
        to: string | null,
        opts: { enabled: boolean; poll: number | false },
      ) => useRangeFileDiff(dir, from, to, "x", opts),
    ],
  ] as const;
  for (const [name, api, useRead] of reads) {
    it(`${name}: a null start or a closed gate reads nothing, polling included`, async () => {
      const { wrapper } = setup();
      const { rerender } = renderHook(
        ({ from, enabled }: { from: string | null; enabled: boolean }) =>
          useRead("/r", from, null, { enabled, poll: 1000 }),
        {
          wrapper,
          initialProps: { from: null as string | null, enabled: true },
        },
      );
      await pass(3000);
      rerender({ from: FROM, enabled: false });
      await pass(3000);
      expect(api).not.toHaveBeenCalled();
      rerender({ from: FROM, enabled: true });
      await pass();
      await pass(2000);
      expect(api).toHaveBeenCalledTimes(3);
    });

    it(`${name}: reads while the machine is offline`, async () => {
      onlineManager.setOnline(false);
      const { wrapper } = setup();
      const { result } = renderHook(() => useRead("/r", FROM, TO, once), {
        wrapper,
      });
      await pass();
      expect(result.current.isSuccess).toBe(true);
    });

    it.each([
      ["two commits", FROM, TO, 1],
      ["the empty tree and a commit", "", TO, 1],
      ["the working tree", FROM, null, 2],
      ["a ref name as the end", FROM, "refs/heads/main", 2],
      ["a ref name as the start", "refs/heads/main", TO, 2],
    ])(`${name}: another observer over %s`, async (_ends, from, to, calls) => {
      const { wrapper } = setup();
      renderHook(() => useRead("/r", from, to, once), { wrapper });
      await pass();
      expect(api).toHaveBeenCalledTimes(1);
      const { result } = renderHook(() => useRead("/r", from, to, once), {
        wrapper,
      });
      await pass();
      expect(result.current.isSuccess).toBe(true);
      expect(api).toHaveBeenCalledTimes(calls);
    });
  }
});

describe("useCommitRange", () => {
  it("sends the ids as given and keys on the repository and each of them", async () => {
    const { wrapper, keys } = setup();
    const { result } = renderHook(() => useCommitRange("/r", [TO, FROM]), {
      wrapper,
    });
    await pass();
    expect(result.current.data).toEqual(UNRELATED);
    expect(vi.mocked(gitCommitRange).mock.calls).toEqual([["/r", [TO, FROM]]]);
    expect(keys()).toEqual([["repo", "/r", "commit-range", TO, FROM]]);
  });

  it("reads nothing for null or fewer than two commits", async () => {
    const { wrapper } = setup();
    const { rerender } = renderHook(
      ({ commits }: { commits: string[] | null }) =>
        useCommitRange("/r", commits),
      { wrapper, initialProps: { commits: null as string[] | null } },
    );
    await pass();
    rerender({ commits: [] });
    await pass();
    rerender({ commits: [TO] });
    await pass();
    expect(gitCommitRange).not.toHaveBeenCalled();
    rerender({ commits: [TO, FROM] });
    await pass();
    expect(gitCommitRange).toHaveBeenCalledTimes(1);
  });

  it("shows no other selection's answer while a new one loads", async () => {
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ commits }: { commits: string[] }) => useCommitRange("/r", commits),
      { wrapper, initialProps: { commits: [TO, FROM] } },
    );
    await pass();
    expect(result.current.data).toEqual(UNRELATED);
    vi.mocked(gitCommitRange).mockReturnValue(new Promise(() => undefined));
    // The same ids in another order are another selection too.
    rerender({ commits: [FROM, TO] });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPending).toBe(true);
  });

  it("reads while the machine is offline", async () => {
    onlineManager.setOnline(false);
    const { wrapper } = setup();
    const { result } = renderHook(() => useCommitRange("/r", [TO, FROM]), {
      wrapper,
    });
    await pass();
    expect(result.current.isSuccess).toBe(true);
  });

  it("reads one selection once for any number of observers", async () => {
    const { wrapper } = setup();
    renderHook(() => useCommitRange("/r", [TO, FROM]), { wrapper });
    await pass();
    const { result } = renderHook(() => useCommitRange("/r", [TO, FROM]), {
      wrapper,
    });
    await pass();
    expect(result.current.data).toEqual(UNRELATED);
    expect(gitCommitRange).toHaveBeenCalledTimes(1);
  });
});
