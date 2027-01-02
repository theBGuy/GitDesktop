// The Keep dialog in the host that mounts it, over the real store and the api that answers
// when told.
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import type { SessionCommits, SessionSummary } from "@/features/agent/contract";
import { AgentDialogsHost } from "@/features/agent/dialogs/AgentDialogsHost";
import { useAgentStore } from "@/features/agent/store";
import { askKeep } from "@/features/agent/store/actions";
import { useAgentDialogs } from "@/features/agent/store/dialogs";
import { useGoneFolders } from "@/features/agent/store/folders";
import { createAiClient } from "@/lib/ai/client";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import {
  gitBranchAhead,
  gitBranchDiff,
  gitBranches,
  gitOpState,
  gitRecentCommits,
  gitRemoteBranches,
  gitStatus,
  readRepoInstructions,
} from "@/lib/git/api";
import { branchesOptions } from "@/lib/git/queries";
import { queryClient } from "@/lib/query-client";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { type Feed, feedingClient } from "./ai-feed-client";
import {
  callsOf,
  commitsAre,
  fake,
  freshFake,
  holdFade,
  OF,
  saidIn,
  settle,
  settledAs,
} from "./fixtures/agent/store-harness";
import {
  NO_WORKSPACE,
  OTHER_REPO,
  REPO,
  summary,
  working,
  worktree,
} from "./fixtures/agent/summaries";

const { settings, refusal } = vi.hoisted(() => ({
  settings: { hideAi: false, provider: "ollama" },
  refusal: vi.fn(),
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({
  endSessionShell: async () => undefined,
  releaseFolder: async (folder: string) => {
    fake.log.push(`release ${folder}`);
    return { forget: async () => undefined, done: () => undefined };
  },
}));
vi.mock("@/lib/stores/worktree-removal", () => ({
  certainRemoveRefusal: refusal,
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => ({
    ...structuredClone(DEFAULT_SETTINGS),
    ai: { ...DEFAULT_SETTINGS.ai, provider: settings.provider },
  })),
}));
vi.mock("@/lib/settings/queries", async (original) => ({
  ...(await original<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => !settings.hideAi,
  useAiConfigured: () => settings.provider === "ollama",
}));
vi.mock("@/lib/branch-rules/queries", async (original) => ({
  ...(await original<typeof import("@/lib/branch-rules/queries")>()),
  useEffectiveBranchRules: () => EMPTY_BRANCH_RULES,
}));
vi.mock("@/lib/ai/client", async (original) => ({
  ...(await original<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/ai/ignore", async (original) => ({
  ...(await original<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
  filterPathsByAiIgnore: vi.fn(async () => ({
    paths: [],
    excluded: 0,
    unreadable: 0,
  })),
}));
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  gitBranches: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitBranchAhead: vi.fn(),
  gitBranchDiff: vi.fn(),
  gitRecentCommits: vi.fn(),
  gitStatus: vi.fn(),
  gitOpState: vi.fn(),
  readRepoInstructions: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

const NONE = { names: [], key: "" };
const WORDS = { title: "Retry uploads", description: "Three times." };
const KEPT = {
  branch: "retry-failed-uploads",
  head: "h",
  joined: true,
  warning: null,
};
const LEFT = {
  kind: "agentSession",
  code: "ignoredLeft",
  message: "draft.local isn't in any commit.",
};
const COUNTING = "Counting the session's commits.";
const LOSS =
  "Git ignores .env.local and uploads/, so no commit has them, and they go with this session's folder. This can't be undone.";

/** Its work is in its commits. */
const CLEAN = { files: 0, additions: 0, deletions: 0 };
const session = (change: Partial<SessionSummary> = {}) =>
  summary("a", {
    title: "Retry failed uploads",
    changes: CLEAN,
    workspace: { ...worktree("a"), base: "a".repeat(40) },
    ...change,
  });
const named = (change: Partial<SessionSummary> = {}) =>
  session({ workspace: { ...worktree("a"), branch: "fix/upload" }, ...change });

const upsert = (...sessions: SessionSummary[]) =>
  useAgentStore.setState(({ summaries }) => ({
    summaries: {
      ...summaries,
      ...Object.fromEntries(sessions.map((one) => [one.id, one])),
    },
  }));
const ignores = (names: string[]) => {
  fake.ignored = async (id) => ({ names: id === "a" ? names : [], more: 0 });
};

// jsdom lays nothing out, so it has none.
Element.prototype.scrollIntoView ??= () => undefined;

// Its first load can take longer than a query waits.
beforeAll(() => import("@/features/agent/dialogs/AgentDialogs"));

let feeds: Feed[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  feeds = [];
  settings.hideAi = false;
  settings.provider = "ollama";
  queryClient.clear();
  Object.assign(fake, freshFake());
  fake.answers = {};
  fake.settles = async (id) =>
    settledAs(useAgentStore.getState().summaries[id].workspace.branch);
  commitsAre({ words: WORDS, only: WORDS });
  refusal.mockResolvedValue(null);
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
  });
  useAgentStore.setState({
    summaries: {},
    open: {},
    busy: {},
    activeId: "a",
    sideId: null,
  });
  useConfirm.setState((s) => ({
    request: null,
    closesCompleted: s.closesCompleted + 1,
  }));
  useAgentDialogs.setState({ dialog: null, isSubmitting: false, closes: 0 });
  useGoneFolders.setState({ paths: new Set() });
  vi.mocked(gitBranches).mockResolvedValue([
    { name: "main" },
    { name: "gd/session/a" },
  ] as never);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitStatus).mockImplementation(
    async () =>
      ({
        branch: {
          name: useAgentStore.getState().summaries.a?.workspace.branch,
        },
        entries: [],
      }) as never,
  );
  vi.mocked(gitOpState).mockResolvedValue({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
  } as never);
  vi.mocked(gitBranchAhead).mockResolvedValue([
    { subject: "Retry uploads" },
  ] as never);
  vi.mocked(gitRecentCommits).mockResolvedValue([]);
  vi.mocked(readRepoInstructions).mockResolvedValue(null as never);
  vi.mocked(gitBranchDiff).mockResolvedValue({
    text: "diff --git a/a.ts b/a.ts\n+x\n",
    truncated: false,
    files: [{ path: "a.ts", additions: 1, deletions: 0 }],
    excludedFiles: 0,
    unreadableFiles: 0,
  } as never);
  vi.mocked(createAiClient).mockImplementation(async () =>
    feedingClient(
      () => undefined,
      (feed) => void feeds.push(feed),
    ),
  );
});
afterEach(() => {
  act(() => useAgentDialogs.setState({ dialog: null, isSubmitting: false }));
});

