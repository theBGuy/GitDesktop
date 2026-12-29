// Which worktree list reads clean up missing worktrees. A read without a `prune` key
// makes the backend forget every unlocked worktree whose folder is away, so opening a
// repository or coming back to its window must never send one.
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { warmRepoShell } from "@/features/repository/repo-shell-prefetch";
import { TabPanel } from "@/features/repository/TabPanel";
import { useOpenRepoLabel } from "@/features/repository/use-open-repo-label";
import {
  cleanedUserWorktreesOptions,
  isWorktreeCleanupDue,
  refreshRepoOnFocus,
  useAddUserWorktree,
  useBranchResetToUpstream,
  useCheckoutPr,
  useCherryPickOnto,
  userWorktreesOptions,
  useUnlockUserWorktree,
  useUpdateBranchFrom,
  useUserWorktrees,
  useWorktreeCleanup,
} from "@/lib/git/queries";
import { isLocalRepoQuery } from "@/lib/git/queries/local-query-filter";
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

  const key = cleanedUserWorktreesOptions(REPO).queryKey;
  // The settle's case starts from a fresh cleanup: only the invalidation makes
  // the next row click's wait due.
  it.each<[string, () => unknown, unknown[], number]>([
    ["the native focus pass", () => refreshRepoOnFocus(client), [LOOKS], 31],
    [
      "TanStack's own focus refetch",
      () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      },
      [LOOKS],
      31,
    ],
    [
      "an invalidation of the repository's local reads",
      () =>
        client.invalidateQueries({
          queryKey: ["repo", REPO],
          predicate: isLocalRepoQuery,
        }),
      [LOOKS],
      5,
    ],
    // A local read never waits for the network, so none answers a reconnect.
    [
      "a reconnect",
      () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      },
      [],
      31,
    ],
  ])(
    "%s sends no cleanup for an open surface, and leaves one due",
    async (_name, back, looks, age) => {
      // As the app's client sets it, so TanStack's refetch is on.
      client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: true },
        },
      });
      client.mount();
      onTestFinished(() => {
        client.unmount();
        focusManager.setFocused(undefined);
        onlineManager.setOnline(true);
      });
      renderHook(() => useOpenRepoLabel(), { wrapper });
      renderHook(() => useWorktreeCleanup(REPO), { wrapper });
      await waitFor(() => expect(sent(LIST)).toHaveLength(2));
      await tick();
      seed(key, age);
      seed(shared, 31);
      vi.mocked(invoke).mockClear();
      await act(async () => {
        await back();
      });
      await tick();
      // The shared list's look is the proof that the trigger counted.
      expect(sent(LIST)).toStrictEqual(looks);
      expect(isWorktreeCleanupDue(client, REPO)).toBe(true);
    },
  );

  it("sends no retry of a cleanup that failed while the window was hidden", async () => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: 3, retryDelay: 1 } },
    });
    client.mount();
    focusManager.setFocused(false);
    onTestFinished(() => {
      client.unmount();
      focusManager.setFocused(undefined);
    });
    answers[LIST] = () => {
      throw new Error("prune failed");
    };
    const { rerender } = renderHook(
      ({ open }) => useWorktreeCleanup(REPO, open),
      { wrapper, initialProps: { open: true } },
    );
    await tick();
    expect(sent(LIST)).toStrictEqual([CLEANS]);
    rerender({ open: false });
    act(() => focusManager.setFocused(true));
    await tick();
    expect(sent(LIST)).toStrictEqual([CLEANS]);
    // The next opening asks again.
    rerender({ open: true });
    await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS, CLEANS]));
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

  it("counts for the next opening and a row click, though a write came before it", async () => {
    seed(key, 5);
    await act(() => client.invalidateQueries({ queryKey: key }));
    renderHook(() => useWorktreeCleanup(REPO), { wrapper });
    await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS]));
    await tick();
    expect(isWorktreeCleanupDue(client, REPO)).toBe(false);
    renderHook(() => useWorktreeCleanup(REPO), { wrapper });
    await tick();
    expect(sent(LIST)).toStrictEqual([CLEANS]);
  });

  it("doesn't run again as the tab that holds the open surface shows again", async () => {
    let active = true;
    const { rerender } = renderHook(() => useWorktreeCleanup(REPO), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <TabPanel active={active}>{wrapper({ children })}</TabPanel>
      ),
    });
    await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS]));
    await tick();
    seed(key, 31);
    for (const next of [false, true]) {
      active = next;
      rerender();
      await tick();
    }
    expect(sent(LIST)).toStrictEqual([CLEANS]);
  });

  it("is due until one succeeds, while one runs, and once it is old or invalidated", async () => {
    const isDue = () => isWorktreeCleanupDue(client, REPO);
    expect(isDue()).toBe(true);
    const failing = deferred<UserWorktree[]>();
    answers[LIST] = () => failing.promise;
    const run = () =>
      act(() => {
        void client.prefetchQuery(cleanedUserWorktreesOptions(REPO));
      });
    run();
    await tick();
    expect(isDue()).toBe(true);
    await act(async () => failing.reject(new Error("prune failed")));
    await tick();
    expect(isDue()).toBe(true);
    answers[LIST] = () => ROWS;
    run();
    await waitFor(() => expect(isDue()).toBe(false));
    await act(() => client.invalidateQueries({ queryKey: key }));
    expect(isDue()).toBe(true);
    seed(key, 5);
    expect(isDue()).toBe(false);
    seed(key, 31);
    expect(isDue()).toBe(true);
    seed(key, 5);
    const held = deferred<UserWorktree[]>();
    answers[LIST] = () => held.promise;
    run();
    expect(isDue()).toBe(true);
    await act(async () => held.resolve(ROWS));
  });

  const OTHER = "C:/repos/other";
  const mountOn = (repo: string) =>
    renderHook(({ repo, open }) => useWorktreeCleanup(repo, open), {
      wrapper,
      initialProps: { repo, open: true },
    });

  it("cleans nothing in a repository that landed under an open surface, until it opens there", async () => {
    const { rerender } = mountOn(REPO);
    await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS]));
    for (const open of [true, false]) {
      rerender({ repo: OTHER, open });
      await tick();
      expect(sent(LIST)).toStrictEqual([CLEANS]);
    }
    rerender({ repo: OTHER, open: true });
    await waitFor(() =>
      expect(sent(LIST)).toStrictEqual([CLEANS, { repoPath: OTHER }]),
    );
  });

  it("stays carried over back in the repository it was opened in, until it closes", async () => {
    const { rerender } = mountOn(REPO);
    await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS]));
    await tick();
    // Stale, so that only the carried-over rule can hold the read back.
    seed(key, 31);
    rerender({ repo: OTHER, open: true });
    rerender({ repo: REPO, open: true });
    await tick();
    expect(sent(LIST)).toStrictEqual([CLEANS]);
    rerender({ repo: REPO, open: false });
    rerender({ repo: REPO, open: true });
    await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS, CLEANS]));
  });

  it("counts the first repository to arrive under it as the one it opened in", async () => {
    const { rerender } = mountOn("");
    await tick();
    expect(sent(LIST)).toEqual([]);
    rerender({ repo: REPO, open: true });
    await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS]));
  });
});

