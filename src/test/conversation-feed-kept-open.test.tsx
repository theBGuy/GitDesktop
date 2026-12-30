// A conversation whose timeline or reactions couldn't be read. The failed read is asked
// again when the view comes back from under the user guide or another tab, and a comment
// being edited stays on screen through it. Until reactions have loaded, their buttons wait.
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFeedLatch } from "@/features/conversations/useFeedLatch";
import { DiscussionView } from "@/features/discussions/DiscussionView";
import { RemoteIssueView } from "@/features/issues/RemoteIssueView";
import { RemotePrView } from "@/features/pulls/RemotePrView";
import { ScreenPanel } from "@/features/repository/ScreenPanel";
import {
  forgeAddReaction,
  forgeIssueReactions,
  forgeIssueTimeline,
  forgePrReactions,
  forgePrTimeline,
  forgePrView,
  forgeRemoveReaction,
  ghDiscussionReactions,
} from "@/lib/git/api";
import type {
  DiscussionDetails,
  ForgeStatus,
  ForgeTimelineEvent,
  IssueDetails,
  IssueReactions,
  PrDetails,
  PrThreadOut,
} from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";

const seen = vi.hoisted(() => {
  const comment: PrThreadOut = {
    author: "me",
    authorAvatarUrl: "",
    state: "",
    body: "First thoughts",
    date: "2026-01-02T00:00:00Z",
    id: "C_1",
    url: "",
    viewerDidAuthor: true,
    isMinimized: false,
    minimizedReason: "",
    reviewId: "",
  };
  return {
    status: {
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "acme/app",
      host: "github.com",
      login: "me",
      capabilities: {},
      implemented: {},
    } as unknown as ForgeStatus,
    pr: {
      id: "PR_7",
      number: 7,
      title: "A pull request",
      body: "",
      author: "someone",
      authorAvatarUrl: "",
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
      headRefName: "feat",
      additions: 0,
      deletions: 0,
      url: "https://github.com/acme/app/pull/7",
      commits: [],
      files: [],
      reviews: [],
      comments: [comment],
      checks: [],
      headSha: "0123456789abcdef0123456789abcdef01234567",
      labels: [],
      assignees: [],
      reviewers: [],
      completedReviewers: [],
      stackMembers: [],
    } as unknown as PrDetails,
    issue: {
      id: "I_7",
      number: 7,
      title: "An issue",
      body: "",
      author: "someone",
      authorAvatarUrl: "",
      state: "OPEN",
      createdAt: "2026-01-01T00:00:00Z",
      url: "https://github.com/acme/app/issues/7",
      assignees: [],
      milestone: null,
      issueType: null,
      isPinned: false,
      locked: false,
      lockUnknown: false,
      activeLockReason: null,
      confidential: false,
      dueDate: null,
      comments: [comment],
      labels: [],
    } as IssueDetails,
    discussion: {
      id: "D_7",
      number: 7,
      title: "A discussion",
      body: "",
      url: "https://github.com/acme/app/discussions/7",
      author: "someone",
      createdAt: "2026-01-01T00:00:00Z",
      categoryName: "General",
      categoryEmoji: "",
      isAnswerable: false,
      isAnswered: false,
      upvoteCount: 0,
      viewerHasUpvoted: false,
      locked: false,
      activeLockReason: null,
      closed: false,
      stateReason: null,
      labels: [],
      comments: [
        {
          id: "C_1",
          author: "me",
          body: "First thoughts",
          date: "2026-01-02T00:00:00Z",
          url: "",
          viewerDidAuthor: true,
          isMinimized: false,
          minimizedReason: "",
          upvoteCount: 0,
          viewerHasUpvoted: false,
          isAnswer: false,
          replies: [
            {
              id: "C_2",
              author: "someone",
              body: "A reply",
              date: "2026-01-03T00:00:00Z",
              url: "",
              viewerDidAuthor: false,
              isMinimized: false,
              minimizedReason: "",
            },
          ],
        },
      ],
    } satisfies DiscussionDetails,
  };
});

vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(async () => "origin"),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(
    async () => (await import("@/lib/settings/heal")).DEFAULT_SETTINGS,
  ),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
  repoIdentityUnmemoized: async (p: string) => p,
}));
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
// Every api call but the reads below fails unless a test says otherwise, so no other
// section of either view reaches the wire.
vi.mock("@/lib/git/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/git/api")>();
  const failing = Object.fromEntries(
    Object.entries(real).map(([name, value]) => [
      name,
      typeof value === "function"
        ? vi.fn(async () => {
            throw new Error(`not read: ${name}`);
          })
        : value,
    ]),
  );
  return {
    ...failing,
    forgeStatus: vi.fn(async () => seen.status),
    gitRemotes: vi.fn(async () => ["origin"]),
    forgePrView: vi.fn(async () => seen.pr),
    // Issue 8 has no comment of its own.
    forgeIssueView: vi.fn(async (_repo: string, number: number) =>
      number === 7
        ? seen.issue
        : { ...seen.issue, id: "I_8", number, title: "Another", comments: [] },
    ),
    forgePrReviewThreads: vi.fn(async () => ({
      threads: [],
      threadsTruncated: false,
    })),
    ghDiscussionView: vi.fn(async () => seen.discussion),
  };
});

const REPO = "C:/repos/app";
const NO_REACTIONS: IssueReactions = { body: [], comments: {} };
/** What the failed read answers in the end: a row above the comment, or its chip. */
const LATE = {
  timeline: [
    {
      kind: "closed",
      stateReason: "",
      actor: { id: "ada", label: "ada", avatarUrl: "", isBot: false },
      date: "2026-01-01T12:00:00Z",
    } satisfies ForgeTimelineEvent,
  ],
  reactions: {
    body: [{ content: "ROCKET", count: 3, viewerReacted: false }],
    comments: {
      C_1: [{ content: "HEART", count: 2, viewerReacted: true }],
      C_2: [{ content: "HOORAY", count: 1, viewerReacted: true }],
    },
  } satisfies IssueReactions,
};
const DRAFT = "First thoughts, and a second one";

interface Case {
  selection: object;
  view: ReactNode;
  timeline: typeof forgeIssueTimeline | typeof forgePrTimeline;
  reactions: typeof forgeIssueReactions | typeof forgePrReactions;
}
const VIEWS: Record<string, Case> = {
  "an issue": {
    selection: {
      repoTab: "issues",
      selectedIssue: { kind: "remote", id: "7" },
    },
    view: <RemoteIssueView repoPath={REPO} number={7} />,
    timeline: forgeIssueTimeline,
    reactions: forgeIssueReactions,
  },
  "a pull request": {
    selection: { repoTab: "pulls", selectedPr: { kind: "remote", id: "7" } },
    view: <RemotePrView repoPath={REPO} number={7} />,
    timeline: forgePrTimeline,
    reactions: forgePrReactions,
  },
};

const CASES = Object.keys(VIEWS).flatMap((view) =>
  (["timeline", "reactions"] as const).flatMap((read) =>
    ["at once", "after its reads left the cache"].map(
      (when) => [view, read, when] as const,
    ),
  ),
);

const editor = () =>
  screen.queryByRole<HTMLTextAreaElement>("textbox", { name: "Edit comment" });

