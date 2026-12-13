import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { PULL_DECISION_COPY } from "@/features/repository/PullRebaseDropDialog";
import { SyncControls } from "@/features/repository/SyncControls";
import { presentError } from "@/lib/error-summary";
import {
  forgeDetectForkPrForBranch,
  forgeStatus,
  gitBranches,
  gitBranchRewriteStatus,
  gitFetch,
  gitPull,
  gitPullRebaseDecided,
  gitPullRebaseDecidedAutostash,
  gitRemoteBranches,
  gitRemotePushUrl,
  gitRemotes,
  gitRemoteUrl,
  gitStatus,
} from "@/lib/git/api";
import { BRANCH_PUSH_ACTIVE_MESSAGE, usePush } from "@/lib/git/queries";
import type { Branch, BranchHead } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// `toast` itself is called for the stale-decision line, so the whole export is
// a spy here.
vi.mock("sonner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sonner")>();
  const spy = Object.assign(vi.fn(), {
    ...actual.toast,
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  });
  return { ...actual, toast: spy };
});
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitFetch: vi.fn(),
  forgeStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitBranchRewriteStatus: vi.fn(),
  gitRemoteUrl: vi.fn(),
  gitRemotePushUrl: vi.fn(),
  forgeDetectForkPrForBranch: vi.fn(),
  gitPull: vi.fn(),
  gitPullRebaseDecided: vi.fn(),
  gitPullRebaseDecidedAutostash: vi.fn(),
  gitPush: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => `${path}/.git`,
  repoIdentityStrict: (path: string) => Promise.resolve(`${path}/.git`),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

const REPO = "C:/repos/sync";
const OTHER_REPO = "C:/repos/other";
const URL_ = "https://example.test/sync.git";

// The refusals error.rs pins, verbatim.
const wire = (s: string) => JSON.parse(s) as Record<string, unknown>;
const REPLAY_12 = wire(
  '{"kind":"pullRebaseWouldReplay","message":"Pulling with rebase would replay 12 local commits onto origin/main, which shares no history with main.","branch":"main","upstream":"origin/main","remoteUrl":"https://github.com/acme/app.git","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","count":12,"shallow":false}',
);
const REPLAY_1 = wire(
  '{"kind":"pullRebaseWouldReplay","message":"Pulling with rebase would replay 1 local commit onto origin/main, which shares no history with main.","branch":"main","upstream":"origin/main","remoteUrl":"https://github.com/acme/app.git","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","count":1,"shallow":false}',
);
const REPLAY_12_BODY =
  "origin/main (https://github.com/acme/app.git) has no commit in common with main. Pulling with rebase replays all 12 local commits onto it.";
const SHAS = {
  branch: "main",
  decision: "keep",
  newTip: "3333333333333333333333333333333333333333",
  keepBase: "3333333333333333333333333333333333333333",
  dropBase: "3333333333333333333333333333333333333333",
  expectedTip: "1111111111111111111111111111111111111111",
};
const SHALLOW =
  "This is a shallow clone, which can hide shared history. Run git fetch --unshallow in a terminal, then try again.";
const OTHER_QUESTION =
  "Didn't pull — that question was for another repository. Switch back to it and try again.";

