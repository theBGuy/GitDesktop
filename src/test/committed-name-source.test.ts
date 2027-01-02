import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  committedNameBase,
  committedNameSource,
  resolveCommittedNameSource,
  useCommittedNameSource,
} from "@/features/repository/committed-name-source";
import { startInputWait } from "@/lib/ai/generate-inputs";
import {
  gitBranchAhead,
  gitBranches,
  gitDefaultBranch,
  gitRemoteBranches,
} from "@/lib/git/api";
import {
  branchesOptions,
  defaultBranchOptions,
  remoteBranchesOptions,
} from "@/lib/git/queries";
import type { Branch, CommitSummary, RemoteBranch } from "@/lib/git/types";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchAhead: vi.fn(),
  gitBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitRemoteBranches: vi.fn(),
}));

const REPO = "C:/repo";
const NAMED = "refs/heads/feature";

const remote = (remoteName: string, name: string) =>
  ({ remote: remoteName, name }) as RemoteBranch;
const local = (name: string) => ({ name }) as Branch;
const commit = (subject: string) => ({ subject }) as CommitSummary;

describe("committedNameBase", () => {
  it("gives null without a default name", () => {
    expect(
      committedNameBase({
        defaultName: null,
        remoteBranches: [remote("origin", "main")],
        localNames: new Set(["main"]),
      }),
    ).toBeNull();
  });

  // Control: swap the origin and local arms, and this fails first.
  it("prefers origin's copy of the default when the remote list has it", () => {
    expect(
      committedNameBase({
        defaultName: "main",
        remoteBranches: [remote("origin", "main")],
        localNames: new Set(["main"]),
      }),
    ).toEqual({ rev: "refs/remotes/origin/main", label: "origin/main" });
  });

  it("falls back to the local default", () => {
    expect(
      committedNameBase({
        defaultName: "main",
        remoteBranches: [],
        localNames: new Set(["main"]),
      }),
    ).toEqual({ rev: "refs/heads/main", label: "main" });
  });

  it("gives null when neither side has the default", () => {
    expect(
      committedNameBase({
        defaultName: "main",
        remoteBranches: [remote("origin", "dev")],
        localNames: new Set(["dev"]),
      }),
    ).toBeNull();
  });

  it("does not count a same-named branch on another remote as origin's", () => {
    expect(
      committedNameBase({
        defaultName: "main",
        remoteBranches: [remote("upstream", "main")],
        localNames: new Set(),
      }),
    ).toBeNull();
  });
});

describe("committedNameSource", () => {
  const base = { rev: "refs/remotes/origin/main", label: "origin/main" };

  it("gives null without a base, a named rev, or any commit", () => {
    expect(committedNameSource(null, NAMED, [commit("a")])).toBeNull();
    expect(committedNameSource(base, null, [commit("a")])).toBeNull();
    expect(committedNameSource(base, NAMED, undefined)).toBeNull();
    expect(committedNameSource(base, NAMED, [])).toBeNull();
  });

  it("keeps the first 30 subjects in the given order", () => {
    const ahead = Array.from({ length: 31 }, (_, i) => commit(`c${i}`));
    expect(committedNameSource(base, NAMED, ahead)).toEqual({
      base: "origin/main",
      baseRev: "refs/remotes/origin/main",
      compare: NAMED,
      subjects: Array.from({ length: 30 }, (_, i) => `c${i}`),
    });
  });
});

