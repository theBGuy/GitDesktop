// Which worktree list reads clean up missing worktrees. A read without a `prune` key
// makes the backend forget every unlocked worktree whose folder is away, so opening a
// repository or coming back to its window must never send one.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { warmRepoShell } from "@/features/repository/repo-shell-prefetch";
import { useOpenRepoLabel } from "@/features/repository/use-open-repo-label";
import {
  cleanedUserWorktreesOptions,
  refreshRepoOnFocus,
  useCheckoutPr,
  useCherryPickOnto,
  userWorktreesOptions,
  useUpdateBranchFrom,
  useWorktreeCleanup,
} from "@/lib/git/queries";
import type { UserWorktree } from "@/lib/git/worktree";
import { recordLastCheckout } from "@/lib/last-checkout/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// No case here reaches past a store's open.
vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: () => async () => {
    throw new Error("no store in this test");
  },
}));

const REPO = "C:/repos/demo";
const LIST = "git_worktree_list_user";
const LOOKS = { repoPath: REPO, prune: false };
const CLEANS = { repoPath: REPO };
const ROWS: UserWorktree[] = [
  {
    path: REPO,
    branch: "main",
    head: "a".repeat(40),
    isMain: true,
    isDetached: false,
    isLocked: false,
    lockReason: "",
    lastActivityMs: null,
  },
];

type Answer = (args: Record<string, unknown>) => unknown;
/** What a backend command answers; one that isn't named fails. */
let answers: Record<string, Answer>;
let client: QueryClient;

const sent = (cmd: string) =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([name]) => name === cmd)
    .map(([, args]) => args);
const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

/** Files `ROWS` under `key` as read `seconds` ago. */
const seed = (key: readonly unknown[], seconds: number) =>
  act(() => {
    client.setQueryData(key, ROWS, { updatedAt: Date.now() - seconds * 1000 });
  });

beforeEach(() => {
  answers = {
    [LIST]: () => ROWS,
    git_repo_identity: () => `${REPO}/.git`,
  };
  vi.mocked(invoke)
    .mockReset()
    .mockImplementation(async (cmd, args) => {
      const answer = answers[cmd];
      if (!answer) throw new Error(`unanswered: ${cmd}`);
      return answer((args ?? {}) as Record<string, unknown>) as never;
    });
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useUiStore.setState({ repoPath: REPO, repoName: "demo" });
});

describe("opening a repository cleans up nothing", () => {
  it.each<[string, () => unknown]>([
    ["the shell warm-up", () => warmRepoShell(client, REPO)],
    ["the header", () => renderHook(() => useOpenRepoLabel(), { wrapper })],
    ["the last-checkout record", () => recordLastCheckout(REPO)],
  ])("%s only looks", async (_name, open) => {
    await act(async () => {
      await open();
    });
    await waitFor(() => expect(sent(LIST)).toStrictEqual([LOOKS]));
  });
});

describe("coming back to the window", () => {
  const shared = userWorktreesOptions(REPO).queryKey;

  it.each([
    [31, [LOOKS]],
    [5, []],
  ])("over a list %i s old", async (age, reads) => {
    seed(shared, 5);
    renderHook(() => useOpenRepoLabel(), { wrapper });
    await tick();
    expect(sent(LIST)).toEqual([]);
    seed(shared, age);
    act(() => refreshRepoOnFocus(client));
    await tick();
    expect(sent(LIST)).toStrictEqual(reads);
  });

  it("leaves a closed menu's cleaning read alone", async () => {
    const { rerender } = renderHook(
      ({ open }) => useWorktreeCleanup(REPO, open),
      { wrapper, initialProps: { open: true } },
    );
    await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS]));
    await tick();
    rerender({ open: false });
    seed(cleanedUserWorktreesOptions(REPO).queryKey, 31);
    await act(() => client.invalidateQueries({ queryKey: ["repo", REPO] }));
    act(() => refreshRepoOnFocus(client));
    await tick();
    expect(sent(LIST)).toHaveLength(1);
  });
});