const head: BranchHead = {
  name: "main",
  detached: false,
  oid: "1111111111111111111111111111111111111111",
  upstream: "origin/main",
  ahead: 12,
  behind: 3,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamBranch: "main",
  pushNameMismatch: false,
  upstreamIsRemoteDefault: false,
  pushRemote: "origin",
  pushBranch: "main",
};
const mainRow = {
  name: "main",
  isCurrent: true,
  upstream: "origin/main",
  lastCommitDate: "2026-11-01T10:00:00Z",
  archived: false,
  upstreamAhead: 12,
  upstreamBehind: 3,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamRemoteRef: "refs/remotes/origin/main",
  keepLocal: false,
  upstreamIsRemoteDefault: false,
} as Branch;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: head,
    entries: [],
  }));
  vi.mocked(gitBranches).mockImplementation(async () => [mainRow]);
  vi.mocked(gitRemotes).mockImplementation(async () => ["origin"]);
  vi.mocked(gitRemoteBranches).mockImplementation(async () => []);
  vi.mocked(gitBranchRewriteStatus).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(gitFetch).mockResolvedValue(undefined);
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(gitRemoteUrl).mockResolvedValue(URL_);
  vi.mocked(gitRemotePushUrl).mockResolvedValue(URL_);
  vi.mocked(forgeDetectForkPrForBranch).mockResolvedValue(null);
  vi.mocked(gitPull).mockRejectedValue(REPLAY_12);
  vi.mocked(gitPullRebaseDecided).mockResolvedValue(undefined);
  vi.mocked(gitPullRebaseDecidedAutostash).mockImplementation(
    () => new Promise(() => undefined),
  );
  useUiStore.setState({ repoPath: REPO });
});

afterEach(() => {
  const pending = useConfirm.getState().request;
  if (pending) act(() => useConfirm.getState().answer(false));
  vi.restoreAllMocks();
});

async function renderBar() {
  const user = userEvent.setup();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SyncControls repoPath={REPO} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(gitBranches).toHaveBeenCalled());
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Pull options" }),
    ).not.toHaveAttribute("aria-disabled"),
  );
  return { user, queryClient, view };
}

/** A real push left pending by the never-settling `gitPush` mock, so the hold
 *  reads the key the push family files. */
function PushHarness() {
  const push = usePush(REPO);
  return (
    <button
      type="button"
      onClick={() =>
        void push.mutateAsync({ setUpstream: false, branch: "main" })
      }
    >
      start main push
    </button>
  );
}

/** Starts a push of `main` in the bar's cache, left pending. */
async function startPush(client: QueryClient) {
  const before = client.getMutationCache().findAll({ status: "pending" });
  render(
    <QueryClientProvider client={client}>
      <PushHarness />
    </QueryClientProvider>,
  );
  // Not user-event: the open confirm makes the page behind it inert.
  fireEvent.click(
    screen.getByRole("button", { name: "start main push", hidden: true }),
  );
  await waitFor(() =>
    expect(
      client.getMutationCache().findAll({ status: "pending" }),
    ).toHaveLength(before.length + 1),
  );
}

/** Opens Pull options and holds every animation frame, so the menu's
 *  close-settled frame waits for `flush`. */
async function holdMenuClose(user: ReturnType<typeof userEvent.setup>) {
  const frames: FrameRequestCallback[] = [];
  await user.click(pullOptions());
  const item = await screen.findByRole("menuitem", {
    name: /^Pull with rebase/,
  });
  const raf = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
  await user.click(item);
  await waitFor(() => expect(gitPull).toHaveBeenCalled());
  await act(() => Promise.resolve());
  return {
    flush: async () => {
      raf.mockRestore();
      await act(async () => {
        for (const cb of frames.splice(0)) cb(performance.now());
      });
    },
  };
}

/** Captures useCloseSettled's 500 ms fallback (`CLOSE_SETTLE_BOUND_MS`)
 *  instead of arming it. That timer is armed only inside `waitClosed()`, so
 *  one capture proves a caller is parked there; `release` then frees it
 *  deterministically, held frames first. */
function holdCloseFallback() {
  const captured: (() => void)[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === 500) {
      captured.push(fn);
      return 0;
    }
    return realSetTimeout(fn, ms, ...rest);
  }) as typeof setTimeout);
  const restore = () => timer.mockRestore();
  return {
    captured,
    restore,
    release: async (flush: () => Promise<void>) => {
      await flush();
      restore();
      await act(async () => {
        for (const fn of captured.splice(0)) fn();
      });
    },
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const pullOptions = () => screen.getByRole("button", { name: "Pull options" });

async function pullWithRebase(user: ReturnType<typeof userEvent.setup>) {
  await user.click(pullOptions());
  await user.click(
    await screen.findByRole("menuitem", { name: /^Pull with rebase/ }),
  );
}

/** Pulls with rebase and waits for the replay question, focused on Cancel. */
async function askedReplay() {
  const r = await renderBar();
  await pullWithRebase(r.user);
  await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toHaveTextContent(/^Cancel$/),
  );
  return r;
}

