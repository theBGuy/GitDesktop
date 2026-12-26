import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
  useQuery,
} from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import { create } from "zustand";
import { PR_SWITCH_LOADING_REASON } from "@/features/pulls/PrMergeabilityBanner";
import { PrReviewPanel } from "@/features/pulls/PrReviewPanel";
import { useArchivedLatch } from "@/features/pulls/RemotePrView";
import { type AgentInfo, detectAgentCli } from "@/lib/ai/agent";
import type { ReviewMode } from "@/lib/ai/types";
import {
  PR_ARCHIVED_READONLY_MESSAGE,
  type PrDetails,
  prConversationHold,
  type RemoteLens,
} from "@/lib/git/types";
import {
  ACT_PENDING_REASON,
  COMMENT_POST_PENDING_REASON,
} from "@/lib/offline-writes";
import { stampReviewPosted } from "@/lib/pulls/review-posted-stamp";
import {
  markReviewPosted,
  type PersistedReview,
  reviewHistoryKey,
} from "@/lib/pulls/reviews-history";
import type { AppSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import {
  type ReviewContext,
  type ReviewPhase,
  reviewRunSeq,
  useReviewRun,
} from "@/lib/stores/reviews";
import { DOUBTS, sentence, settingsIn } from "./fixtures/settings-doubt";
import { unmockedCommands } from "./setup";

type PrKind = "remote" | "local";

const run = vi.hoisted(() => ({
  recordId: "rec-1" as string | undefined,
  timedOut: false,
  generating: false,
  phase: undefined as ReviewPhase | undefined,
  mode: "general" as ReviewMode,
  notices: [] as string[],
  queuedMode: undefined as ReviewMode | undefined,
}));
const stored = vi.hoisted(() => ({
  done: [] as PersistedReview[],
  partials: [] as PersistedReview[],
  /** While set, list reads wait on it before answering. */
  gate: null as Promise<void> | null,
}));
/** A per-test settings answer; null = DEFAULT_SETTINGS. */
const settingsMock = vi.hoisted(() => ({ value: null as AppSettings | null }));
const detectByPath = vi.hoisted(() => new Map<string, Partial<AgentInfo>>());
const reset = vi.hoisted(() => vi.fn());
const generate = vi.hoisted(() => vi.fn());
const cancel = vi.hoisted(() => vi.fn());
const dismissQueued = vi.hoisted(() => vi.fn());

vi.mock("@/lib/stores/reviews", () => ({
  useReviewRun: vi.fn(),
  reviewRunSeq: vi.fn(),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: settingsMock.value ?? DEFAULT_SETTINGS }),
  useSecretPreview: () => ({ data: { length: 8, masked: "sk…0000" } }),
}));
vi.mock("@/lib/pulls/queries", async (importOriginal) => {
  const keys = await vi.importActual<
    typeof import("@/lib/pulls/reviews-history")
  >("@/lib/pulls/reviews-history");
  // Cache-backed on the real keys, so a stamp's patch and re-read reach the rows.
  const cached = (
    list: "done" | "partials",
    key: (
      repo: string,
      lens: RemoteLens,
      kind: PrKind,
      ref: string,
    ) => QueryKey,
  ) =>
    function useCachedList(
      repo: string,
      lens: RemoteLens,
      kind: PrKind,
      ref: string,
    ) {
      return useQuery({
        queryKey: key(repo, lens, kind, ref),
        queryFn: async () => {
          // A read answers with the store as it stood when the read started.
          const snapshot = stored[list];
          if (stored.gate) await stored.gate;
          return snapshot;
        },
        initialData: () => stored[list],
        networkMode: "always",
      });
    };
  return {
    ...(await importOriginal<typeof import("@/lib/pulls/queries")>()),
    useReviewHistory: cached("done", keys.reviewHistoryKey),
    useReviewPartials: cached("partials", keys.reviewPartialsKey),
    useExternalReviews: () => ({ data: undefined }),
    useReviewerNotes: () => ({ data: undefined }),
    useDeleteReview: () => ({ mutateAsync: vi.fn() }),
    useClearReviews: () => ({ mutateAsync: vi.fn() }),
    useUpdateReviewText: () => ({ mutateAsync: vi.fn() }),
  };
});
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: { provider: "github" } }),
  usePendingRepoWrites: () => [],
}));
vi.mock("@/lib/ai/models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/models")>()),
  useAvailableModels: () => ({ data: { models: [] }, isFetching: false }),
}));
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  // Answers by binary path, so two reviewers on one CLI can differ.
  detectAgentCli: vi.fn(
    async (_kind: unknown, path?: string) =>
      detectByPath.get(path ?? "") ?? { found: true, authed: "authed" },
  ),
}));
vi.mock("@/lib/pulls/reviews-history", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/reviews-history")>()),
  getLatestPartialReview: vi.fn(async () => null),
  markReviewPosted: vi.fn(async () => undefined),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  }),
}));

const REPO = "C:/repos/demo";
const TEXT = "Findings without references.";
const context = { repoPath: REPO, lens: "origin" } as ReviewContext;

/** The live slot: its text and its run (`seq`), removed by `reset()` like the
 *  real store's entry; a fresh run takes a new seq. */
const live = create<{ text: string; seq: number | undefined }>(() => ({
  text: TEXT,
  seq: 1,
}));

/** The store's markReviewPosted: stamps the stored record by id. */
function stampStored(id: string, postedAt: number) {
  for (const list of ["done", "partials"] as const)
    stored[list] = stored[list].map((r) =>
      r.id === id ? { ...r, postedAt } : r,
    );
}

type PostFn = (body: string, opts?: { asBot?: boolean }) => Promise<void>;
let onPost: Mock<PostFn>;