/** The button that opens it, while the session isn't kept. */
function Opener() {
  const isKept = useAgentStore((s) => s.summaries.a?.kept);
  return (
    <div data-agent-screen="" tabIndex={-1}>
      {!isKept && (
        <button type="button" onClick={() => void askKeep("a")}>
          Opener
        </button>
      )}
    </div>
  );
}

/** Presses Keep on `a`, with these sessions in the store. */
async function open(...sessions: SessionSummary[]) {
  upsert(...sessions);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={queryClient}>
      <Opener />
      <AgentDialogsHost />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  await user.click(opener());
  await screen.findByRole("dialog");
  return user;
}
const opener = () => screen.getByText("Opener");
const dialog = () => screen.queryByRole("dialog");
const button = (name: string) => screen.getByRole("button", { name });
const title = () => screen.findByLabelText("Commit title");
const nameField = () => screen.getByLabelText("Branch name");
const box = () => screen.getByRole("checkbox");
/** The press, once nothing holds it. */
async function ready(name = "Keep") {
  await waitFor(() =>
    expect(button(name)).not.toHaveAttribute("aria-disabled", "true"),
  );
  return button(name);
}
const keeps = () => callsOf("keepSessionAs").map(({ args }) => args);
/** Presses and waits until the engine has it. */
async function press(
  user: ReturnType<typeof userEvent.setup>,
  name = "Keep",
  times = 1,
) {
  await user.click(await ready(name));
  await waitFor(() => expect(keeps()).toHaveLength(times));
}
const answer = (at: number, how: "resolve" | "reject", value: unknown) =>
  act(async () => {
    await callsOf("keepSessionAs")[at][how](value);
    await settle();
  });
const isOver = () => waitFor(() => expect(dialog()).toBeNull());

describe("what it sends", () => {
  it.each<
    [string, Partial<SessionSummary>, object | undefined, object, string?]
  >([
    ["one commit as it is", {}, undefined, {}],
    [
      "one commit beside uncommitted work, joined",
      { notCommitted: "It can't commit." },
      undefined,
      { join: { ...WORDS, of: OF } },
    ],
    [
      "several as one",
      {},
      { count: 3, all: 3, words: null },
      { join: { title: "Retry", description: "", of: OF } },
      "Retry",
    ],
    [
      "one commit that nobody gave words, with its new ones",
      {},
      { words: null, only: null },
      { join: { title: "Retry", description: "", of: OF } },
      "Retry",
    ],
  ])("%s", async (_, change, counted, join, typed) => {
    if (counted) commitsAre(counted);
    const user = await open(session(change));
    expect(nameField()).toHaveValue("retry-failed-uploads");
    if (typed) await user.type(await title(), typed);
    await press(user);
    expect(keeps()).toEqual([
      ["a", { branch: "retry-failed-uploads", ...join }, NONE],
    ]);
  });

  it.each([1, 3])(
    "asks for a title that nobody wrote, once it is pressed: %s",
    async (count) => {
      commitsAre({ count, all: count, words: null, only: null });
      const user = await open(session());
      expect(await title()).toHaveValue("");
      await waitFor(() => expect(nameField()).toHaveFocus());
      await waitFor(() =>
        expect(button("Keep")).toHaveAccessibleDescription("Required"),
      );
      expect(await title()).toBeValid();
      expect(await title()).not.toHaveAccessibleDescription();
      await user.type(nameField(), "{Enter}");
      await waitFor(async () => expect(await title()).toHaveFocus());
      expect(await title()).toHaveAccessibleDescription("Required");
      expect(keeps()).toEqual([]);
    },
  );

  it("all commits as they are, by the other choice", async () => {
    commitsAre({ count: 3, all: 3, words: null });
    const user = await open(session());
    await title();
    await user.click(screen.getByRole("radio", { name: "All 3 commits" }));
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    await press(user);
    expect(keeps()).toEqual([["a", { branch: "retry-failed-uploads" }, NONE]]);
  });

  it("the name and the words that were typed", async () => {
    const user = await open(session());
    await user.clear(nameField());
    await user.type(nameField(), "fix/my upload");
    await user.clear(await title());
    await user.type(await title(), "Other");
    await press(user);
    expect(keeps()).toEqual([
      [
        "a",
        {
          branch: "fix/my-upload",
          join: { title: "Other", description: "Three times.", of: OF },
        },
        NONE,
      ],
    ]);
  });
});