describe("the replay confirm", () => {
  it.each([
    [
      "plural, with a URL",
      REPLAY_12,
      "origin/main (https://github.com/acme/app.git) has no commit in common with main. Pulling with rebase replays all 12 local commits onto it.",
      "Replay 12 commits",
    ],
    [
      "singular, with a URL",
      REPLAY_1,
      "origin/main (https://github.com/acme/app.git) has no commit in common with main. Pulling with rebase replays your 1 local commit onto it.",
      "Replay 1 commit",
    ],
    [
      "plural, without a URL",
      { ...REPLAY_12, remoteUrl: null },
      "origin/main has no commit in common with main. Pulling with rebase replays all 12 local commits onto it.",
      "Replay 12 commits",
    ],
  ])("asks with the approved copy (%s)", async (_, refusal, body, label) => {
    vi.mocked(gitPull).mockRejectedValue(refusal);
    await askedReplay();
    const req = useConfirm.getState().request;
    expect(req?.title).toBe("main and origin/main share no history");
    expect(req?.body).toBe(body);
    expect(req?.confirmLabel).toBe(label);
    expect(gitPull).toHaveBeenCalledWith(REPO, "rebase");
  });

  it.each(["Cancel", "Escape"])(
    "%s answers with no api call and returns focus to Pull options",
    async (how) => {
      const { user } = await askedReplay();
      if (how === "Cancel") await user.click(document.activeElement as Element);
      else await user.keyboard("{Escape}");
      await waitFor(() => expect(useConfirm.getState().request).toBeNull());
      await waitFor(() => expect(pullOptions()).toHaveFocus());
      expect(gitPullRebaseDecided).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("Replay runs the decided rebase with the refusal's SHAs", async () => {
    let release!: () => void;
    const pending = {
      promise: new Promise<void>((resolve) => {
        release = resolve;
      }),
      resolve: () => release(),
    };
    vi.mocked(gitPullRebaseDecided).mockReturnValue(pending.promise);
    await askedReplay();
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(gitPullRebaseDecided).toHaveBeenCalledTimes(1));
    expect(gitPullRebaseDecided).toHaveBeenCalledWith(REPO, SHAS);
    await waitFor(() => expect(pullOptions()).toHaveFocus());
    await act(async () => pending.resolve());
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Pulled with rebase", {
        description: "Replayed your commits onto origin/main",
      }),
    );
    expect(pullOptions()).toHaveFocus();
  });

  it.each([
    [
      "a shallow refusal appends the shallow next step",
      true,
      `${REPLAY_12_BODY} ${SHALLOW}`,
    ],
    ["a refusal that isn't shallow appends nothing", false, REPLAY_12_BODY],
  ])("%s", async (_, shallow, body) => {
    vi.mocked(gitPull).mockRejectedValue({ ...REPLAY_12, shallow });
    await askedReplay();
    expect(useConfirm.getState().request?.body).toBe(body);
  });

  it("a push of the branch running at Replay refuses and rebases nothing", async () => {
    const { queryClient } = await askedReplay();
    await startPush(queryClient);
    act(() => useConfirm.getState().answer(true));
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(BRANCH_PUSH_ACTIVE_MESSAGE),
    );
    await act(() => Promise.resolve());
    expect(gitPullRebaseDecided).not.toHaveBeenCalled();
  });

  it("asks once the menu's close completes, never on the fallback timer", async () => {
    const { user } = await renderBar();
    // Only the close-complete frame can release the ask.
    const fallback = holdCloseFallback();
    const { flush } = await holdMenuClose(user);
    await waitFor(() => expect(fallback.captured).toHaveLength(1));
    expect(useConfirm.getState().request).toBeNull();
    await flush();
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    fallback.restore();
    await waitFor(() =>
      expect(document.activeElement).toHaveTextContent(/^Cancel$/),
    );
  });

  it("an unmount while the menu closes asks nothing and toasts the refusal", async () => {
    const { user, view } = await renderBar();
    const fallback = holdCloseFallback();
    const { flush } = await holdMenuClose(user);
    // The fallback is armed only inside `waitClosed()`, so the ask is parked
    // there, and the caller's own arms have raised nothing.
    await waitFor(() => expect(fallback.captured).toHaveLength(1));
    expect(toast.error).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBeNull();
    view.unmount();
    await fallback.release(flush);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(REPLAY_12.message);
    expect(useConfirm.getState().request).toBeNull();
    expect(gitPullRebaseDecided).not.toHaveBeenCalled();
  });

  it("a dirty-tree failure settling after an unmount toasts it and starts no recovery", async () => {
    const failure = {
      kind: "git",
      message: "error: cannot pull with rebase: You have unstaged changes.",
      stderr: "error: cannot pull with rebase: You have unstaged changes.",
    };
    const decidedRun = deferred();
    vi.mocked(gitPullRebaseDecided).mockReturnValue(decidedRun.promise);
    const { view } = await askedReplay();
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(gitPullRebaseDecided).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => decidedRun.reject(failure));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
      presentError(failure).summary,
    );
    expect(gitPullRebaseDecidedAutostash).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /stash/i })).toBeNull();
  });

  it("a stale decision settling after an unmount still toasts the branch-moved line", async () => {
    const decidedRun = deferred();
    vi.mocked(gitPullRebaseDecided).mockReturnValue(decidedRun.promise);
    const { view } = await askedReplay();
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(gitPullRebaseDecided).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () =>
      decidedRun.reject({
        kind: "command",
        message: "PULL_DECISION_STALE: HEAD moved",
      }),
    );
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("The branch moved — pull again."),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a stale decision toasts the branch-moved line", async () => {
    vi.mocked(gitPullRebaseDecided).mockRejectedValue({
      kind: "command",
      message: "PULL_DECISION_STALE: HEAD moved",
    });
    await askedReplay();
    act(() => useConfirm.getState().answer(true));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("The branch moved — pull again."),
    );
  });

  it("a conflict whose report quotes the stale marker shows the conflict", async () => {
    const report =
      'error: could not apply abc1234... fix PULL_DECISION_STALE: HEAD moved\nhint: Resolve all conflicts manually, then run "git rebase --continue".';
    expect(report).toContain("PULL_DECISION_STALE:");
    vi.mocked(gitPullRebaseDecided).mockRejectedValue({
      kind: "conflict",
      op: "rebase",
      paths: ["f.txt"],
      report,
      message: report,
    });
    await askedReplay();
    act(() => useConfirm.getState().answer(true));
    await waitFor(() =>
      expect(
        vi.mocked(toast).mock.calls.length +
          vi.mocked(toast.error).mock.calls.length,
      ).toBe(1),
    );
    expect(toast).not.toHaveBeenCalledWith("The branch moved — pull again.");
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
      "Rebase paused — resolve the conflicts, then continue.",
    );
  });

  it("a command error with the stale marker after other text takes the error path", async () => {
    const failure = {
      kind: "command",
      message: "error: PULL_DECISION_STALE: x",
    };
    vi.mocked(gitPullRebaseDecided).mockRejectedValue(failure);
    await askedReplay();
    act(() => useConfirm.getState().answer(true));
    await waitFor(() =>
      expect(
        vi.mocked(toast).mock.calls.length +
          vi.mocked(toast.error).mock.calls.length,
      ).toBe(1),
    );
    expect(toast).not.toHaveBeenCalledWith("The branch moved — pull again.");
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
      presentError(failure).summary,
    );
  });

  it("a dirty tree hands the stash recovery the same SHAs", async () => {
    vi.mocked(gitPullRebaseDecided).mockRejectedValue({
      kind: "git",
      message: "error: cannot pull with rebase: You have unstaged changes.",
      stderr: "error: cannot pull with rebase: You have unstaged changes.",
    });
    const { user } = await askedReplay();
    act(() => useConfirm.getState().answer(true));
    // The recovery either asks first or runs at once, by setting.
    await waitFor(async () => {
      if (vi.mocked(gitPullRebaseDecidedAutostash).mock.calls.length) return;
      const stash = screen.queryByRole("button", { name: /stash/i });
      if (stash) await user.click(stash);
      expect(gitPullRebaseDecidedAutostash).toHaveBeenCalled();
    });
    expect(gitPullRebaseDecidedAutostash).toHaveBeenCalledWith(REPO, {
      op: "pullRebaseDecided",
      ...SHAS,
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a refusal settling after a repo switch only toasts, naming its repo", async () => {
    vi.mocked(gitPull).mockImplementation(async () => {
      useUiStore.setState({ repoPath: OTHER_REPO });
      throw REPLAY_12;
    });
    const { user } = await renderBar();
    await pullWithRebase(user);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      REPLAY_12.message,
      expect.objectContaining({ description: "In sync" }),
    );
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain(
      "Pull blocked",
    );
    expect(useConfirm.getState().request).toBeNull();
  });

  it("a repo switch while the menu closes asks nothing and toasts the refusal", async () => {
    const { user } = await renderBar();
    const fallback = holdCloseFallback();
    const { flush } = await holdMenuClose(user);
    // Parked in `waitClosed()`, as in the unmount case above.
    await waitFor(() => expect(fallback.captured).toHaveLength(1));
    expect(toast.error).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBeNull();
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    await fallback.release(flush);
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      REPLAY_12.message,
      expect.objectContaining({ description: "In sync" }),
    );
    expect(useConfirm.getState().request).toBeNull();
    expect(toast.info).not.toHaveBeenCalledWith(OTHER_QUESTION);
    expect(gitPullRebaseDecided).not.toHaveBeenCalled();
  });

  it("with the repo unchanged across the close, it asks", async () => {
    await askedReplay();
    expect(toast.info).not.toHaveBeenCalledWith(OTHER_QUESTION);
    expect(toast.error).not.toHaveBeenCalled();
    expect(gitPullRebaseDecided).not.toHaveBeenCalled();
  });
});