function rec(id: string, extra: Partial<PersistedReview> = {}) {
  return {
    schemaVersion: 1,
    id,
    kind: "remote",
    ref: "7",
    lens: "origin",
    mode: "general",
    model: "model-a",
    title: "A PR",
    text: TEXT,
    headSha: "abc",
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_060_000,
    ...extra,
  } satisfies PersistedReview;
}

beforeEach(() => {
  settingsMock.value = null;
  detectByPath.clear();
  run.recordId = "rec-1";
  run.timedOut = false;
  run.generating = false;
  run.queuedMode = undefined;
  cancel.mockReset();
  dismissQueued.mockReset();
  run.phase = undefined;
  run.mode = "general";
  run.notices = [];
  stored.done = [];
  stored.partials = [];
  stored.gate = null;
  live.setState({ text: TEXT, seq: 1 });
  reset.mockImplementation(() => live.setState({ text: "", seq: undefined }));
  generate.mockImplementation(() =>
    live.setState({ text: "Second run.", seq: 2 }),
  );
  vi.mocked(reviewRunSeq).mockImplementation(() => live.getState().seq);
  useConfirm.setState({ request: null, requestHold: null });
  onPost = vi.fn<PostFn>(async () => undefined);
  vi.mocked(markReviewPosted).mockImplementation(async (_repo, id, at) =>
    stampStored(id, at),
  );
  vi.mocked(useReviewRun).mockImplementation(() => ({
    generate,
    cancel,
    reset,
    dismissQueued,
    queuedMode: run.queuedMode,
    generating: run.generating,
    text: live((s) => s.text),
    status: "",
    mode: run.mode,
    model: "model-a",
    deltaState: undefined,
    truncatedCoverage: undefined,
    phase: run.phase ?? (run.generating ? "running" : "done"),
    error: "",
    thoughts: "",
    notices: run.notices,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_060_000,
    recordId: run.recordId,
    timedOut: run.timedOut,
  }));
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

type PanelProps = {
  posting?: boolean;
  stale?: boolean;
  kind?: PrKind;
  prRef?: string;
};

function renderPanel(p: PanelProps = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (q: PanelProps) => (
    <QueryClientProvider client={client}>
      <PrReviewPanel
        context={context}
        prKind={q.kind ?? "remote"}
        prRef={q.prRef ?? "7"}
        onPost={onPost}
        posting={q.posting}
        stale={q.stale}
      />
    </QueryClientProvider>
  );
  const view = render(tree(p));
  return Object.assign(userEvent.setup(), {
    client,
    rerenderWith: (q: PanelProps) => view.rerender(tree(q)),
    unmount: () => view.unmount(),
  });
}

// A posting button's Spinner is a labelled status, so its name gains "Loading".
const postButton = () =>
  screen.getByRole("button", {
    name: /^(Loading ?)?(Post as comment|Post again)$/,
  });

async function confirmRequest() {
  await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
  const request = useConfirm.getState().request;
  if (!request) throw new Error("no confirm");
  return request;
}

function expectHeld(el: HTMLElement, reason: string) {
  expect(el).toHaveAttribute("aria-disabled", "true");
  expect(el).toHaveAccessibleDescription(reason);
}

describe("live post stamp", () => {
  it("posts, resets and toasts, then stamps the run's record", async () => {
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(markReviewPosted).toHaveBeenCalled());
    expect(markReviewPosted).toHaveBeenCalledWith(
      REPO,
      "rec-1",
      expect.any(Number),
    );
    const order = [
      onPost.mock.invocationCallOrder[0],
      reset.mock.invocationCallOrder[0],
      vi.mocked(toast.success).mock.invocationCallOrder[0],
      vi.mocked(markReviewPosted).mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("clears the text and toasts before a slow stamp lands", async () => {
    let land = () => undefined as void;
    vi.mocked(markReviewPosted).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          land = resolve;
        }),
    );
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(markReviewPosted).toHaveBeenCalled());
    expect(reset).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
    // The stamp is still pending, and there is no Post left to click twice.
    expect(screen.queryByRole("button", { name: /Post/ })).toBeNull();
    expect(onPost).toHaveBeenCalledTimes(1);
    await act(async () => land());
    expect(onPost).toHaveBeenCalledTimes(1);
  });

  it("stamps nothing and keeps the text when the post is refused", async () => {
    onPost.mockImplementation(async () => {
      throw new Error("refused");
    });
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalled());
    expect(markReviewPosted).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(live.getState().text).toBe(TEXT);
    expect(screen.getByText(TEXT)).toBeInTheDocument();
    expect(postButton()).toBeInTheDocument();
  });

  it("posts without stamping when the run saved no record", async () => {
    run.recordId = undefined;
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(markReviewPosted).not.toHaveBeenCalled();
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("still resets and toasts when the stamp fails", async () => {
    vi.mocked(markReviewPosted).mockImplementation(async () => {
      throw new Error("store down");
    });
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(reset).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /Post/ })).toBeNull();
  });
});

describe("live post of an already-posted record", () => {
  it.each([
    ["completed list", "done"],
    ["partials list", "partials"],
  ] as const)("reads the %s's stamp and asks first", async (_label, list) => {
    stored[list] = [rec("rec-1", { postedAt: 1_700_000_500_000 })];
    const user = renderPanel();
    const button = postButton();
    expect(button).toHaveTextContent("Post again");
    await user.click(button);
    const request = await confirmRequest();
    expect(request.title).toBe("Post this review again?");
    expect(request.confirmLabel).toBe("Post again");
    act(() => useConfirm.getState().answer(false));
    await waitFor(() => expect(useConfirm.getState().request).toBeNull());
    expect(onPost).not.toHaveBeenCalled();
    expect(postButton()).toBe(button);
  });

  it("ignores another record's stamp and an unreadable one", async () => {
    stored.done = [
      rec("rec-other", { postedAt: 1_700_000_500_000 }),
      rec("rec-1", { postedAt: "soon" as unknown as number }),
    ];
    const user = renderPanel();
    expect(postButton()).toHaveTextContent("Post as comment");
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalledTimes(1));
    expect(useConfirm.getState().request).toBeNull();
  });
});