describe("a cleanup's answer becomes the visible list", () => {
  const shared = userWorktreesOptions(REPO).queryKey;
  const GONE: UserWorktree = {
    ...ROWS[0],
    path: "D:/wt/feat",
    branch: "feat",
    isMain: false,
  };

  /** The header over a cached list that still holds the row. */
  const mountHeader = () => {
    act(() => {
      client.setQueryData(shared, [...ROWS, GONE]);
    });
    return renderHook(() => useUserWorktrees(REPO), { wrapper });
  };

  it("drops the row as a surface's opening answers without it", async () => {
    const { result } = mountHeader();
    renderHook(() => useWorktreeCleanup(REPO), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(ROWS));
    expect(sent(LIST)).toStrictEqual([CLEANS]);
  });

  it("drops the row ahead of the write that cleaned up", async () => {
    mountHeader();
    const update = renderHook(() => useUpdateBranchFrom(REPO), { wrapper });
    let atWrite: unknown;
    answers.git_update_branch_from = () => {
      atWrite = client.getQueryData(shared);
      return { holder: null };
    };
    await act(() =>
      update.result.current.mutateAsync({ branch: "feat", base: "main" }),
    );
    expect(atWrite).toEqual(ROWS);
  });

  describe("unless the list changed while it ran", () => {
    const LOCKED = [...ROWS, { ...GONE, isLocked: true }];
    const UNLOCKED = [...ROWS, { ...GONE, isLocked: false }];

    /** An opening's cleanup, held over the header's locked row; looks answer `look`. */
    async function openOver(look: () => unknown) {
      const held = deferred<UserWorktree[]>();
      answers[LIST] = ({ prune }) => (prune === false ? look() : held.promise);
      act(() => {
        client.setQueryData(shared, LOCKED);
      });
      const { result } = renderHook(() => useUserWorktrees(REPO), { wrapper });
      renderHook(() => useWorktreeCleanup(REPO), { wrapper });
      await waitFor(() => expect(sent(LIST)).toStrictEqual([CLEANS]));
      return {
        rows: () => result.current.data,
        /** It lands, with the rows from before the write unless told. */
        land: async (answer: UserWorktree[] = LOCKED) => {
          await act(async () => held.resolve(answer));
          await tick();
        },
      };
    }

    it("keeps the rows of an unlock that settled, and reads them again", async () => {
      const { rows, land } = await openOver(() => UNLOCKED);
      answers.git_worktree_unlock = () => null;
      const unlock = renderHook(() => useUnlockUserWorktree(REPO), { wrapper });
      await act(() => unlock.result.current.mutateAsync(GONE.path));
      await waitFor(() => expect(rows()).toEqual(UNLOCKED));
      await land();
      expect(rows()).toEqual(UNLOCKED);
      expect(sent(LIST)).toStrictEqual([CLEANS, LOOKS, LOOKS]);
      // The unlock can have come after the prune, so the next opening cleans up.
      expect(isWorktreeCleanupDue(client, REPO)).toBe(true);
      answers[LIST] = () => UNLOCKED;
      renderHook(() => useWorktreeCleanup(REPO), { wrapper });
      await tick();
      expect(sent(LIST)).toStrictEqual([CLEANS, LOOKS, LOOKS, CLEANS]);
      expect(isWorktreeCleanupDue(client, REPO)).toBe(false);
    });

    it("lets no look from before it put a dropped row back", async () => {
      const old = deferred<UserWorktree[]>();
      const looks: unknown[] = [old.promise, ROWS];
      const { rows, land } = await openOver(() => looks.shift());
      // A refetch on a timer or a refocus marks nothing stale.
      act(() => {
        void client.refetchQueries({ queryKey: shared, exact: true });
      });
      await tick();
      await land(ROWS);
      await act(async () => old.resolve(LOCKED));
      await tick();
      expect(rows()).toEqual(ROWS);
      expect(sent(LIST)).toStrictEqual([CLEANS, LOOKS, LOOKS]);
    });

    it.each<[string, UserWorktree[] | undefined]>([
      ["over a cached list", LOCKED],
      ["as the first one", undefined],
    ])(
      "gives whoever awaits an older look, %s, the newer answer",
      async (_name, cached) => {
        const old = deferred<UserWorktree[]>();
        const looks: unknown[] = [old.promise, ROWS];
        answers[LIST] = ({ prune }) => (prune === false ? looks.shift() : ROWS);
        if (cached) client.setQueryData(shared, cached);
        const awaited = client.fetchQuery(userWorktreesOptions(REPO));
        await client.prefetchQuery(cleanedUserWorktreesOptions(REPO));
        old.resolve(LOCKED);
        expect(await awaited).toEqual(ROWS);
        await tick();
        expect(client.getQueryData(shared)).toEqual(ROWS);
        expect(sent(LIST)).toStrictEqual([LOOKS, CLEANS, LOOKS]);
      },
    );

    it("replaces a first look that a write overtook", async () => {
      const old = deferred<UserWorktree[]>();
      const looks: unknown[] = [old.promise, UNLOCKED];
      const held = deferred<UserWorktree[]>();
      answers[LIST] = ({ prune }) =>
        prune === false ? looks.shift() : held.promise;
      const { result } = renderHook(() => useUserWorktrees(REPO), { wrapper });
      renderHook(() => useWorktreeCleanup(REPO), { wrapper });
      await waitFor(() => expect(sent(LIST)).toHaveLength(2));
      act(() => {
        void client.invalidateQueries({ queryKey: shared });
      });
      await act(async () => held.resolve(LOCKED));
      await tick();
      await act(async () => old.resolve(LOCKED));
      await tick();
      expect(result.current.data).toEqual(UNLOCKED);
      expect(sent(LIST)).toStrictEqual([LOOKS, CLEANS, LOOKS]);
    });

    it("leaves the rows to a look that an invalidation started", async () => {
      const looks = [deferred<UserWorktree[]>(), deferred<UserWorktree[]>()];
      let sentLooks = 0;
      const { rows, land } = await openOver(() => looks[sentLooks++].promise);
      act(() => {
        void client.invalidateQueries({ queryKey: shared, exact: true });
      });
      await tick();
      await land();
      expect(sent(LIST)).toStrictEqual([CLEANS, LOOKS, LOOKS]);
      expect(client.getQueryState(shared)?.isInvalidated).toBe(true);
      // The first look can have begun before the prune: only the second one counts.
      await act(async () => looks[0].resolve(LOCKED));
      await act(async () => looks[1].resolve(UNLOCKED));
      await tick();
      expect(rows()).toEqual(UNLOCKED);
      expect(sent(LIST)).toHaveLength(3);
    });

    it("leaves a list invalidated before it was sent marked for its next read", async () => {
      client.setQueryData(shared, UNLOCKED);
      await client.invalidateQueries({ queryKey: shared });
      answers[LIST] = () => LOCKED;
      await client.prefetchQuery(cleanedUserWorktreesOptions(REPO));
      expect(client.getQueryData(shared)).toEqual(UNLOCKED);
      expect(client.getQueryState(shared)?.isInvalidated).toBe(true);
      expect(sent(LIST)).toStrictEqual([CLEANS]);
    });

    it("fills a list that nobody has read yet", async () => {
      await client.prefetchQuery(cleanedUserWorktreesOptions(REPO));
      expect(client.getQueryData(shared)).toEqual(ROWS);
      expect(sent(LIST)).toStrictEqual([CLEANS]);
    });
  });
});