describe("a comment edit in a conversation with a failed read", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    useUiStore.setState({ repoPath: REPO, repoName: "Acme app" });
  });

  it.each(CASES)(
    "stays in %s whose %s failed, back %s",
    async (name, read, when) => {
      const { selection, view, ...reads } = VIEWS[name];
      useUiStore.setState(selection);
      const failing = vi.mocked(reads[read]);
      vi.mocked(reads.timeline).mockReset().mockResolvedValue([]);
      vi.mocked(reads.reactions).mockReset().mockResolvedValue(NO_REACTIONS);
      failing.mockReset().mockRejectedValue(new Error("no answer"));
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const ui = (active: boolean) => (
        <QueryClientProvider client={client}>
          <ScreenPanel active={active}>{view}</ScreenPanel>
        </QueryClientProvider>
      );
      const user = userEvent.setup();
      const { rerender } = render(ui(true));
      await user.click(
        await screen.findByRole("button", { name: "Comment actions" }),
      );
      await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Edit comment" }),
        { target: { value: DRAFT } },
      );
      expect(editor()?.value).toBe(DRAFT);

      rerender(ui(false));
      const cache = client.getQueryCache();
      const failed = cache.findAll({
        predicate: (query) => query.queryKey.at(-1) === read,
      });
      expect(failed.map((q) => [q.state.status, q.state.data])).toEqual([
        ["error", undefined],
      ]);
      if (when !== "at once") {
        cache.remove(failed[0]);
        expect(cache.get(failed[0].queryHash)).toBeUndefined();
      }
      // Asked again on the return, and this time without an answer yet.
      const asked = failing.mock.calls.length;
      let answer: (value: never) => void = () => undefined;
      failing.mockReturnValue(
        new Promise<never>((resolve) => {
          answer = resolve;
        }),
      );
      rerender(ui(true));
      await act(async () => undefined);
      expect(failing.mock.calls.length).toBe(asked + 1);
      expect(editor()?.value).toBe(DRAFT);

      await act(async () => answer(LATE[read] as never));
      expect(
        read === "timeline"
          ? await screen.findByText(/closed this/)
          : await screen.findByRole("button", { name: "rocket reaction, 3" }),
      ).toBeInTheDocument();
      expect(editor()?.value).toBe(DRAFT);
    },
  );
});

/** Renders `view` as the open tab. `show` shows or hides it, or swaps it. */
function mount(selection: object, view: ReactNode) {
  Element.prototype.scrollIntoView = vi.fn();
  useUiStore.setState({ repoPath: REPO, repoName: "Acme app", ...selection });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (active: boolean, shown: ReactNode = view) => (
    <QueryClientProvider client={client}>
      <ScreenPanel active={active}>{shown}</ScreenPanel>
    </QueryClientProvider>
  );
  const { rerender } = render(ui(true));
  const show = (active: boolean, shown?: ReactNode) =>
    rerender(ui(active, shown));
  return { client, show };
}

/** Every view with reactions: how it reads them, what a press is sent with, the
 *  description's own id, how many comments take a reaction, and how many of those show
 *  before the first answer: a discussion shows its comments at once. */
const REACTING = Object.entries({
  "an issue": {
    ...VIEWS["an issue"],
    sent: ["issue", 7],
    body: "I_7",
    comments: 1,
    early: 0,
  },
  "a pull request": {
    ...VIEWS["a pull request"],
    sent: ["mr", 7],
    body: "PR_7",
    comments: 1,
    early: 0,
  },
  "a discussion": {
    selection: { repoTab: "discussions", selectedDiscussion: { number: 7 } },
    view: <DiscussionView repoPath={REPO} number={7} />,
    reactions: ghDiscussionReactions,
    sent: ["discussion", 0],
    body: "D_7",
    comments: 2,
    early: 2,
  },
});