// Shaped as error.rs's pinned drop refusal, with four distinct SHAs so a swap
// of any two decision arguments changes the call.
const DROP = wire(
  '{"kind":"pullRebaseWouldDrop","message":"Pulling with rebase would drop 1 commit that origin/main no longer contains.","branch":"main","upstream":"origin/main","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","mergeBase":"4444444444444444444444444444444444444444","forkPoint":"5555555555555555555555555555555555555555","commits":[{"sha":"5555555555555555555555555555555555555555","subject":"V the victim","author":"Ada","authorDate":"2026-08-28T23:37:38-04:00"}]}',
);

describe("the drop question", () => {
  it.each([
    ["keep", PULL_DECISION_COPY.keep.action],
    ["drop", PULL_DECISION_COPY.drop.action],
  ] as const)(
    "%s sends the new tip, both bases and the branch tip",
    async (decision, label) => {
      vi.mocked(gitPull).mockRejectedValue(DROP);
      const { user } = await renderBar();
      await pullWithRebase(user);
      const button = await screen.findByRole("button", { name: label });
      await user.click(button);
      await waitFor(() =>
        expect(gitPullRebaseDecided).toHaveBeenCalledTimes(1),
      );
      expect(gitPullRebaseDecided).toHaveBeenCalledWith(REPO, {
        branch: "main",
        decision,
        newTip: "3333333333333333333333333333333333333333",
        keepBase: "3333333333333333333333333333333333333333",
        dropBase: "5555555555555555555555555555555555555555",
        expectedTip: "1111111111111111111111111111111111111111",
      });
      expect(useConfirm.getState().request).toBeNull();
    },
  );
});
