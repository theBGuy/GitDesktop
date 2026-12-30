// A comment being edited in a conversation whose timeline or reactions couldn't be read:
// the failed read is asked again when the view comes back from under the user guide or
// another tab, and the edit stays on screen through it.
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFeedLatch } from "@/features/conversations/useFeedLatch";
import { RemoteIssueView } from "@/features/issues/RemoteIssueView";
import { RemotePrView } from "@/features/pulls/RemotePrView";
import { ScreenPanel } from "@/features/repository/ScreenPanel";
import {
  forgeIssueReactions,
  forgeIssueTimeline,
  forgePrReactions,
  forgePrTimeline,
} from "@/lib/git/api";
import type {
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
// Every api call but the reads below fails, so no other section of either view reaches
// the wire.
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
    comments: { C_1: [{ content: "HEART", count: 2, viewerReacted: true }] },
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
      await user.clear(
        await screen.findByRole("textbox", { name: "Edit comment" }),
      );
      await user.type(editor() as HTMLTextAreaElement, DRAFT);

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

describe("the issue view's open conversation", () => {
  const { selection, view } = VIEWS["an issue"];
  function mount() {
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
    return (active: boolean, shown?: ReactNode) => rerender(ui(active, shown));
  }

  it("holds a comment's reaction buttons while its reactions are asked again", async () => {
    vi.mocked(forgeIssueTimeline).mockReset().mockResolvedValue([]);
    const read = vi.mocked(forgeIssueReactions).mockReset();
    read.mockRejectedValue(new Error("no answer"));
    const show = mount();
    await screen.findByRole("button", { name: "Comment actions" });
    let answer: (value: IssueReactions) => void = () => undefined;
    read.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    show(false);
    show(true);
    await act(async () => undefined);
    const held = screen.getByRole("button", { name: "Add reaction" });
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveAccessibleDescription("Loading reactions…");

    await act(async () => answer(LATE.reactions));
    await screen.findByRole("button", { name: "rocket reaction, 3" });
    for (const button of screen.getAllByRole("button", { name: /reaction/ }))
      expect(button).not.toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByRole("button", { name: "heart reaction, 2" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("holds every reaction button while the read waits for a connection", async () => {
    vi.mocked(forgeIssueTimeline).mockReset().mockResolvedValue([]);
    const read = vi.mocked(forgeIssueReactions).mockReset();
    read.mockRejectedValue(new Error("no answer"));
    const show = mount();
    await screen.findByRole("button", { name: "Comment actions" });
    try {
      act(() => onlineManager.setOnline(false));
      show(false);
      show(true);
      await waitFor(() => {
        const held = screen.getAllByRole("button", { name: "Add reaction" });
        // The description's and the comment's.
        expect(held).toHaveLength(2);
        for (const button of held) {
          expect(button).toHaveAttribute("aria-disabled", "true");
          expect(button).toHaveAccessibleDescription(/offline/i);
        }
      });
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  });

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
    const show = mount();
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