describe.each(REACTING)("reactions that don't load in %s", (_name, host) => {
  const { selection, view, reactions, sent, body, comments, early } = host;
  const read = vi.mocked(reactions);
  const FAILED = "Couldn't load reactions.";
  const OFFLINE =
    "You're offline — reactions will load once you're back online.";
  const adds = () => screen.queryAllByRole("button", { name: "Add reaction" });
  const retry = () =>
    screen.queryByRole("button", { name: "Retry loading reactions" });
  /** Whether the row beside the description's button says `text`. */
  const says = (text: string) =>
    screen.getAllByRole("status").some((el) => el.textContent === text);
  /** The description's button and the comments', or the comments' alone while the
   *  description shows its placeholder. */
  function expectHeld(count: number, reason: string) {
    expect(adds()).toHaveLength(count);
    for (const button of adds()) {
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toHaveAccessibleDescription(reason);
    }
  }
  /** Reads every loaded reaction and presses it: one already given is taken back, the
   *  other is added, each on its own subject. */
  async function pressLoaded() {
    expect(retry()).toBeNull();
    expect(says(FAILED)).toBe(false);
    expect(adds()).toHaveLength(1 + comments);
    for (const button of screen.getAllByRole("button", { name: /reaction/ }))
      expect(button).not.toHaveAttribute("aria-disabled", "true");
    const chips = [
      ["rocket reaction, 3", false, forgeAddReaction, body, "ROCKET"],
      ["heart reaction, 2", true, forgeRemoveReaction, "C_1", "HEART"],
      ["hooray reaction, 1", true, forgeRemoveReaction, "C_2", "HOORAY"],
    ] as const;
    for (const [label, given, write, subject, content] of chips.slice(
      0,
      1 + comments,
    )) {
      const chip = await screen.findByRole("button", { name: label });
      expect(chip).toHaveAttribute("aria-pressed", String(given));
      fireEvent.click(chip);
      await waitFor(() =>
        expect(write).toHaveBeenCalledWith(REPO, ...sent, subject, content),
      );
    }
    expect(forgeAddReaction).toHaveBeenCalledTimes(1);
    expect(forgeRemoveReaction).toHaveBeenCalledTimes(comments);
  }

  beforeEach(() => {
    vi.mocked(forgeIssueTimeline).mockReset().mockResolvedValue([]);
    vi.mocked(forgePrTimeline).mockReset().mockResolvedValue([]);
    read.mockReset();
    vi.mocked(forgeAddReaction).mockReset().mockResolvedValue(undefined);
    vi.mocked(forgeRemoveReaction).mockReset().mockResolvedValue(undefined);
  });

  it("has no live button before the first answer", async () => {
    read.mockReturnValue(new Promise(() => undefined));
    mount(selection, view);
    const menu = await screen.findByRole("button", {
      name: "Description actions",
    });
    expect(read).toHaveBeenCalled();
    expectHeld(early, "Loading reactions…");
    expect(retry()).toBeNull();
    // The placeholder stands in the description, beside its own menu.
    expect(
      menu.closest(".group")?.querySelector("[data-slot=skeleton]"),
    ).toBeInTheDocument();
  });

  it("holds every button through a second failure until a Retry loads them", async () => {
    const user = userEvent.setup();
    read.mockRejectedValue(new Error("no answer"));
    mount(selection, view);
    await waitFor(() => expectHeld(1 + comments, FAILED));
    expect(says(FAILED)).toBe(true);
    // The line's own row holds the description's button, not the comment's.
    const row = retry()?.closest("div")?.parentElement as HTMLElement;
    expect(
      within(row).getAllByRole("button", { name: "Add reaction" }),
    ).toEqual([adds()[0]]);
    for (const button of adds()) await user.click(button);
    expect(screen.queryByRole("button", { name: /^React with / })).toBeNull();

    let fail: (reason: Error) => void = () => undefined;
    read.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    await user.click(retry() as HTMLElement);
    await waitFor(() => expect(retry()).toBeNull());
    expect(document.body).not.toHaveFocus();
    expect(says(FAILED)).toBe(false);
    expectHeld(comments, "Loading reactions…");
    await act(async () => fail(new Error("no answer again")));
    await waitFor(() => expect(retry()).not.toBeNull());
    expectHeld(1 + comments, FAILED);

    read.mockResolvedValue(LATE.reactions);
    await user.click(retry() as HTMLElement);
    await screen.findByRole("button", { name: "heart reaction, 2" });
    await pressLoaded();
  });

  it("keeps the loaded reactions live and quiet when a refresh fails", async () => {
    read.mockResolvedValue(LATE.reactions);
    const { client } = mount(selection, view);
    await screen.findByRole("button", { name: "heart reaction, 2" });
    read.mockRejectedValue(new Error("no answer"));
    const asked = read.mock.calls.length;
    const [loaded] = client.getQueryCache().findAll({
      predicate: (query) => query.queryKey.at(-1) === "reactions",
    });
    await act(async () =>
      client.refetchQueries({ queryKey: loaded.queryKey, exact: true }),
    );
    expect(read.mock.calls.length).toBe(asked + 1);
    await waitFor(() => expect(loaded.state.status).toBe("error"));
    await pressLoaded();
  });

  it("holds every button while the read waits for a connection", async () => {
    read.mockRejectedValue(new Error("no answer"));
    const { show } = mount(selection, view);
    await waitFor(() => expectHeld(1 + comments, FAILED));
    try {
      act(() => onlineManager.setOnline(false));
      show(false);
      show(true);
      await waitFor(() => expectHeld(1 + comments, OFFLINE));
      expect(says(OFFLINE)).toBe(true);
      // It resumes by itself, and a Retry would only wait again.
      expect(retry()).toBeNull();
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  });
});

describe("a pull request that takes no reactions", () => {
  it("says so before it says that they couldn't be loaded", async () => {
    const { selection, view } = VIEWS["a pull request"];
    vi.mocked(forgePrTimeline).mockReset().mockResolvedValue([]);
    vi.mocked(forgePrReactions)
      .mockReset()
      .mockRejectedValue(new Error("no answer"));
    vi.mocked(forgePrView).mockResolvedValueOnce({
      ...seen.pr,
      viewerCanReact: false,
    });
    mount(selection, view);
    await screen.findByRole("button", { name: "Retry loading reactions" });
    await waitFor(() => {
      const held = screen.getAllByRole("button", { name: "Add reaction" });
      expect(held).toHaveLength(2);
      for (const button of held)
        expect(button).toHaveAccessibleDescription(
          "Reactions are turned off for this pull request.",
        );
    });
  });
});

describe("the issue view's open conversation", () => {
  it("waits again for the next issue's own reads", async () => {
    vi.mocked(forgeIssueReactions).mockReset().mockResolvedValue(NO_REACTIONS);
    let answer: (value: []) => void = () => undefined;
    vi.mocked(forgeIssueTimeline)
      .mockReset()
      .mockImplementation((_repo, number) =>
        number === 7
          ? Promise.resolve([])
          : new Promise((resolve) => {
              answer = resolve;
            }),
      );
    const { selection, view } = VIEWS["an issue"];
    const { show } = mount(selection, view);
    await screen.findByRole("button", { name: "Comment actions" });
    act(() =>
      useUiStore.setState({ selectedIssue: { kind: "remote", id: "8" } }),
    );
    show(true, <RemoteIssueView repoPath={REPO} number={8} />);
    expect(
      await screen.findByText("Loading the conversation…", undefined, {
        timeout: 3000,
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Another").length).toBeGreaterThan(0);
    await act(async () => answer([]));
    expect(await screen.findByText("No comments yet.")).toBeInTheDocument();
  });
});

describe("useFeedLatch", () => {
  const latch = () =>
    renderHook(({ key, answered }) => useFeedLatch(key, answered), {
      initialProps: { key: "one", answered: false },
    });

  it("opens with the first answer and stays open while a read is asked again", () => {
    const { result, rerender } = latch();
    expect(result.current).toBe(false);
    rerender({ key: "one", answered: true });
    expect(result.current).toBe(true);
    rerender({ key: "one", answered: false });
    expect(result.current).toBe(true);
  });

  it("waits for another entity's own answer, also on the way back to the first", () => {
    const { result, rerender } = latch();
    rerender({ key: "one", answered: true });
    rerender({ key: "two", answered: false });
    expect(result.current).toBe(false);
    rerender({ key: "one", answered: false });
    expect(result.current).toBe(false);
  });

  it("opens for another entity that has answered as it takes over", () => {
    const { result, rerender } = latch();
    rerender({ key: "one", answered: true });
    rerender({ key: "two", answered: true });
    expect(result.current).toBe(true);
    rerender({ key: "two", answered: false });
    expect(result.current).toBe(true);
  });
});