describe("held controls", () => {
  it("holds Review, Security audit and Post with the loading reason while stale", async () => {
    const user = renderPanel({ stale: true });
    const review = screen.getByRole("button", { name: "Review" });
    for (const el of [
      review,
      screen.getByRole("button", { name: "Security audit" }),
      postButton(),
    ])
      expectHeld(el, PR_SWITCH_LOADING_REASON);
    // Held, not removed: the keyboard still reaches it, and activation does nothing.
    review.focus();
    expect(document.activeElement).toBe(review);
    await user.keyboard("{Enter}");
    await user.click(postButton());
    expect(generate).not.toHaveBeenCalled();
    expect(onPost).not.toHaveBeenCalled();
  });

  it("holds Queue with the loading reason while stale", async () => {
    run.generating = true;
    const user = renderPanel({ stale: true });
    const queue = screen.getByRole("button", { name: /Queue security audit/ });
    expectHeld(queue, PR_SWITCH_LOADING_REASON);
    await user.click(queue);
    expect(generate).not.toHaveBeenCalled();
  });

  // Control: drop the Dismiss hold and its handler guard; red: expectHeld.
  it("holds the queued review's Dismiss while stale, and leaves Cancel live", async () => {
    run.generating = true;
    run.queuedMode = "security";
    const user = renderPanel({ stale: true });
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    expectHeld(dismiss, PR_SWITCH_LOADING_REASON);
    dismiss.focus();
    expect(document.activeElement).toBe(dismiss);
    await user.keyboard("{Enter}");
    await user.click(dismiss);
    expect(dismissQueued).not.toHaveBeenCalled();
    const stop = screen.getByRole("button", { name: "Cancel" });
    expect(stop).not.toHaveAttribute("aria-disabled");
    await user.click(stop);
    expect(cancel).toHaveBeenCalledTimes(1);

    user.rerenderWith({ stale: false });
    expect(dismiss).not.toHaveAttribute("aria-disabled");
    await user.click(dismiss);
    expect(dismissQueued).toHaveBeenCalledTimes(1);
  });

  it("names the post in flight over the loading reason", () => {
    renderPanel({ posting: true, stale: true });
    expectHeld(postButton(), COMMENT_POST_PENDING_REASON);
  });
});

/** An onPost that settles only when the returned release runs. */
function deferPost() {
  const gate = { release: () => undefined as void };
  onPost.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        gate.release = resolve;
      }),
  );
  return gate;
}

describe("optimistic stamp and post holds", () => {
  it("reads a stamped history cache as posted before the store write lands", async () => {
    stored.done = [rec("rec-1")];
    vi.mocked(markReviewPosted).mockImplementation(
      () => new Promise<void>(() => undefined),
    );
    const user = renderPanel();
    expect(postButton()).toHaveTextContent("Post as comment");
    // The mount read has settled, so nothing in flight can land over the patch.
    await waitFor(() => expect(user.client.isFetching()).toBe(0));
    act(() =>
      stampReviewPosted(user.client, {
        repo: REPO,
        lens: "origin",
        kind: "remote",
        ref: "7",
        id: "rec-1",
      }),
    );
    await waitFor(() => expect(postButton()).toHaveTextContent("Post again"));
    await user.click(postButton());
    const request = await confirmRequest();
    expect(request.title).toBe("Post this review again?");
    expect(onPost).not.toHaveBeenCalled();
  });

  it("calls onPost zero times while held for a post in flight", async () => {
    const user = renderPanel({ posting: true });
    const button = postButton();
    await user.click(button);
    button.focus();
    await user.keyboard("{Enter}");
    expect(onPost).toHaveBeenCalledTimes(0);
  });

  it("asks with the timed-out sentence for a timed-out partial live record", async () => {
    run.phase = "error";
    stored.partials = [rec("rec-1", { phase: "error", timedOut: true })];
    const user = renderPanel();
    await user.click(postButton());
    const request = await confirmRequest();
    expect(request.title).toBe("Post partial review?");
    expect(request.body).toBe(
      "This run timed out before it finished, so the text may be incomplete. Post it as a comment anyway?",
    );
  });

  it("falls back to the phase when the live record isn't loaded", async () => {
    run.phase = "error";
    const user = renderPanel();
    await user.click(postButton());
    const request = await confirmRequest();
    expect(request.body).toMatch(/^This run failed before completing/);
  });

  it("names a timeout from the live run before its record loads", async () => {
    run.phase = "error";
    run.timedOut = true;
    const user = renderPanel();
    await user.click(postButton());
    const request = await confirmRequest();
    expect(request.body).toBe(
      "This run timed out before it finished, so the text may be incomplete. Post it as a comment anyway?",
    );
  });

  it("names any write in flight on a local PR", () => {
    renderPanel({ posting: true, kind: "local" });
    expectHeld(postButton(), ACT_PENDING_REASON);
  });
});

describe("a run started during the post", () => {
  it("survives the post's settle; the toast and stamp still run", async () => {
    const gate = deferPost();
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Review" }));
    expect(live.getState()).toEqual({ text: "Second run.", seq: 2 });
    await act(async () => gate.release());
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    expect(reset).not.toHaveBeenCalled();
    expect(live.getState()).toEqual({ text: "Second run.", seq: 2 });
    await waitFor(() =>
      expect(markReviewPosted).toHaveBeenCalledWith(
        REPO,
        "rec-1",
        expect.any(Number),
      ),
    );
  });
});