describe("useWorktreeCleanup", () => {
  const key = cleanedUserWorktreesOptions(REPO).queryKey;

  it("sends nothing while disabled or without a repository", async () => {
    renderHook(() => useWorktreeCleanup(REPO, false), { wrapper });
    renderHook(() => useWorktreeCleanup(""), { wrapper });
    await tick();
    expect(sent(LIST)).toEqual([]);
  });

  it.each([
    [31, [CLEANS]],
    [5, []],
  ])("over a cleanup %i s old", async (age, reads) => {
    seed(key, age);
    renderHook(() => useWorktreeCleanup(REPO), { wrapper });
    await tick();
    expect(sent(LIST)).toStrictEqual(reads);
  });

  it.each(["lands", "fails"] as const)(
    "is true until its read %s",
    async (end) => {
      const held = deferred<UserWorktree[]>();
      answers[LIST] = () => held.promise;
      const { result } = renderHook(() => useWorktreeCleanup(REPO), {
        wrapper,
      });
      expect(result.current).toBe(true);
      await tick();
      expect(result.current).toBe(true);
      await act(async () => {
        if (end === "lands") held.resolve(ROWS);
        else held.reject(new Error("prune failed"));
      });
      await waitFor(() => expect(result.current).toBe(false));
    },
  );
});

// The local pull request hooks' rows are in local-pr-update-mutations.test.tsx.
describe("a write that needs a branch free", () => {
  const WRITES = [
    {
      name: "useCheckoutPr",
      command: "native_pr_checkout",
      answer: "feat",
      mount: () => {
        const { result } = renderHook(() => useCheckoutPr(REPO), { wrapper });
        return () => result.current.mutateAsync({ number: 7, lens: "origin" });
      },
    },
    {
      name: "useUpdateBranchFrom",
      command: "git_update_branch_from",
      answer: { holder: null },
      mount: () => {
        const { result } = renderHook(() => useUpdateBranchFrom(REPO), {
          wrapper,
        });
        return () =>
          result.current.mutateAsync({ branch: "feat", base: "main" });
      },
    },
    {
      name: "useCherryPickOnto",
      command: "git_cherry_pick_onto",
      answer: { status: "picked" },
      mount: () => {
        const { result } = renderHook(() => useCherryPickOnto(REPO), {
          wrapper,
        });
        return () =>
          result.current.mutateAsync({
            hashes: ["b".repeat(40)],
            targetBranch: "feat",
          });
      },
    },
  ] satisfies {
    name: string;
    command: string;
    answer: unknown;
    mount: () => () => Promise<unknown>;
  }[];

  it.each(WRITES)(
    "$name waits for the cleanup, then answers as the command does",
    async ({ command, answer, mount }) => {
      const held = deferred<UserWorktree[]>();
      answers[LIST] = () => held.promise;
      answers[command] = () => answer;
      const run = mount();
      let settled!: Promise<unknown>;
      act(() => {
        settled = run();
      });
      await tick();
      expect(sent(LIST)).toStrictEqual([CLEANS]);
      expect(sent(command)).toEqual([]);
      let got: unknown;
      await act(async () => {
        held.resolve(ROWS);
        got = await settled;
      });
      expect(sent(command)).toHaveLength(1);
      expect(got).toBe(answer);
    },
  );

  it.each(WRITES)(
    "$name runs past a failed cleanup, and keeps the command's own error",
    async ({ command, mount }) => {
      const refused = { kind: "git", message: "feat is in use" };
      answers[LIST] = () => {
        throw new Error("prune failed");
      };
      answers[command] = () => {
        throw refused;
      };
      const run = mount();
      await act(() => expect(run()).rejects.toBe(refused));
      expect(sent(LIST)).toStrictEqual([CLEANS]);
      expect(sent(command)).toHaveLength(1);
    },
  );
});