describe("resolveCommittedNameSource", () => {
  let queryClient: QueryClient;
  let stop: () => void;
  let wait: ReturnType<typeof startInputWait>["wait"];

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    ({ wait, stop } = startInputWait(new AbortController().signal));
    vi.mocked(gitDefaultBranch).mockResolvedValue("main");
    vi.mocked(gitRemoteBranches).mockResolvedValue([remote("origin", "main")]);
    vi.mocked(gitBranches).mockResolvedValue([local("main"), local("feature")]);
    vi.mocked(gitBranchAhead).mockResolvedValue([
      commit("second"),
      commit("first"),
    ]);
  });

  afterEach(() => {
    stop();
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("carries the ahead subjects when every read answers", async () => {
    expect(
      await resolveCommittedNameSource(queryClient, REPO, NAMED, wait),
    ).toEqual({
      base: "origin/main",
      baseRev: "refs/remotes/origin/main",
      compare: NAMED,
      subjects: ["second", "first"],
    });
    expect(gitBranchAhead).toHaveBeenCalledWith(
      REPO,
      "refs/remotes/origin/main",
      NAMED,
    );
  });

  // Control: drop the status check, and this fails first.
  it("gives null for a remote list whose last fetch failed, older list still cached", async () => {
    await queryClient.fetchQuery(defaultBranchOptions(REPO));
    await queryClient.fetchQuery(branchesOptions(REPO));
    await queryClient.fetchQuery(remoteBranchesOptions(REPO));
    vi.mocked(gitRemoteBranches).mockRejectedValueOnce(new Error("offline"));
    await expect(
      queryClient.fetchQuery(remoteBranchesOptions(REPO)),
    ).rejects.toThrow("offline");
    const state = queryClient.getQueryState(
      remoteBranchesOptions(REPO).queryKey,
    );
    expect(state?.status).toBe("error");
    expect(state?.data).toEqual([remote("origin", "main")]);
    const aheadCalls = vi.mocked(gitBranchAhead).mock.calls.length;

    expect(
      await resolveCommittedNameSource(queryClient, REPO, NAMED, wait),
    ).toBeNull();
    expect(vi.mocked(gitBranchAhead).mock.calls.length).toBe(aheadCalls);
  });

  it("gives null for a remote list that failed with nothing cached", async () => {
    vi.mocked(gitRemoteBranches).mockRejectedValue(new Error("offline"));
    expect(
      await resolveCommittedNameSource(queryClient, REPO, NAMED, wait),
    ).toBeNull();
    expect(gitBranchAhead).not.toHaveBeenCalled();
  });

  it("starts no read for a null named rev", async () => {
    expect(
      await resolveCommittedNameSource(queryClient, REPO, null, wait),
    ).toBeNull();
    expect(gitDefaultBranch).not.toHaveBeenCalled();
    expect(gitRemoteBranches).not.toHaveBeenCalled();
  });

  describe("with a base of the caller's", () => {
    const SHA1 = "a1".repeat(20);
    const SHA256 = "b2".repeat(32);
    const LABEL = "the commit this session started from";

    // Control: ignore `base`, and the ahead read's arguments fail first.
    it.each([SHA1, SHA256])(
      "compares with that commit, and reads no default branch (%s)",
      async (rev) => {
        await resolveCommittedNameSource(queryClient, REPO, NAMED, wait, {
          rev,
          label: LABEL,
        });
        expect(gitBranchAhead).toHaveBeenCalledWith(
          REPO,
          `${rev}^{commit}`,
          NAMED,
        );
        expect(gitBranchAhead).toHaveBeenCalledTimes(1);
        expect(gitDefaultBranch).not.toHaveBeenCalled();
        expect(gitRemoteBranches).not.toHaveBeenCalled();
        expect(gitBranches).not.toHaveBeenCalled();
      },
    );

    // Control: put the id into the source's `base`, and this fails first.
    it("the source carries the label, not the id", async () => {
      expect(
        await resolveCommittedNameSource(queryClient, REPO, NAMED, wait, {
          rev: SHA1,
          label: LABEL,
        }),
      ).toEqual({
        base: LABEL,
        baseRev: `${SHA1}^{commit}`,
        compare: NAMED,
        subjects: ["second", "first"],
      });
    });

    it.each([SHA1.slice(0, 7), "main", ""])(
      "gives null for a base that is no full id (%j)",
      async (rev) => {
        expect(
          await resolveCommittedNameSource(queryClient, REPO, NAMED, wait, {
            rev,
            label: LABEL,
          }),
        ).toBeNull();
        expect(gitBranchAhead).not.toHaveBeenCalled();
        expect(gitDefaultBranch).not.toHaveBeenCalled();
      },
    );

    it("starts no read for a null named rev", async () => {
      expect(
        await resolveCommittedNameSource(queryClient, REPO, null, wait, {
          rev: SHA1,
          label: LABEL,
        }),
      ).toBeNull();
      expect(gitBranchAhead).not.toHaveBeenCalled();
    });
  });
});

describe("useCommittedNameSource's status", () => {
  const never = () => new Promise<never>(() => undefined);

  beforeEach(() => {
    vi.mocked(gitDefaultBranch).mockResolvedValue("main");
    vi.mocked(gitRemoteBranches).mockResolvedValue([]);
    vi.mocked(gitBranches).mockResolvedValue([local("main"), local("feature")]);
    vi.mocked(gitBranchAhead).mockResolvedValue([commit("first")]);
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  function read() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useCommittedNameSource(REPO, NAMED), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    return { client, result };
  }
  const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));

  it("is pending while the local list loads, where origin has no default branch", async () => {
    vi.mocked(gitBranches).mockImplementation(never);
    const { result } = read();
    await waitFor(() => expect(gitRemoteBranches).toHaveBeenCalled());
    await settle();
    expect(result.current).toEqual({ source: null, status: "pending" });
  });

  it("is an error once that list failed", async () => {
    vi.mocked(gitBranches).mockRejectedValue(new Error("no list"));
    const { result } = read();
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.source).toBeNull();
  });

  it("compares with the local default once it answered, and past a failed re-read", async () => {
    const { client, result } = read();
    await waitFor(() => expect(result.current.source?.base).toBe("main"));
    expect(result.current.status).toBe("ready");
    vi.mocked(gitBranches).mockRejectedValue(new Error("no list"));
    await act(() => client.refetchQueries(branchesOptions(REPO)));
    expect(result.current.status).toBe("ready");
    expect(result.current.source?.base).toBe("main");
  });

  it("is ready without a base once the list answered without the default", async () => {
    vi.mocked(gitBranches).mockResolvedValue([local("feature")]);
    const { result } = read();
    await waitFor(() => expect(result.current.status).toBe("ready"));
    await settle();
    expect(result.current).toEqual({ source: null, status: "ready" });
  });

  it.each([
    ["loads", never],
    ["failed", () => Promise.reject(new Error("no list"))],
  ])("ready while the local list %s, where origin has it", async (_, list) => {
    vi.mocked(gitRemoteBranches).mockResolvedValue([remote("origin", "main")]);
    vi.mocked(gitBranches).mockImplementation(list);
    const { result } = read();
    await waitFor(() => expect(result.current.source).not.toBeNull());
    await settle();
    expect(result.current.status).toBe("ready");
  });
});