describe("after a live post settles", () => {
  it("lands focus on the provider picker, never body", async () => {
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: /Post/ })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute(
        "data-slot",
        "select-trigger",
      ),
    );
    expect(document.activeElement).not.toBe(document.body);
  });

  it("leaves focus on a control that survives the reset", async () => {
    const gate = deferPost();
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalledTimes(1));
    const review = screen.getByRole("button", { name: "Review" });
    review.focus();
    await act(async () => gate.release());
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: /Post/ })).toBeNull();
    expect(document.activeElement).toBe(review);
  });

  it("lands focus on the provider picker when Copy held it at the settle", async () => {
    const gate = deferPost();
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalledTimes(1));
    screen.getByRole("button", { name: "Copy" }).focus();
    await act(async () => gate.release());
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute(
        "data-slot",
        "select-trigger",
      ),
    );
    expect(document.activeElement).not.toBe(document.body);
  });

  it("arms nothing when the panel switched PRs before the post settled", async () => {
    const gate = deferPost();
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalledTimes(1));
    user.rerenderWith({ prRef: "8" });
    // The reset clears the posted run's output, which this test store shows on
    // every target, so PR 8's Post leaves and focus falls to <body>.
    await act(async () => gate.release());
    await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: /Post/ })).toBeNull();
    await act(async () => undefined);
    expect(document.activeElement).not.toHaveAttribute(
      "data-slot",
      "select-trigger",
    );
    // A later Post flip in PR 8 still leaves focus alone.
    act(() => live.setState({ text: TEXT, seq: 3 }));
    act(() => live.setState({ text: "", seq: undefined }));
    await act(async () => undefined);
    expect(document.activeElement).not.toHaveAttribute(
      "data-slot",
      "select-trigger",
    );
  });

  it.each([
    ["general", "Review posted to the conversation"],
    ["security", "Security audit posted to the conversation"],
  ] as const)("names a %s run in the toast", async (mode, copy) => {
    run.mode = mode;
    const user = renderPanel();
    await user.click(postButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(copy));
  });
});
describe("a history read in flight when the post resolves", () => {
  it("doesn't land the pre-stamp copy over the patch", async () => {
    stored.done = [rec("rec-1")];
    vi.mocked(markReviewPosted).mockImplementation(
      () => new Promise<void>(() => undefined),
    );
    const user = renderPanel();
    await waitFor(() => expect(user.client.isFetching()).toBe(0));
    await user.click(screen.getByRole("button", { name: /Previous reviews/ }));
    const toggle = document.querySelector<HTMLElement>('[data-row="rec-1"]');
    if (!toggle) throw new Error("no row");
    await user.click(toggle);
    // A history read starts before the post and answers only after it.
    let release = () => undefined as void;
    stored.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    void user.client.invalidateQueries({
      queryKey: reviewHistoryKey(REPO, "origin", "remote", "7"),
    });
    await waitFor(() => expect(user.client.isFetching()).toBeGreaterThan(0));
    await user.click(
      within(screen.getByRole("listitem")).getByRole("button", {
        name: /^Post as comment$/,
      }),
    );
    await waitFor(() => expect(markReviewPosted).toHaveBeenCalledTimes(1));
    stored.gate = null;
    await act(async () => release());
    await waitFor(() => expect(user.client.isFetching()).toBe(0));
    const cached = user.client.getQueryData<PersistedReview[]>(
      reviewHistoryKey(REPO, "origin", "remote", "7"),
    );
    expect(cached?.[0]?.postedAt).toEqual(expect.any(Number));
    expect(
      within(screen.getByRole("listitem")).getByText(
        /Posted to the conversation/,
      ),
    ).toBeInTheDocument();
    // The live Post (outside the history list) still asks first.
    const live = screen
      .getAllByRole("button", { name: /^(Post as comment|Post again)$/ })
      .find((b) => !b.closest('[role="listitem"]'));
    if (!live) throw new Error("no live Post");
    expect(live).toHaveTextContent("Post again");
    await user.click(live);
    const request = await confirmRequest();
    expect(request.title).toBe("Post this review again?");
    expect(onPost).toHaveBeenCalledTimes(1);
  });
});

/** RemotePrView's hold wiring around the panel: the archived latch, the hold read
 *  off the details, and the onPost catch that latches for the PR it started on. */
function HeldPanel({
  entityKey,
  details,
  post,
}: {
  entityKey: string;
  details?: Pick<PrDetails, "locked" | "viewerCanComment" | "viewerCanReact">;
  post: PostFn;
}) {
  const { archived, latchIfArchived } = useArchivedLatch(entityKey);
  const hold = prConversationHold(details, archived, "github");
  return (
    <>
      <output data-testid="composer-hold">{hold.composer ?? ""}</output>
      <PrReviewPanel
        context={context}
        prKind="remote"
        prRef="7"
        conversationHoldReason={hold.composer}
        onPost={(body, opts) => {
          const postedFor = entityKey;
          return post(body, opts).catch((e) => {
            latchIfArchived(postedFor, e);
            throw e;
          });
        }}
      />
    </>
  );
}

const ARCHIVED_ERROR = { kind: "gh", message: PR_ARCHIVED_READONLY_MESSAGE };
const LOCKED =
  "This conversation is locked, so only collaborators can comment.";

function renderHeld(props: Omit<Parameters<typeof HeldPanel>[0], "post">) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (p: typeof props) => (
    <QueryClientProvider client={client}>
      <HeldPanel {...p} post={onPost} />
    </QueryClientProvider>
  );
  const view = render(tree(props));
  return Object.assign(userEvent.setup(), {
    rerenderWith: (p: typeof props) => view.rerender(tree(p)),
  });
}