describe("what it shows", () => {
  const text = () => dialog()?.textContent;

  it("says what a Keep does, over the name", async () => {
    await open(session());
    expect(dialog()).toHaveAccessibleName("Keep this session");
    expect(dialog()).toHaveAccessibleDescription(
      "Removes the session's worktree and leaves its work on this branch. You can resume the session later.",
    );
    await waitFor(() => expect(nameField()).toHaveFocus());
  });

  it("names a session that isn't on screen", async () => {
    useAgentStore.setState({ activeId: null });
    await open(session());
    expect(dialog()).toHaveAccessibleName("Keep “Retry failed uploads”");
  });

  it("names the branch that has a name, and asks for no words", async () => {
    ignores([".env.local", "uploads/"]);
    await open(named());
    expect(dialog()).toHaveAccessibleDescription(
      "Removes the session's worktree and leaves its work on fix/upload. You can resume the session later.",
    );
    expect(screen.queryByLabelText("Branch name")).toBeNull();
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    expect(callsOf("sessionCommits")).toEqual([]);
    expect(screen.getByRole("status")).toHaveTextContent(LOSS);
    await waitFor(() => expect(button("Cancel")).toHaveFocus());
  });

  it("leads with what goes, in the loss line and on the button", async () => {
    ignores([".env.local", "uploads/"]);
    await open(session());
    await ready("Keep and delete");
    expect(screen.getByRole("status")).toHaveTextContent(LOSS);
  });

  it("says when nobody could look", async () => {
    fake.ignored = () => Promise.reject(new Error("too slow"));
    await open(session());
    await ready("Keep and delete");
    expect(screen.getByRole("status")).toHaveTextContent(
      "GitDesktop couldn't check this session's folder for files Git ignores. They are in no commit, so any in there go with the folder. This can't be undone.",
    );
  });

  it.each<[string, Partial<SessionSummary>, () => void]>([
    [
      "is only partly there",
      { removingSince: 1, removingBy: "halfGone", groupId: "g" },
      () => undefined,
    ],
    [
      "is gone",
      {},
      () => useGoneFolders.setState({ paths: new Set(["C:/worktrees/a"]) }),
    ],
  ])("offers no words where the folder %s", async (_, change, before) => {
    before();
    const user = await open(session(change), summary("b", { groupId: "g" }));
    await press(user);
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(keeps()).toEqual([["a", { branch: "retry-failed-uploads" }, NONE]]);
  });

  it("says that staged files go into the one commit", async () => {
    commitsAre({ count: 3, all: 3, words: null, staged: "s1" });
    const user = await open(session());
    const staged =
      "Files that are staged in this session's folder go into this commit too.";
    expect(await title()).toHaveAccessibleDescription(staged);
    await user.click(screen.getByRole("radio", { name: "All 3 commits" }));
    expect(dialog()).not.toHaveTextContent(staged);
  });

  it("calls an untouched empty name missing once it was pressed", async () => {
    const user = await open(session({ title: "🚀" }));
    await title();
    expect(nameField()).toHaveValue("");
    expect(nameField()).toBeRequired();
    await waitFor(() =>
      expect(button("Keep")).toHaveAccessibleDescription("Required"),
    );
    expect(nameField()).not.toBeInvalid();
    expect(nameField()).not.toHaveAccessibleDescription();
    await user.type(await title(), "{Enter}");
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(nameField()).toHaveAccessibleDescription("Required");
    expect(keeps()).toEqual([]);
  });

  it("tells its two Generates apart", async () => {
    await open(session());
    await title();
    expect(
      screen
        .getAllByRole("button", { name: /^Generate from changes/ })
        .map((one) => one.textContent),
    ).toEqual([
      "Generate from changes",
      "Generate from changes for the commit",
    ]);
  });

  it("offers no Generate while the AI features are hidden", async () => {
    settings.hideAi = true;
    await open(session());
    await title();
    expect(text()).not.toContain("Generate");
    expect(text()).not.toContain("Set up");
  });
});

describe("the others on the task", () => {
  const arm = { groupId: "g" };

  it("starts with the others left alone", async () => {
    const user = await open(session(arm), summary("b", arm));
    await ready();
    expect(box()).not.toBeChecked();
    expect(box()).toHaveAccessibleName(
      "Discard the other session on this task",
    );
    expect(box()).toHaveAccessibleDescription(
      "Deletes its worktree, branch and conversation, throwing away its work. A session that still works stays. This can't be undone.",
    );
    await press(user);
    await answer(0, "resolve", KEPT);
    await isOver();
    expect(callsOf("discardSession")).toEqual([]);
  });

  it("brings what the tick deletes into view, and keeps the focus", async () => {
    const scrolls = vi.spyOn(Element.prototype, "scrollIntoView");
    const shown = () =>
      scrolls.mock.calls.map(([how], i) => [scrolls.mock.contexts[i], how]);
    const user = await open(session(arm), summary("b", arm), summary("c", arm));
    await ready();
    scrolls.mockClear();
    await user.click(box());
    const text = document.getElementById(
      box().getAttribute("aria-describedby") ?? "",
    );
    expect(text).toHaveTextContent(/^Deletes their worktrees/);
    expect(shown()).toEqual([[text, { block: "nearest" }]]);
    expect(box()).toHaveFocus();
    await user.click(box());
    expect(box()).not.toBeChecked();
    expect(shown()).toHaveLength(1);
    scrolls.mockRestore();
  });

  it("says that the other one's branch stays where it has a name", async () => {
    await open(
      session(arm),
      summary("c", {
        ...arm,
        workspace: { ...worktree("c"), branch: "fix/c" },
      }),
    );
    await ready();
    expect(box()).toHaveAccessibleDescription(
      "Deletes its worktree and conversation. Its branch fix/c stays, with everything that is committed. A session that still works stays. This can't be undone.",
    );
  });

  it("closes as soon as it is kept, and then discards those that were ticked", async () => {
    const user = await open(
      session(arm),
      summary("b", arm),
      summary("c", {
        ...arm,
        workspace: { ...worktree("c"), branch: "fix/c" },
      }),
      working("d", arm),
      summary("chat", {
        workspace: NO_WORKSPACE,
        links: [{ type: "sideOf", sessionId: "b" }],
      }),
    );
    await ready();
    expect(box()).toHaveAccessibleName(
      "Discard the 2 other sessions on this task",
    );
    expect(box()).toHaveAccessibleDescription(
      "Deletes their worktrees and conversations, and each branch you haven't named, with the work on it. A branch you named stays, with everything that is committed. Their side chat goes too. A session that still works stays. This can't be undone.",
    );
    await user.click(box());
    await press(user, "Keep and discard");
    await answer(0, "resolve", KEPT);
    expect(useAgentDialogs.getState().dialog).toBeNull();
    await waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    expect(useAgentStore.getState().busy).toEqual({ b: "discard" });
    expect(callsOf("discardSession")[0].args[2]).toEqual({
      nothing: false,
      ignored: NONE,
    });
    await act(async () => {
      await callsOf("discardSession")[0].resolve();
      await settle();
    });
    await waitFor(() =>
      expect(callsOf("discardSession").map(({ args }) => args[0])).toEqual([
        "b",
        "c",
      ]),
    );
  });

  const turn = (endedAt: number) => ({
    last: { outcome: "done", endedAt, access: "edit" } as const,
  });
  const first = { turns: 1, lastTurnId: "t1" };
  it.each<[string, () => void, boolean]>([
    [
      "goes when the other one did a turn in between",
      () => upsert(summary("b", { ...arm, ...first, ...turn(5) })),
      false,
    ],
    [
      "goes when the other one did a turn and went back before it",
      () =>
        upsert(summary("b", { ...arm, ...first, turns: 2, lastTurnId: "t2" })),
      false,
    ],
    ["stays when it did nothing", () => undefined, true],
  ])("the tick %s, before this one's next turn", async (_, moves, stays) => {
    const user = await open(session(arm), summary("b", { ...arm, ...first }));
    await ready();
    await user.click(box());
    act(moves);
    act(() => upsert(session({ ...arm, ...turn(9) })));
    await ready(stays ? "Keep and discard" : "Keep");
    expect((box() as HTMLInputElement).getAttribute("aria-checked")).toBe(
      String(stays),
    );
  });

  it("asks again without one that went back to work, and keeps what was typed", async () => {
    const user = await open(session(arm), summary("b", arm), summary("c", arm));
    await user.clear(await title());
    await user.type(await title(), "Other");
    await ready();
    await user.click(box());
    act(() => upsert(working("c", arm)));
    await user.click(await ready("Keep and discard"));
    await waitFor(() =>
      expect(box()).toHaveAccessibleName(
        "Discard the other session on this task",
      ),
    );
    expect(keeps()).toEqual([]);
    expect(await title()).toHaveValue("Other");
    expect(box()).toBeChecked();
    await press(user, "Keep and discard");
  });
});

