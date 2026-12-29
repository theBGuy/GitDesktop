import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AutostashOutcome,
  gitFastForwardBehind,
  gitFetch,
  gitFetchRemote,
  gitPull,
  gitPullAutostash,
  gitPullRebaseDecided,
  gitPullRebaseDecidedAutostash,
  type PullDecisionShas,
  type PullMode,
} from "@/lib/git/api";
import { useUpdateFromUpstream } from "@/lib/git/queries";
import { reloadLocalPrs } from "@/lib/pulls/local";
import { queryClient } from "@/lib/query-client";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { invoke } from "@/lib/tauri/invoke";

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  reloadLocalPrs: vi.fn(),
}));

const REPO = "C:/repos/a";
const MOVE = "git_fast_forward_behind";
const MOVED = { moved: 3, approvalsCleared: false };
const DECIDED: PullDecisionShas = {
  branch: "main",
  decision: "keep",
  newTip: "a".repeat(40),
  keepBase: "b".repeat(40),
  dropBase: "c".repeat(40),
  expectedTip: "d".repeat(40),
};
const REAPPLIED: AutostashOutcome = { kind: "reapplied" };

/** Undefined leaves a wrapper its default. */
const PULL_MODES: (PullMode | undefined)[] = [undefined, "merge", "rebase"];

/** Each wrapper the move follows, a pull once per mode: its command, its call, and
 *  the value the command answers with. */
const ROUTES: {
  command: string;
  mode?: PullMode;
  run: () => Promise<unknown>;
  value: AutostashOutcome | undefined;
}[] = [
  { command: "git_fetch", run: () => gitFetch(REPO), value: undefined },
  ...PULL_MODES.flatMap((mode) => [
    {
      command: "git_pull",
      mode,
      run: () => gitPull(REPO, mode),
      value: undefined,
    },
    {
      command: "git_pull_autostash",
      mode,
      run: () => gitPullAutostash(REPO, mode),
      value: REAPPLIED,
    },
  ]),
  {
    command: "git_pull_rebase_decided",
    run: () => gitPullRebaseDecided(REPO, DECIDED),
    value: undefined,
  },
  {
    command: "git_pull_rebase_decided_autostash",
    run: () => gitPullRebaseDecidedAutostash(REPO, DECIDED),
    value: REAPPLIED,
  },
];
const AUTOSTASH_ROUTES = ROUTES.filter((r) => r.value !== undefined);

/** Answers each command by name; a function answer runs, so it can throw. */
let answers: Record<string, unknown>;
const calls = () => vi.mocked(invoke).mock.calls;
const commands = () => calls().map(([command]) => command);

const setting = (fastForwardBehind: unknown) =>
  vi.mocked(loadSettings).mockResolvedValue({
    ...structuredClone(DEFAULT_SETTINGS),
    fastForwardBehind: fastForwardBehind as boolean,
  });

beforeEach(() => {
  answers = {};
  vi.mocked(invoke)
    .mockReset()
    .mockImplementation(async (command: string) => {
      const answer = answers[command];
      return typeof answer === "function" ? answer() : answer;
    });
  vi.mocked(loadSettings).mockReset();
  vi.mocked(reloadLocalPrs).mockReset().mockResolvedValue();
});

describe.each(ROUTES)("$command $mode", ({ command, run, value }) => {
  beforeEach(() => {
    answers[command] = value;
    answers[MOVE] = MOVED;
  });

  it("runs alone while the setting is off", async () => {
    setting(false);
    expect(await run()).toEqual(value);
    expect(commands()).toEqual([command]);
  });

  it("runs alone when the settings can't be read, and still resolves", async () => {
    vi.mocked(loadSettings).mockRejectedValue(new Error("unreadable"));
    expect(await run()).toEqual(value);
    expect(commands()).toEqual([command]);
  });

  it("is followed by the move in the same repository, keeping its own value", async () => {
    setting(true);
    expect(await run()).toEqual(value);
    expect(commands()).toEqual([command, MOVE]);
    expect(calls()[0][1]).toMatchObject({ repoPath: REPO });
    expect(calls()[1][1]).toEqual({ repoPath: REPO });
  });

  it("reads the setting once it has finished, not when it starts", async () => {
    setting(false);
    answers[command] = async () => {
      await Promise.resolve();
      setting(true);
      return value;
    };
    await run();
    expect(commands()).toEqual([command, MOVE]);
  });

  it("settles only after the move does", async () => {
    setting(true);
    let finish: () => void = () => undefined;
    answers[MOVE] = () =>
      new Promise<typeof MOVED>((resolve) => {
        finish = () => resolve(MOVED);
      });
    let settled = false;
    const done = run().then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(commands()).toContain(MOVE));
    expect(settled).toBe(false);
    finish();
    await done;
  });

  it("rejects with its own failure and makes no move", async () => {
    setting(true);
    const failure = { kind: "git", message: "no route" };
    answers[command] = () => {
      throw failure;
    };
    await expect(run()).rejects.toBe(failure);
    expect(commands()).toEqual([command]);
  });

  it("still resolves with its own value when the move fails", async () => {
    setting(true);
    answers[MOVE] = () => {
      throw { kind: "git", message: "locked" };
    };
    expect(await run()).toEqual(value);
    expect(commands()).toEqual([command, MOVE]);
  });
});