/** Opens the history row and returns its Post: the one that isn't `live`. */
async function historyPost(
  user: ReturnType<typeof userEvent.setup>,
  live: HTMLElement,
) {
  await user.click(screen.getByRole("button", { name: /Previous reviews/ }));
  const toggle = document.querySelector<HTMLElement>('[data-row="old"]');
  if (!toggle) throw new Error("no history row");
  await user.click(toggle);
  const others = screen
    .getAllByRole("button", { name: /^(Post as comment|Post again)$/ })
    .filter((b) => b !== live);
  expect(others).toHaveLength(1);
  return others[0];
}

describe("conversation hold on the AI review Posts", () => {
  it("an archived refusal from the live Post latches read-only and holds both Posts", async () => {
    stored.done = [rec("old", { text: "Older findings." })];
    onPost.mockImplementation(async () => {
      throw ARCHIVED_ERROR;
    });
    const user = renderHeld({ entityKey: "A" });
    await user.click(postButton());
    await waitFor(() =>
      expect(screen.getByTestId("composer-hold")).toHaveTextContent(
        PR_ARCHIVED_READONLY_MESSAGE,
      ),
    );
    const live = postButton();
    expectHeld(live, PR_ARCHIVED_READONLY_MESSAGE);
    await user.click(live);
    expect(onPost).toHaveBeenCalledTimes(1);
    expectHeld(await historyPost(user, live), PR_ARCHIVED_READONLY_MESSAGE);
  });

  it("holds both Posts with the lock reason when the viewer can't comment", async () => {
    stored.done = [rec("old", { text: "Older findings." })];
    // The lock answer arrives after mount; unknown keeps the Post live.
    const user = renderHeld({ entityKey: "A" });
    expect(postButton()).not.toHaveAttribute("aria-disabled");
    user.rerenderWith({
      entityKey: "A",
      details: { locked: true, viewerCanComment: false },
    });
    const live = postButton();
    expectHeld(live, LOCKED);
    expectHeld(await historyPost(user, live), LOCKED);
    expect(onPost).not.toHaveBeenCalled();
  });

  it("latches nothing on the new PR when the refusal settles after a switch", async () => {
    const fail = { reject: (_e: unknown) => undefined as void };
    onPost.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail.reject = reject;
        }),
    );
    const user = renderHeld({ entityKey: "A" });
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalled());
    user.rerenderWith({ entityKey: "B" });
    await act(async () => fail.reject(ARCHIVED_ERROR));
    expect(screen.getByTestId("composer-hold")).toHaveTextContent("");
    expect(postButton()).not.toHaveAttribute("aria-disabled");
  });

  it("posts nothing when a hold lands while the confirm is open", async () => {
    stored.done = [rec("rec-1", { postedAt: 1_700_000_500_000 })];
    const user = renderHeld({ entityKey: "A" });
    await user.click(postButton());
    const request = await confirmRequest();
    expect(request.title).toBe("Post this review again?");
    user.rerenderWith({
      entityKey: "A",
      details: { locked: true, viewerCanComment: false },
    });
    await act(async () => useConfirm.getState().answer(true));
    await waitFor(() => expect(useConfirm.getState().request).toBeNull());
    expect(onPost).not.toHaveBeenCalled();
  });

  it("posts nothing when the panel unmounted while the confirm was open", async () => {
    stored.done = [rec("rec-1", { postedAt: 1_700_000_500_000 })];
    const user = renderPanel();
    await user.click(postButton());
    await confirmRequest();
    // The app-level confirm host outlives the panel (a swap to an uncached PR).
    user.unmount();
    await act(async () => useConfirm.getState().answer(true));
    await waitFor(() => expect(useConfirm.getState().request).toBeNull());
    expect(onPost).not.toHaveBeenCalled();
  });

  it("leaves a local PR's Post live: local PRs pass no hold", async () => {
    const user = renderPanel({ kind: "local" });
    expect(postButton()).not.toHaveAttribute("aria-disabled");
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalledTimes(1));
  });
});

describe("useArchivedLatch", () => {
  function Latch({
    entityKey,
    onLatch,
  }: {
    entityKey: string;
    onLatch: (latch: (sentOn: string, e: unknown) => void) => void;
  }) {
    const { archived, latchIfArchived } = useArchivedLatch(entityKey);
    onLatch(latchIfArchived);
    return <output data-testid="archived">{String(archived)}</output>;
  }

  it("a late refusal from the PR left behind keeps the shown PR's latch", () => {
    let latch: (sentOn: string, e: unknown) => void = () => undefined;
    const tree = (key: string) => (
      <Latch
        entityKey={key}
        onLatch={(l) => {
          latch = l;
        }}
      />
    );
    const view = render(tree("A"));
    view.rerender(tree("B"));
    act(() => latch("B", ARCHIVED_ERROR));
    expect(screen.getByTestId("archived")).toHaveTextContent("true");
    act(() => latch("A", ARCHIVED_ERROR));
    expect(screen.getByTestId("archived")).toHaveTextContent("true");
    view.rerender(tree("A"));
    expect(screen.getByTestId("archived")).toHaveTextContent("false");
  });

  it("latches only on an archived refusal", () => {
    let latch: (sentOn: string, e: unknown) => void = () => undefined;
    render(
      <Latch
        entityKey="A"
        onLatch={(l) => {
          latch = l;
        }}
      />,
    );
    act(() => latch("A", { kind: "gh", message: "rate limited" }));
    expect(screen.getByTestId("archived")).toHaveTextContent("false");
    act(() => latch("A", ARCHIVED_ERROR));
    expect(screen.getByTestId("archived")).toHaveTextContent("true");
  });
});