describe("what holds the press", () => {
  it("holds Keep until the commits are counted", async () => {
    fake.answers = {};
    await open(session());
    await settle();
    expect(button("Keep")).toHaveAccessibleDescription(COUNTING);
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    await act(async () => {
      await callsOf("sessionCommits").at(-1)?.reject();
    });
    await ready();
    expect(dialog()).toHaveTextContent(
      "GitDesktop couldn't read this session's commits, so they stay as they are.",
    );
  });

  it("counts the commits again when the dialog opens", async () => {
    const user = await open(session());
    await title();
    await user.keyboard("{Escape}");
    await isOver();
    // Two more of the same file, typed in the session's terminal: nothing else tells of them.
    fake.answers = {};
    await user.click(opener());
    await screen.findByRole("dialog");
    await waitFor(() =>
      expect(button("Keep")).toHaveAccessibleDescription(COUNTING),
    );
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    commitsAre({ count: 3, all: 3, words: null });
    await act(async () => {
      await callsOf("sessionCommits")
        .at(-1)
        ?.resolve(fake.answers.sessionCommits);
    });
    await screen.findByRole("radio", { name: "One commit" });
    screen.getByRole("radio", { name: "All 3 commits" });
  });

  it("holds it while the folder is looked through", async () => {
    fake.ignored = () => new Promise(() => undefined);
    await open(session());
    await title();
    expect(button("Keep")).toHaveAccessibleDescription(
      "Checking the session's folder for files Git ignores.",
    );
  });

  it("holds it while the session works, and looks again after the turn", async () => {
    const user = await open(session());
    await user.type(await title(), " again");
    act(() => upsert(session({ phase: "running" })));
    expect(button("Keep")).toHaveAccessibleDescription(
      "The agent is still working.",
    );
    ignores([".env.local", "uploads/"]);
    act(() =>
      upsert(
        session({ last: { outcome: "done", endedAt: 9, access: "edit" } }),
      ),
    );
    await ready("Keep and delete");
    expect(await title()).toHaveValue("Retry uploads again");
  });

  it("Enter doesn't submit under a running generation", async () => {
    const user = await open(session());
    await ready();
    await user.click(await title());
    await user.keyboard("{Control>}g{/Control}");
    await waitFor(() => expect(feeds).toHaveLength(1));
    expect(button("Keep")).toHaveAccessibleDescription(
      "Wait for the suggestion, or cancel it.",
    );
    await user.keyboard("{Enter}");
    await settle();
    expect(keeps()).toEqual([]);
    await act(async () => {
      feeds[0].push("feat: retry\n\nWhy.");
      feeds[0].end();
    });
    await waitFor(async () => expect(await title()).toHaveValue("feat: retry"));
  });
});

describe("while the press runs", () => {
  it("closes nothing, keeps the fields and is busy once", async () => {
    const user = await open(session());
    await press(user);
    expect(useAgentStore.getState().busy).toEqual({ a: "keep" });
    // The spinner is named too.
    const running = screen.getByRole("button", { name: /Keep$/ });
    for (const one of [running, button("Cancel")])
      expect(one).toHaveAccessibleDescription("Keeping…");
    expect(running).toHaveFocus();
    expect(nameField()).toHaveAttribute("readonly");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.keyboard("{Control>}g{/Control}");
    expect(useAgentDialogs.getState().dialog).not.toBeNull();
    expect(useConfirm.getState().request).toBeNull();
    expect(createAiClient).not.toHaveBeenCalled();
    // Its own rename and its own Keep are nobody else's.
    act(() => upsert(named({ kept: true })));
    expect(useAgentDialogs.getState().dialog).not.toBeNull();
    expect(nameField()).toHaveValue("retry-failed-uploads");
    await answer(0, "resolve", KEPT);
    await isOver();
    expect(toast.success).toHaveBeenCalledWith(
      "Kept on branch retry-failed-uploads",
    );
    expect(toast.info).not.toHaveBeenCalled();
    expect(useAgentStore.getState().busy).toEqual({});
    // The opener went with the Keep.
    await waitFor(() =>
      expect(document.querySelector("[data-agent-screen]")).toHaveFocus(),
    );
  });

  it("moves what the app keeps for the branch to its new name, and reads it again", async () => {
    const moves = vi.fn();
    const { migrateCommitDraft } = useUiStore.getState();
    useUiStore.setState({ migrateCommitDraft: moves });
    const user = await open(session());
    await press(user);
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    vi.mocked(gitBranches).mockClear();
    await answer(0, "resolve", KEPT);
    await isOver();
    expect(moves.mock.calls).toEqual([
      [REPO, "gd/session/a", "retry-failed-uploads"],
    ]);
    await waitFor(() =>
      expect(
        queryClient.getQueryState(branchesOptions(REPO).queryKey)
          ?.isInvalidated || vi.mocked(gitBranches).mock.calls.length > 0,
      ).toBe(true),
    );
    useUiStore.setState({ migrateCommitDraft });
  });

  it("says nothing of a Keep that is already running when the repository changes", async () => {
    const user = await open(session());
    await press(user);
    await act(async () => {
      useUiStore.setState({ repoPath: OTHER_REPO });
      await settle();
    });
    await isOver();
    expect(toast.info).not.toHaveBeenCalled();
    await answer(0, "resolve", KEPT);
    expect(toast.success).toHaveBeenCalledOnce();
  });
});