// The local pull request hooks' rows are in local-pr-update-mutations.test.tsx, the
// move's in worktree-move-release.test.tsx.
describe("a write that needs a branch or a folder free", () => {
  const WRITES = [
    {
      name: "useAddUserWorktree",
      command: "git_worktree_add_user",
      answer: null,
      mount: () => {
        const { result } = renderHook(() => useAddUserWorktree(REPO), {
          wrapper,
        });
        return () =>
          result.current.mutateAsync({
            path: "C:/wt/feat",
            branch: "feat",
            newBranch: false,
          });
      },
    },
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
      name: "useBranchResetToUpstream",
      command: "git_branch_reset_to_upstream",
      answer: null,
      mount: () => {
        const { result } = renderHook(() => useBranchResetToUpstream(REPO), {
          wrapper,
        });
        return () =>
          result.current.mutateAsync({
            branch: "feat",
            expectedTip: "b".repeat(40),
            expectedLocalTip: "c".repeat(40),
          });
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
    "$name waits for its own cleanup over a fresh one, then answers as the command does",
    async ({ command, answer, mount }) => {
      seed(cleanedUserWorktreesOptions(REPO).queryKey, 0);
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
    "$name joins a running cleanup, then sends its own",
    async ({ command, answer, mount }) => {
      const reads = [deferred<UserWorktree[]>(), deferred<UserWorktree[]>()];
      answers[LIST] = () => reads[sent(LIST).length - 1].promise;
      answers[command] = () => answer;
      const run = mount();
      let settled!: Promise<unknown>;
      act(() => {
        void client.prefetchQuery(cleanedUserWorktreesOptions(REPO));
        settled = run();
      });
      for (const [i, read] of reads.entries()) {
        await tick();
        expect(sent(LIST)).toHaveLength(i + 1);
        expect(sent(command)).toEqual([]);
        await act(async () => read.resolve(ROWS));
      }
      await act(() => settled);
      expect(sent(LIST)).toStrictEqual([CLEANS, CLEANS]);
      expect(sent(command)).toHaveLength(1);
    },
  );

  /** Two writes, at once or the second during the first one's cleanup, over reads
   *  the test ends. */
  async function pressTwo(when: "at once" | "during") {
    const reads = [deferred<UserWorktree[]>(), deferred<UserWorktree[]>()];
    answers[LIST] = () => reads[sent(LIST).length - 1].promise;
    answers.git_worktree_add_user = () => null;
    answers.git_update_branch_from = () => ({ holder: null });
    const [add, , update] = WRITES.map((w) => w.mount());
    const done: Promise<unknown>[] = [];
    if (when === "at once") act(() => void done.push(add(), update()));
    else {
      act(() => void done.push(add()));
      await tick();
      act(() => void done.push(update()));
    }
    await tick();
    return {
      land: (i: number) =>
        act(async () => {
          reads[i].resolve(ROWS);
          await new Promise((r) => setTimeout(r, 20));
        }),
      done,
    };
  }
  const writesSent = () => [
    sent("git_worktree_add_user").length,
    sent("git_update_branch_from").length,
  ];

  it("shares one cleanup between two writes sent at once", async () => {
    const { land, done } = await pressTwo("at once");
    expect(sent(LIST)).toStrictEqual([CLEANS]);
    expect(writesSent()).toEqual([0, 0]);
    await land(0);
    await Promise.all(done);
    expect(sent(LIST)).toStrictEqual([CLEANS]);
    expect(writesSent()).toEqual([1, 1]);
  });

  it("holds a second write for a cleanup that began after it", async () => {
    const { land, done } = await pressTwo("during");
    // One at a time: the backend skips a prune while another holds the lock.
    expect(sent(LIST)).toStrictEqual([CLEANS]);
    await land(0);
    expect(sent(LIST)).toStrictEqual([CLEANS, CLEANS]);
    expect(writesSent()).toEqual([1, 0]);
    await land(1);
    await Promise.all(done);
    expect(writesSent()).toEqual([1, 1]);
  });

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