// One predicate after the confirm: mounted, no live hold, not live-stale, same
// scope. The hold and unmount cells live in the conversation-hold block above.
describe("live Post confirm continuation", () => {
  async function openAgainConfirm(p: PanelProps = {}) {
    stored.done = [rec("rec-1", { postedAt: 1_700_000_500_000 })];
    const user = renderPanel(p);
    await user.click(postButton());
    expect((await confirmRequest()).title).toBe("Post this review again?");
    return user;
  }

  async function accept() {
    await act(async () => useConfirm.getState().answer(true));
    await waitFor(() => expect(useConfirm.getState().request).toBeNull());
  }

  it("posts nothing when the selection moved while the PR stayed painted", async () => {
    const user = await openAgainConfirm();
    // RemotePrView's selection hold: the rendered PR is unchanged, stale is on.
    user.rerenderWith({ stale: true });
    await accept();
    expect(onPost).not.toHaveBeenCalled();
  });

  it("posts nothing when the rendered PR changed", async () => {
    const user = await openAgainConfirm();
    user.rerenderWith({ prRef: "8" });
    await accept();
    expect(onPost).not.toHaveBeenCalled();
  });

  it("posts on accept when nothing moved, a local PR included", async () => {
    for (const kind of ["remote", "local"] as const) {
      onPost.mockClear();
      // The first round's post reset the run; each round starts from its output.
      live.setState({ text: TEXT, seq: 1 });
      const user = await openAgainConfirm({ kind });
      await accept();
      await waitFor(() => expect(onPost).toHaveBeenCalledTimes(1));
      user.unmount();
    }
  });
});
describe("unsupported opencode", () => {
  /** Ends with the clause the backend drops, to prove nothing is stripped. */
  const SENTENCE =
    "This opencode (3.0.0) is newer than GitDesktop supports. Update GitDesktop, then try again.";
  const SUFFIX = " Security audits use opencode (CLI).";
  const opencode = (cliPath: string) => ({
    ...DEFAULT_SETTINGS.reviewAi,
    provider: "opencode-cli" as const,
    model: "opencode/big-pickle",
    cliPath,
  });

  it("shows the reviewer's sentence verbatim, with no security suffix", async () => {
    settingsMock.value = { ...DEFAULT_SETTINGS, reviewAi: opencode("/a/oc") };
    detectByPath.set("/a/oc", { found: true, unsupported: SENTENCE });
    renderPanel();
    const line = await screen.findByText(SENTENCE);
    expect(line.textContent).toBe(SENTENCE);
  });

  it("names the security reviewer's opencode after its sentence, once", async () => {
    settingsMock.value = {
      ...DEFAULT_SETTINGS,
      reviewAi: opencode("/a/oc"),
      securityReviewAi: opencode("/b/oc"),
    };
    detectByPath.set("/b/oc", { found: true, unsupported: SENTENCE });
    renderPanel();
    const line = await screen.findByText(SENTENCE + SUFFIX);
    expect(line.textContent).toBe(SENTENCE + SUFFIX);
    expect(
      screen.getAllByText(/Security audits use opencode \(CLI\)\./),
    ).toHaveLength(1);
  });

  it("keeps the not-found line for a security binary that isn't found", async () => {
    settingsMock.value = {
      ...DEFAULT_SETTINGS,
      reviewAi: opencode("/a/oc"),
      securityReviewAi: opencode("/b/oc"),
    };
    detectByPath.set("/b/oc", { found: false });
    renderPanel();
    expect(
      await screen.findByText(
        "not found — install it or set its path in Settings; security audits use it.",
        { exact: false },
      ),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(SENTENCE);
  });
});
describe("unsupported Antigravity", () => {
  const SENTENCE = "Antigravity support covers Windows only in this release.";
  const REVIEW_NOT_FOUND =
    "Google Antigravity (CLI) not found — install it or set its path in Settings.";
  const SEC_NOT_FOUND =
    "Google Antigravity (CLI) not found — install it or set its path in Settings; security audits use it.";
  const agy = (cliPath: string) => ({
    ...DEFAULT_SETTINGS.reviewAi,
    provider: "antigravity-cli" as const,
    model: "",
    cliPath,
  });
  const missing = { found: false, path: null, version: null };

  it("names the security reviewer's Antigravity after its sentence, once", async () => {
    settingsMock.value = {
      ...DEFAULT_SETTINGS,
      reviewAi: agy("/a/agy"),
      securityReviewAi: agy("/b/agy"),
    };
    detectByPath.set("/b/agy", { found: true, unsupported: SENTENCE });
    renderPanel();
    const full = `${SENTENCE} Security audits use Google Antigravity (CLI).`;
    const line = await screen.findByText(full);
    expect(line.textContent).toBe(full);
    expect(
      screen.getAllByText(/Security audits use Google Antigravity/),
    ).toHaveLength(1);
  });

  it("shows the reviewer's sentence for an Antigravity that isn't there", async () => {
    settingsMock.value = { ...DEFAULT_SETTINGS, reviewAi: agy("/a/agy") };
    detectByPath.set("/a/agy", { ...missing, unsupported: SENTENCE });
    renderPanel();
    const line = await screen.findByText(SENTENCE);
    expect(line.textContent).toBe(SENTENCE);
    expect(screen.queryByText(REVIEW_NOT_FOUND, { exact: false })).toBeNull();
  });

  it("shows the security reviewer's sentence and suffix for an Antigravity that isn't there", async () => {
    settingsMock.value = {
      ...DEFAULT_SETTINGS,
      reviewAi: agy("/a/agy"),
      securityReviewAi: agy("/b/agy"),
    };
    detectByPath.set("/b/agy", { ...missing, unsupported: SENTENCE });
    renderPanel();
    expect(
      await screen.findByText(
        `${SENTENCE} Security audits use Google Antigravity (CLI).`,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(SEC_NOT_FOUND, { exact: false })).toBeNull();
  });

  it("the review panel offers no install steer beside the sentence", async () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      reviewAi: agy("/a/agy"),
      securityReviewAi: agy("/b/agy"),
    };
    settingsMock.value = settings;
    detectByPath.set("/a/agy", { ...missing, unsupported: SENTENCE });
    detectByPath.set("/b/agy", { ...missing, unsupported: SENTENCE });
    const first = renderPanel();
    await screen.findByText(SENTENCE);
    expect(screen.queryByText(REVIEW_NOT_FOUND, { exact: false })).toBeNull();
    expect(screen.queryByText(SEC_NOT_FOUND, { exact: false })).toBeNull();
    first.unmount();

    detectByPath.set("/a/agy", { ...missing, unsupported: null });
    detectByPath.set("/b/agy", { ...missing, unsupported: null });
    renderPanel();
    expect(
      await screen.findByText(REVIEW_NOT_FOUND, { exact: false }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(SEC_NOT_FOUND, { exact: false }),
    ).toBeInTheDocument();
  });
});
describe("agentic review toggle", () => {
  const cli = (provider: "antigravity-cli" | "claude-cli" | "codex-cli") => ({
    ...DEFAULT_SETTINGS.reviewAi,
    provider,
    model: "",
    cliPath: `/${provider}`,
  });
  const toggle = () => screen.queryByRole("switch");

  it("Antigravity's agentic toggle names files on disk and no tools", async () => {
    settingsMock.value = {
      ...DEFAULT_SETTINGS,
      reviewAi: cli("antigravity-cli"),
    };
    renderPanel();
    const label = await screen.findByText(
      "Agentic review — Antigravity reads the pull request's files on disk (slower, deeper)",
    );
    expect(label.textContent).not.toContain("GitDesktop tools");
    expect(toggle()).not.toBeNull();
  });

  it("Claude's toggle keeps its sentence", async () => {
    settingsMock.value = { ...DEFAULT_SETTINGS, reviewAi: cli("claude-cli") };
    renderPanel();
    expect(
      await screen.findByText(
        "Agentic review — read repo files and query the PR with GitDesktop tools (slower, deeper)",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Antigravity reads/)).toBeNull();
  });

  it("Codex shows no toggle", async () => {
    settingsMock.value = { ...DEFAULT_SETTINGS, reviewAi: cli("codex-cli") };
    renderPanel();
    await screen.findByText(
      "Codex reads repo files for context (read-only sandbox).",
    );
    expect(toggle()).toBeNull();
    expect(screen.queryByText(/^Agentic review/)).toBeNull();
  });
});

describe("a review's warning sentences", () => {
  const BLOCKED = "A permission rule blocked Antigravity's shell step.";
  const DENIED =
    "Antigravity skipped a step that needed a permission this run does not have (read_url).";
  const OLD = "Old findings.";
  const warning = (text: string) =>
    screen.queryAllByText(text, { selector: "span" });
  const follows = (a: Node, b: Node) =>
    Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  /** Opens the history row `id` and returns its list item once its text shows. */
  async function openRow(user: ReturnType<typeof renderPanel>, id: string) {
    await waitFor(() => expect(user.client.isFetching()).toBe(0));
    await user.click(screen.getByRole("button", { name: /Previous reviews/ }));
    const toggle = document.querySelector<HTMLElement>(`[data-row="${id}"]`);
    if (!toggle) throw new Error("no history row");
    await user.click(toggle);
    await screen.findByText(OLD);
    return screen.getByRole("listitem");
  }

  it("shows each distinct sentence once, with its icon, above a done review's text", () => {
    run.phase = "done";
    run.notices = [BLOCKED, BLOCKED, DENIED];
    renderPanel();
    const body = screen.getByText(TEXT);
    for (const sentence of [BLOCKED, DENIED]) {
      const shown = warning(sentence);
      expect(shown).toHaveLength(1);
      expect(shown[0].parentElement?.querySelector("svg")).not.toBeNull();
      expect(follows(shown[0], body)).toBe(true);
    }
  });

  it.each(["running", "cancelled", "error", "queued", "idle"] as const)(
    "shows none while the review is %s, text and all",
    (phase) => {
      run.phase = phase;
      run.generating = phase === "running" || phase === "queued";
      run.notices = [BLOCKED];
      renderPanel();
      expect(warning(BLOCKED)).toEqual([]);
    },
  );

  it("posts the review text alone while the sentences show", async () => {
    run.phase = "done";
    run.notices = [BLOCKED];
    const user = renderPanel();
    expect(warning(BLOCKED)).toHaveLength(1);
    expect(postButton()).not.toHaveAttribute("aria-disabled");
    await user.click(postButton());
    await waitFor(() => expect(onPost).toHaveBeenCalledTimes(1));
    expect(onPost.mock.calls[0][0]).toContain(TEXT);
    expect(onPost.mock.calls[0][0]).not.toContain(BLOCKED);
  });

  it("a history row shows its saved sentences above, never inside, its scrolling box", async () => {
    stored.done = [rec("old", { text: OLD, notices: [BLOCKED] })];
    const row = await openRow(renderPanel(), "old");
    const shown = warning(BLOCKED);
    expect(shown).toHaveLength(1);
    expect(row.querySelectorAll("p.text-warning")).toHaveLength(1);
    const box = screen.getByText(OLD).closest(".overflow-y-auto");
    if (!box) throw new Error("no scrolling box");
    expect(box.contains(shown[0])).toBe(false);
    expect(follows(shown[0], box)).toBe(true);
  });

  it.each([
    ["absent", {}],
    ["a string", { notices: BLOCKED }],
    ["a number and a blank", { notices: [1, ""] }],
  ])("a history row whose notices are %s shows none", async (_, extra) => {
    stored.done = [
      rec("old", { text: OLD, ...(extra as Partial<PersistedReview>) }),
    ];
    const row = await openRow(renderPanel(), "old");
    expect(row.querySelectorAll("p.text-warning")).toHaveLength(0);
    expect(warning(BLOCKED)).toEqual([]);
  });
});

describe("the CLI path across in-panel provider switches", () => {
  /** Detection answers by path, so this line shows only while the override
   *  names Claude's binary. */
  const CLAUDE_NOTE = "This Claude binary is the one at /bin/claude.";
  const providerPicker = (label: string) => {
    const trigger = screen
      .getAllByRole("combobox")
      .find((el) => el.textContent?.startsWith(label));
    if (!trigger) throw new Error(`no provider picker showing ${label}`);
    return trigger;
  };
  const lastDetectedPath = () =>
    vi.mocked(detectAgentCli).mock.calls.at(-1)?.[1];

  it("drops the path on a switch away and restores it on the way back", async () => {
    settingsMock.value = {
      ...DEFAULT_SETTINGS,
      reviewAi: {
        ...DEFAULT_SETTINGS.reviewAi,
        provider: "claude-cli",
        model: "",
        cliPath: "/bin/claude",
      },
    };
    detectByPath.set("/bin/claude", { found: true, unsupported: CLAUDE_NOTE });
    const user = renderPanel();
    await screen.findByText(CLAUDE_NOTE);

    await user.click(providerPicker("Claude Code (CLI)"));
    await user.click(
      await screen.findByRole("option", { name: "Codex (CLI)" }),
    );
    await waitFor(() => expect(screen.queryByText(CLAUDE_NOTE)).toBeNull());
    expect(lastDetectedPath()).toBeUndefined();

    await user.click(providerPicker("Codex (CLI)"));
    await user.click(
      await screen.findByRole("option", { name: "Claude Code (CLI)" }),
    );
    expect(await screen.findByText(CLAUDE_NOTE)).toBeInTheDocument();
  });
});

describe("a review on settings that may not be the user's", () => {
  it.each(DOUBTS)("starts no run: %s", async (doubt) => {
    vi.mocked(toast.error).mockClear();
    generate.mockClear();
    settingsMock.value = settingsIn(doubt);
    live.setState({ text: "", seq: undefined });
    const user = renderPanel();
    await user.click(screen.getByRole("button", { name: /^Review/ }));
    await user.click(screen.getByRole("button", { name: /Security/ }));
    expect(vi.mocked(toast.error).mock.calls.map(([text]) => text)).toEqual([
      sentence(doubt),
      sentence(doubt),
    ]);
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("a provider picked for one review while the settings are in doubt", () => {
  const stored = (model: string) =>
    settingsIn(null, {
      reviewAi: { ...DEFAULT_SETTINGS.reviewAi, provider: "ollama", model },
    });
  const model = () => screen.getByRole("combobox", { name: "Model" });
  const sent = () =>
    generate.mock.calls.map(([ai]) => `${ai.provider}/${ai.model}`);
  async function review(user: ReturnType<typeof renderPanel>) {
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: /^Review/ }));
  }

  it.each(DOUBTS)("goes with the doubt: %s", async (doubt) => {
    generate.mockClear();
    settingsMock.value = settingsIn(doubt);
    live.setState({ text: "", seq: undefined });
    const user = renderPanel();
    await user.type(model(), "x");
    expect(screen.getByText(/^Model set for this review only/)).toBeVisible();
    settingsMock.value = stored("llama3");
    user.rerenderWith({});
    expect(screen.queryByText(/^Model set for this review only/)).toBeNull();
    await review(user);
    expect(sent()).toEqual(["ollama/llama3"]);
  });

  it("stays when the user keeps the defaults it began on", async () => {
    generate.mockClear();
    settingsMock.value = settingsIn("unchecked");
    live.setState({ text: "", seq: undefined });
    const user = renderPanel();
    await user.type(model(), "x");
    const picked = (model() as HTMLInputElement).value;
    // Read again: other objects, the keys in another order, one of them spelled out.
    const { reviewAi } = DEFAULT_SETTINGS;
    settingsMock.value = settingsIn(null, {
      reviewAi: Object.fromEntries(
        Object.entries(reviewAi).reverse(),
      ) as typeof reviewAi,
      securityReviewAi: undefined,
    });
    user.rerenderWith({});
    await review(user);
    expect(sent()).toEqual([`${reviewAi.provider}/${picked}`]);
  });

  it.each(DOUBTS)(
    "gives way to a security provider that was stored: %s",
    async (doubt) => {
      generate.mockClear();
      settingsMock.value = settingsIn(doubt);
      live.setState({ text: "", seq: undefined });
      const user = renderPanel();
      await user.type(model(), "x");
      settingsMock.value = settingsIn(null, {
        securityReviewAi: stored("guard").reviewAi,
      });
      user.rerenderWith({});
      await user.keyboard("{Escape}");
      await user.click(screen.getByRole("button", { name: /Security/ }));
      expect(sent()).toEqual(["ollama/guard"]);
    },
  );

  it.each(DOUBTS)(
    "stays when it began on the user's own: %s",
    async (doubt) => {
      generate.mockClear();
      settingsMock.value = stored("llama3");
      live.setState({ text: "", seq: undefined });
      const user = renderPanel();
      await user.type(model(), "x");
      settingsMock.value = settingsIn(doubt);
      user.rerenderWith({});
      await user.type(model(), "y");
      settingsMock.value = stored("llama3");
      user.rerenderWith({});
      await review(user);
      expect(sent()).toEqual(["ollama/llama3xy"]);
    },
  );
});