describe.each(AUTOSTASH_ROUTES)("$command $mode result", ({ command, run }) => {
  const OUTCOMES: [AutostashOutcome, boolean][] = [
    [{ kind: "opFailedRestored", stderr: "e" }, false],
    [
      {
        kind: "opFailedStashKept",
        stderr: "e",
        inProgress: true,
        holdsStaged: true,
        restored: false,
        unidentified: false,
        lostStash: "a".repeat(40),
      },
      false,
    ],
    [{ kind: "nothingStashed" }, true],
    [{ kind: "reapplied" }, true],
    [{ kind: "reappliedWithoutStaging", stderr: "e" }, true],
    [
      {
        kind: "reapplyConflicted",
        stderr: "e",
        conflicted: true,
        stashSha: null,
        holdsStaged: false,
        unidentified: false,
      },
      true,
    ],
  ];

  it.each(OUTCOMES)("%o: move %s", async (outcome, moves) => {
    setting(true);
    answers[command] = outcome;
    expect(await run()).toEqual(outcome);
    expect(commands()).toEqual(moves ? [command, MOVE] : [command]);
  });
});

describe("a fetch of one named remote", () => {
  it("never makes the move itself", async () => {
    setting(true);
    await gitFetchRemote(REPO, "upstream");
    expect(commands()).toEqual(["git_fetch_remote"]);
  });
});

describe("the move on its own", () => {
  it("runs for a real true only", async () => {
    setting("yes");
    await gitFastForwardBehind(REPO);
    expect(commands()).toEqual([]);
  });
});

describe("a move that cleared a local pull request's approval", () => {
  const steps: string[] = [];
  beforeEach(() => {
    setting(true);
    steps.length = 0;
    answers[MOVE] = { moved: 1, approvalsCleared: true };
    vi.mocked(reloadLocalPrs).mockImplementation(async () => {
      steps.push("reload starts");
      await Promise.resolve();
      steps.push("reload ends");
    });
    vi.spyOn(queryClient, "invalidateQueries").mockImplementation(
      async (filters) => {
        steps.push(JSON.stringify(filters?.queryKey));
      },
    );
    return () => vi.restoreAllMocks();
  });

  it("has them read from disk, then refetched", async () => {
    await gitFetch(REPO);
    expect(steps).toEqual(["reload starts", "reload ends", '["local-prs"]']);
  });

  it("is what asks for that: a move that cleared none does neither", async () => {
    answers[MOVE] = MOVED;
    await gitFetch(REPO);
    expect(commands()).toContain(MOVE);
    expect(steps).toEqual([]);
  });

  it("leaves the fetch resolved when the reload fails", async () => {
    vi.mocked(reloadLocalPrs).mockRejectedValue(new Error("unreadable"));
    await expect(gitFetch(REPO)).resolves.toBeUndefined();
    expect(reloadLocalPrs).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([]);
  });
});

describe("Update from upstream", () => {
  const update = async () => {
    answers.git_remote_default_branch = "main";
    answers.git_merge_preview = { status: "up-to-date" };
    answers[MOVE] = MOVED;
    const client = new QueryClient();
    const { result } = renderHook(() => useUpdateFromUpstream(REPO), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    return result.current.mutateAsync();
  };

  it("makes the move between its fetch and the default-branch read", async () => {
    setting(true);
    expect(await update()).toEqual({ kind: "up-to-date", branch: "main" });
    expect(commands().slice(0, 3)).toEqual([
      "git_fetch_remote",
      MOVE,
      "git_remote_default_branch",
    ]);
    expect(calls()[1][1]).toEqual({ repoPath: REPO });
  });

  it("makes none while the setting is off", async () => {
    setting(false);
    await update();
    expect(commands()).not.toContain(MOVE);
  });
});