describe("what a Keep does to what the dialog reads", () => {
  const UNREAD =
    "GitDesktop couldn't read this session's commits, so they stay as they are.";
  const readAnew = () =>
    act(async () => {
      await queryClient.invalidateQueries();
      // A query tells the page in a task of its own.
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  const noCommitsRead = () => commitsAre(null);
  const noFolder = () =>
    act(() => useGoneFolders.setState({ paths: new Set(["C:/worktrees/a"]) }));
  const newName = () => {
    vi.mocked(gitBranches).mockResolvedValue([
      { name: "main" },
      { name: "retry-failed-uploads" },
    ] as never);
    vi.mocked(gitBranchAhead).mockResolvedValue([]);
  };
  const nameGenerate = () =>
    screen.getByRole("button", { name: "Generate from changes" });
  const nameGenerateIsFree = () =>
    waitFor(() =>
      expect(nameGenerate()).not.toHaveAttribute("aria-disabled", "true"),
    );
  /** Open with the choice, which is made, and nothing held. */
  async function choose(pick: string) {
    commitsAre({ words: null, only: null });
    const user = await open(session());
    await user.type(await title(), "Retry");
    await user.click(screen.getByRole("radio", { name: pick }));
    await ready();
    await nameGenerateIsFree();
    return user;
  }

  const moves: [string, (() => void)[]][] = [
    ["the commits can't be read", [noCommitsRead]],
    ["the folder is gone", [noFolder]],
    ["the list has the new name", [newName]],
    ["all of it", [noCommitsRead, noFolder, newName]],
  ];
  it.each(
    ["With a new title", "As it is"].flatMap((pick) =>
      moves.map(([name, move]) => [pick, name, move] as const),
    ),
  )(
    "doesn't show while it runs, nor in the fade: %s, %s",
    async (pick, _, move) => {
      const user = await choose(pick);
      const before = saidIn(dialog());
      await press(user);
      const running = saidIn(dialog());
      for (const one of move) one();
      await readAnew();
      expect(saidIn(dialog())).toEqual(running);
      expect(screen.getByRole("radio", { name: pick })).toBeChecked();
      const endFade = holdFade();
      await answer(0, "resolve", KEPT);
      expect(useAgentDialogs.getState().dialog).toBeNull();
      expect(saidIn(dialog())).toEqual(before);
      endFade();
      await isOver();
    },
  );

  const REFUSED = { kind: "command", message: "It is on another branch." };
  it.each<[string, () => void, boolean]>([
    ["the commits can't be read", noCommitsRead, true],
    ["the folder is gone", noFolder, false],
  ])("shows once the press failed: %s", async (_, move, isSaid) => {
    const user = await choose("With a new title");
    await press(user);
    const running = saidIn(dialog());
    move();
    newName();
    await readAnew();
    expect(saidIn(dialog())).toEqual(running);
    await answer(0, "reject", REFUSED);
    await waitFor(() =>
      expect(screen.queryByLabelText("Commit title")).toBeNull(),
    );
    expect(screen.queryByRole("radio")).toBeNull();
    expect(dialog()?.textContent?.includes(UNREAD)).toBe(isSaid);
    expect(button("Keep")).toHaveAccessibleDescription(
      "A branch named retry-failed-uploads already exists.",
    );
    await user.type(nameField(), "-2");
    // Nothing of what it showed before goes into the next one.
    await press(user, "Keep", 2);
    expect(keeps()[1][1]).toEqual({ branch: "retry-failed-uploads-2" });
  });

  it("says nothing new in the fade of a Cancel either", async () => {
    const user = await open(session());
    await ready();
    await nameGenerateIsFree();
    const before = saidIn(dialog());
    const endFade = holdFade();
    await user.keyboard("{Escape}");
    expect(useAgentDialogs.getState().dialog).toBeNull();
    expect(saidIn(dialog())).toEqual(before);
    // It runs nothing any more.
    fireEvent.click(nameGenerate());
    await settle();
    expect(createAiClient).not.toHaveBeenCalled();
    endFade();
    await isOver();
  });
});

describe("the commit's Generate, by the keyboard", () => {
  const start = () =>
    // jsdom leaves the space between its two parts out of the name.
    screen.getByRole("button", {
      name: /^Generate from changes ?for the commit$/,
    });
  // The spinner is named too.
  const stop = () => screen.findByRole("button", { name: /Generating…$/ });
  async function run(key: string) {
    const user = await open(session());
    await ready();
    act(() => start().focus());
    await user.keyboard(key);
    await waitFor(() => expect(feeds).toHaveLength(1));
    expect(await stop()).toHaveFocus();
    return user;
  }

  it.each(["[Space]", "{Enter}"])(
    "keeps the focus until it is done: %s",
    async (key) => {
      await run(key);
      await act(async () => {
        feeds[0].push("feat: retry\n\nWhy.");
        feeds[0].end();
      });
      await waitFor(async () =>
        expect(await title()).toHaveValue("feat: retry"),
      );
      expect(start()).toHaveFocus();
    },
  );

  it("keeps the focus once it is cancelled", async () => {
    const user = await run("[Space]");
    await user.keyboard("[Space]");
    await waitFor(() => expect(start()).toHaveFocus());
    expect(await title()).toHaveValue("Retry uploads");
  });

  it("isn't cancelled by the Enter that started it", async () => {
    await run("{Enter}");
    // False = its click won't come.
    expect(
      fireEvent.keyDown(await stop(), { key: "Enter", repeat: true }),
    ).toBe(false);
  });
});

describe("a press that kept nothing", () => {
  it("puts the engine's name refusal under the field", async () => {
    const user = await open(session());
    await press(user);
    await answer(0, "reject", {
      kind: "agentSession",
      code: "branchName",
      message: "A branch named retry-failed-uploads already exists.",
    });
    expect(nameField()).toHaveAccessibleDescription(
      "A branch named retry-failed-uploads already exists.",
    );
    expect(nameField()).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(useAgentStore.getState().busy).toEqual({});
    // It was about that name alone.
    await user.type(nameField(), "-2");
    await press(user, "Keep", 2);
    expect(keeps()[1][1]).toMatchObject({ branch: "retry-failed-uploads-2" });
  });

  it("says another failure above the buttons, with everything typed still there", async () => {
    const user = await open(session());
    await user.type(await title(), " again");
    await press(user);
    await answer(0, "reject", {
      kind: "git",
      code: 1,
      message: "hook: refused",
      stderr: "hook: refused",
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Nothing was kept: Git refused the commit. hook: refused",
    );
    expect(await title()).toHaveValue("Retry uploads again");
    expect(button("Keep")).toHaveFocus();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("leaves a commit that nobody gave words as it is once Git refused the new title", async () => {
    commitsAre({ words: null, only: null });
    const user = await open(session());
    expect(await title()).toHaveValue("");
    expect(
      screen.getByRole("radio", { name: "With a new title" }),
    ).toBeChecked();
    await user.type(await title(), "Retry");
    await press(user);
    await answer(0, "reject", {
      kind: "git",
      code: 1,
      message: "hook: refused",
      stderr: "hook: refused",
    });
    expect(screen.getByRole("alert")).toHaveTextContent("hook: refused");
    await user.click(screen.getByRole("radio", { name: "As it is" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    await press(user, "Keep", 2);
    expect(keeps()[1]).toEqual(["a", { branch: "retry-failed-uploads" }, NONE]);
    await answer(1, "resolve", KEPT);
    await isOver();
  });

  it("offers no such choice for a commit with words", async () => {
    await open(session());
    await title();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("stops nothing when git is certain to refuse", async () => {
    refusal.mockResolvedValue({ kind: "git", message: "It is locked." });
    const user = await open(session());
    await user.click(await ready());
    expect(await screen.findByRole("alert")).toHaveTextContent("It is locked.");
    expect(fake.log.filter((line) => line.startsWith("release"))).toEqual([]);
  });

  it("asks again when other ignored files appear after the press", async () => {
    const user = await open(session());
    await ready();
    ignores([".env.local", "uploads/"]);
    await user.click(button("Keep"));
    await ready("Keep and delete");
    expect(keeps()).toEqual([]);
    expect(screen.getByRole("status")).toHaveTextContent(
      `Files that Git ignores changed after you were asked, so nothing was deleted yet. ${LOSS}`,
    );
    expect(button("Keep and delete")).toHaveFocus();
    await press(user, "Keep and delete");
    expect(keeps()[0][2]).toEqual({
      names: [".env.local", "uploads/"],
      key: ".env.local|uploads/",
    });
  });
});

describe("a press over work that isn't what the dialog showed", () => {
  const arm = { groupId: "g" };
  const CHANGED =
    "This session's work changed since you opened this. Look at it, then try again.";
  const now = { tip: "d".repeat(40), staged: "s1" };
  const join = { title: "Retry uploads", description: "" };
  const branch = "retry-failed-uploads";
  const released = () => fake.log.filter((line) => line.startsWith("release"));
  /** What the user typed, and the tick on the other one. */
  async function typed() {
    commitsAre({ count: 2, all: 2, words: null });
    const user = await open(session(arm), summary("b", arm));
    await user.type(await title(), "Retry uploads");
    await ready();
    await user.click(box());
    return user;
  }
  /** What the engine answers of the branch from here on. */
  const changes = () => {
    commitsAre({ count: 3, all: 3, words: null, ...now });
    fake.settles = async () => settled;
  };
  const settled = { ...settledAs("gd/session/a"), head: now.tip };
  /** Nothing else is said, and the next press is for what is shown by then. */
  async function goesOn(user: ReturnType<typeof userEvent.setup>) {
    expect((await screen.findByRole("alert")).textContent).toBe(CHANGED);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    await screen.findByRole("radio", { name: "All 3 commits" });
    expect(await title()).toHaveValue("Retry uploads");
    expect(nameField()).toHaveValue(branch);
    expect(nameField()).not.toHaveAttribute("readonly");
    expect(box()).toBeChecked();
    const before = keeps().length;
    await press(user, "Keep and discard", before + 1);
    const { tip, from, staged } = fake.answers.sessionCommits as SessionCommits;
    expect(keeps()[before][1]).toEqual({
      branch,
      join: { ...join, of: { tip, from, staged } },
    });
    await answer(before, "resolve", KEPT);
    await isOver();
    await waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    expect(toast.info).not.toHaveBeenCalled();
  }

  it("keeps nothing when the engine says so", async () => {
    const user = await typed();
    await press(user, "Keep and discard");
    expect(keeps()[0][1]).toEqual({ branch, join: { ...join, of: OF } });
    changes();
    await answer(0, "reject", {
      kind: "agentSession",
      code: "changedSince",
      message: CHANGED,
    });
    expect(callsOf("discardSession")).toEqual([]);
    await goesOn(user);
  });

  it.each<[string, Partial<SessionCommits>]>([
    ["what was left over makes a commit more", { tip: "d".repeat(40) }],
    ["a remote has some of the commits by now", { from: "e".repeat(40) }],
    ["a file was staged", { staged: "s1" }],
  ])("stops nothing where %s", async (_, moved) => {
    const user = await typed();
    fake.settles = async () => {
      commitsAre({ count: 3, all: 3, words: null, ...moved });
      return settledAs("gd/session/a");
    };
    await user.click(button("Keep and discard"));
    await screen.findByRole("alert");
    expect([keeps(), released()]).toEqual([[], []]);
    await goesOn(user);
  });

  it("stops nothing where a terminal gave the branch a name", async () => {
    const user = await typed();
    fake.settles = async () => {
      upsert(named(arm));
      return settledAs("fix/upload");
    };
    await user.click(button("Keep and discard"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This session's branch already has a name, fix/upload. Rename it from the branch menu.",
    );
    expect([keeps(), released()]).toEqual([[], []]);
    expect(screen.queryByLabelText("Branch name")).toBeNull();
    expect(await title()).toHaveValue("Retry uploads");
    await press(user, "Keep and discard");
    expect(keeps()[0][1]).toEqual({ join: { ...join, of: OF } });
  });

  describe("while the page hasn't heard that the session rests again", () => {
    const shows = () => {
      fake.showPhase = (phase) => upsert(session({ ...arm, phase }));
      return () => act(() => fake.showPhase?.("idle"));
    };

    it("says why all the same, and waits for the new commits", async () => {
      const user = await typed();
      const rests = shows();
      fake.settles = async () => {
        changes();
        return settled;
      };
      await user.click(button("Keep and discard"));
      expect((await screen.findByRole("alert")).textContent).toBe(CHANGED);
      expect(toast.info).not.toHaveBeenCalled();
      expect(button("Keep and discard")).toHaveAccessibleDescription(
        "The agent is still working.",
      );
      rests();
      fake.showPhase = undefined;
      await goesOn(user);
    });

    it("keeps it once that came", async () => {
      const user = await typed();
      const rests = shows();
      let look = () => undefined as undefined;
      const status = { branch: { name: "gd/session/a" }, entries: [] };
      vi.mocked(gitStatus).mockReturnValue(
        new Promise((resolve) => {
          look = () => void resolve(status as never) as undefined;
        }),
      );
      await user.click(button("Keep and discard"));
      await waitFor(() => expect(gitStatus).toHaveBeenCalled());
      expect(useAgentStore.getState().summaries.a.phase).toBe("committing");
      rests();
      await act(async () => void look());
      await waitFor(() => expect(keeps()).toHaveLength(1));
      await answer(0, "resolve", KEPT);
      await isOver();
      expect(toast.info).not.toHaveBeenCalled();
    });
  });
});

describe("a press over commits that are read again", () => {
  it("ends once they are there", async () => {
    commitsAre({ count: 2, all: 2, words: null });
    const user = await open(session());
    await user.type(await title(), "Retry");
    await ready();
    commitsAre({ count: 3, all: 3, words: null, tip: "d".repeat(40) });
    const now = fake.answers.sessionCommits;
    fake.answers = {};
    await user.click(button("Keep"));
    const wait = () =>
      act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    await wait();
    const before = callsOf("sessionCommits");
    await act(async () => {
      for (const one of before) await one.resolve(now);
    });
    await wait();
    expect(callsOf("sessionCommits").length).toBeGreaterThan(before.length);
    expect(useAgentDialogs.getState().isSubmitting).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      for (const one of callsOf("sessionCommits")) await one.reject();
    });
    await screen.findByRole("alert");
    expect(useAgentDialogs.getState().isSubmitting).toBe(false);
    expect(keeps()).toEqual([]);
  });
});

describe("a file that a hook left, once the branch has its name", () => {
  const arm = { groupId: "g" };
  async function leavesOne(ticked: boolean) {
    const user = await open(
      session({ ...arm, notCommitted: "no" }),
      summary("b", arm),
    );
    await ready();
    if (ticked) await user.click(box());
    await press(user, ticked ? "Keep and discard" : "Keep");
    ignores(["draft.local"]);
    act(() =>
      upsert(
        session({
          ...arm,
          workspace: { ...worktree("a"), branch: "retry-failed-uploads" },
        }),
      ),
    );
    await answer(0, "reject", LEFT);
    await screen.findByText(/draft[.]local/);
    return user;
  }
  const NAMED_AND_ONE =
    "The session wasn't kept, but its branch is named retry-failed-uploads and its commits are one now.";

  it("still discards the ticked others after a hook left a file", async () => {
    const user = await leavesOne(true);
    expect(screen.queryByLabelText("Branch name")).toBeNull();
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    expect(box()).toBeChecked();
    await press(user, "Keep and discard", 2);
    expect(keeps()[1]).toEqual([
      "a",
      {},
      { names: ["draft.local"], key: "draft.local" },
    ]);
    await answer(1, "resolve", KEPT);
    await isOver();
    await waitFor(() => expect(callsOf("discardSession")).toHaveLength(1));
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("says what is so when it then ends without a Keep", async () => {
    const user = await leavesOne(false);
    expect(screen.queryByRole("checkbox")).toBeNull();
    await ready("Keep and delete");
    await user.click(button("Cancel"));
    await isOver();
    expect(vi.mocked(toast.info).mock.calls).toEqual([[NAMED_AND_ONE]]);
  });

  it("says it at the end of a press whose dialog has gone", async () => {
    const user = await open(session({ notCommitted: "no" }));
    await press(user);
    await act(async () => {
      useUiStore.setState({ repoPath: OTHER_REPO });
      await settle();
    });
    ignores(["draft.local"]);
    await answer(0, "reject", LEFT);
    await waitFor(() =>
      expect(vi.mocked(toast.info).mock.calls).toEqual([[NAMED_AND_ONE]]),
    );
    expect(keeps()).toHaveLength(1);
  });
});

describe("its end", () => {
  it("closes at once while nothing was typed, and gives the focus back", async () => {
    const user = await open(session());
    await title();
    await user.keyboard("{Escape}");
    await isOver();
    expect(useConfirm.getState().request).toBeNull();
    await waitFor(() => expect(opener()).toHaveFocus());
  });

  it("asks before a typed name is dropped", async () => {
    const user = await open(session());
    await user.type(nameField(), "-2");
    await user.click(button("Cancel"));
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() =>
      expect(nameField()).toHaveValue("retry-failed-uploads-2"),
    );
    expect(useAgentDialogs.getState().dialog).not.toBeNull();
  });

  it("closes on a repository switch and says so", async () => {
    await open(session());
    await act(async () => {
      useUiStore.setState({ repoPath: OTHER_REPO });
      await settle();
    });
    await isOver();
    expect(vi.mocked(toast.info).mock.calls).toEqual([
      [expect.stringContaining("Didn't keep this session in")],
    ]);
  });

  it("says why a press failed when another window then keeps it", async () => {
    const user = await open(session());
    await press(user);
    await answer(0, "reject", { kind: "command", message: "No room." });
    await screen.findByRole("alert");
    expect(toast.error).not.toHaveBeenCalled();
    act(() => upsert(named({ kept: true })));
    await isOver();
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it("says why a name was refused when another window then keeps it", async () => {
    const user = await open(session());
    await press(user);
    const message = "A branch named retry-failed-uploads already exists.";
    await answer(0, "reject", {
      kind: "agentSession",
      code: "branchName",
      message,
    });
    expect(nameField()).toHaveAccessibleDescription(message);
    expect(toast.error).not.toHaveBeenCalled();
    act(() => upsert(named({ kept: true })));
    await isOver();
    expect(toast.error).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls[0])).toContain(
      message,
    );
  });

  it("takes back what it said of a failed press once the user types", async () => {
    const user = await open(session());
    await press(user);
    await answer(0, "reject", { kind: "command", message: "No room." });
    expect(await screen.findByRole("alert")).toHaveTextContent("No room.");
    await user.type(await title(), "x");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("closes without a word when another window kept it", async () => {
    await open(session());
    act(() => upsert(session({ kept: true })));
    await isOver();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("closes when the session has gone, and says so", async () => {
    await open(session());
    act(() => useAgentStore.setState({ summaries: {} }));
    await isOver();
    expect(vi.mocked(toast.info).mock.calls).toEqual([
      ["That session isn't here any more."],
    ]);
  });

  it("goes on without the name when another window gave one", async () => {
    await open(session());
    act(() => upsert(named()));
    expect(screen.queryByLabelText("Branch name")).toBeNull();
    expect(dialog()).toHaveTextContent("leaves its work on fix/upload.");
  });
});

describe("the tick on the others", () => {
  const arm = { groupId: "g" };
  const rests = (id: string) => summary(id, arm);
  const works = (id: string) => working(id, arm);
  const ONE = "Discard the other session on this task";
  const TWO = "Discard the 2 other sessions on this task";

  it.each<[string, SessionSummary[], SessionSummary[], string, boolean]>([
    [
      "goes when another session takes the place of the one it was set for",
      [rests("b"), works("c")],
      [works("b"), rests("c")],
      ONE,
      false,
    ],
    [
      "goes when another one joins it",
      [rests("b"), works("c")],
      [rests("b"), rests("c")],
      TWO,
      false,
    ],
    [
      "stays when there is only one less",
      [rests("b"), rests("c")],
      [rests("b"), works("c")],
      ONE,
      true,
    ],
  ])("%s", async (_, before, after, label, stays) => {
    const user = await open(session(arm), ...before);
    await ready();
    await user.click(box());
    expect(box()).toBeChecked();
    // A queued message ran here meanwhile, so what goes is counted anew.
    act(() =>
      upsert(
        session({
          ...arm,
          last: { outcome: "done", access: "edit", endedAt: 1 },
        }),
        ...after,
      ),
    );
    const press = stays ? "Keep and discard" : "Keep";
    await waitFor(() => expect(box()).toHaveAccessibleName(label));
    await ready(press);
    if (stays) expect(box()).toBeChecked();
    else expect(box()).not.toBeChecked();
    await user.click(button(press));
    await waitFor(() => expect(keeps()).toHaveLength(1));
    await answer(0, "resolve", KEPT);
    await isOver();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(callsOf("discardSession").map(({ args }) => args[0])).toEqual(
      stays ? ["b"] : [],
    );
  });
});

describe("a press that the others stopped", () => {
  const arm = { groupId: "g" };
  const OTHERS =
    "Another session on this task changed in the meantime, so nothing was kept yet.";
  const FILES =
    "Files that Git ignores changed after you were asked, so nothing was deleted yet.";

  it.each<[string, string[], boolean, string]>([
    ["one left", [], false, "Keep and discard"],
    [
      "one left, and there are other files",
      ["draft.local"],
      true,
      "Keep and discard",
    ],
  ])("says so: %s", async (_, names, hasFiles, press) => {
    const user = await open(session(arm), summary("b", arm), summary("c", arm));
    await ready();
    await user.click(box());
    ignores(names);
    act(() => upsert(working("c", arm)));
    await user.click(await ready(press));
    expect(await screen.findByRole("alert")).toHaveTextContent(OTHERS);
    expect(keeps()).toEqual([]);
    if (hasFiles) expect(screen.getByRole("status")).toHaveTextContent(FILES);
    else expect(screen.getByRole("status")).toBeEmptyDOMElement();
    await user.click(await ready(press));
    await waitFor(() => expect(keeps()).toHaveLength(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says nothing of them where only the files changed", async () => {
    const user = await open(session(arm), summary("b", arm));
    await ready();
    await user.click(box());
    ignores(["draft.local"]);
    await user.click(button("Keep and discard"));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(FILES),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a branch that gets its name under the open dialog", () => {
  it("still asks about the commits, and sends the words that were typed", async () => {
    const user = await open(session());
    await user.clear(await title());
    await user.type(await title(), "Other");
    act(() => upsert(named()));
    expect(screen.queryByLabelText("Branch name")).toBeNull();
    expect(await title()).toHaveValue("Other");
    await press(user);
    expect(keeps()).toEqual([
      [
        "a",
        { join: { title: "Other", description: "Three times.", of: OF } },
        NONE,
      ],
    ]);
  });
});

describe("setting up AI from it", () => {
  const ways = [
    "Set up AI to name branches",
    "Set up AI to write commit messages",
  ];
  const view = () => useUiStore.getState().view;
  const prompt = () =>
    screen.findByRole("dialog", { name: "Discard this draft?" });
  const reply = async (
    user: ReturnType<typeof userEvent.setup>,
    name: string,
  ) => {
    await user.click(within(await prompt()).getByRole("button", { name }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Discard this draft?" }),
      ).toBeNull(),
    );
  };
  beforeEach(() => {
    settings.provider = "anthropic";
  });

  it.each(ways)(
    "closes and opens Settings with nothing typed: %s",
    async (way) => {
      const user = await open(session());
      await title();
      await user.click(button(way));
      await isOver();
      await waitFor(() => expect(view()).toBe("settings"));
    },
  );

  it.each(ways)("asks before it drops what was typed: %s", async (way) => {
    const user = await open(session());
    await user.type(await title(), " again");
    await user.click(button(way));
    await reply(user, "Keep editing");
    expect(view()).toBe("repo");
    expect(await title()).toHaveValue("Retry uploads again");
    await user.click(button(way));
    await reply(user, "Discard draft");
    await isOver();
    await waitFor(() => expect(view()).toBe("settings"));
  });

  it("leads there no more once another close asks", async () => {
    const user = await open(session());
    await user.type(await title(), " again");
    await user.click(button(ways[0]));
    await reply(user, "Keep editing");
    await user.click(button("Cancel"));
    await reply(user, "Discard draft");
    await isOver();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(view()).toBe("repo");
  });

  it.each(ways)("waits while the press runs: %s", async (way) => {
    const user = await open(session());
    await title();
    await press(user);
    expect(button(way)).toHaveAccessibleDescription(
      "The session is being kept.",
    );
    await user.click(button(way));
    expect(useAgentDialogs.getState().dialog).not.toBeNull();
    expect(view()).toBe("repo");
  });
});
