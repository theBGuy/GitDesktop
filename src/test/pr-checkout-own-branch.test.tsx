import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemotePrView } from "@/features/pulls/RemotePrView";
import {
  forgePrView,
  forgeStatus,
  gitBranches,
  gitPrCheckoutPlan,
  gitRemotes,
  gitStatus,
  nativePrCheckout,
} from "@/lib/git/api";
import { CHECKING_BRANCH_REASON } from "@/lib/git/checkout-route";
import { repoKeys } from "@/lib/git/queries";
import type {
  Branch,
  ForgeStatus,
  PrCheckoutPlan,
  PrDetails,
  RepoStatus,
} from "@/lib/git/types";
import { getAvailableSnapshot } from "@/lib/hotkeys/handler-registry";
import { lensKey } from "@/lib/repo-lens/queries";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { listSessions, openSentence } from "./branch-sessions";
import { summary } from "./fixtures/agent/summaries";

// The header shows "Checked out" or Checkout by the engine's checkout plan alone, over
// the real status and lens reads.

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(async (cmd: string) => {
    throw new Error(`unanswered read: ${cmd}`);
  }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/pulls/review-drafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/review-drafts")>()),
  useReviewDrafts: () => ({ data: undefined }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgePrView: vi.fn(),
  gitStatus: vi.fn(),
  gitRemotes: vi.fn(),
  gitPrCheckoutPlan: vi.fn(),
  gitRemoteUrl: vi.fn(async () => "https://github.com/me/repo.git"),
  gitDefaultBranch: vi.fn(async () => "main"),
  gitBranches: vi.fn(async () => []),
  nativePrCheckout: vi.fn(),
  getSecret: vi.fn(async () => null),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
  repoIdentityUnmemoized: async (p: string) => p,
}));
vi.mock("@/features/pulls/useGeneratePrDescription", () => ({
  useGeneratePrDescription: () => ({
    generate: vi.fn(),
    generateFromDiff: vi.fn(),
    cancel: vi.fn(),
    generating: false,
    pickingLabels: false,
  }),
}));
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(async () => null),
}));

const REPO = "C:/repo";
const ALL_ON = new Proxy({}, { get: () => true });
const GITHUB = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "me/repo",
  host: "github.com",
  login: "me",
  capabilities: {},
  implemented: ALL_ON,
} as unknown as ForgeStatus;

function pr(over: Partial<PrDetails> = {}): PrDetails {
  return {
    id: "PR_7",
    number: 7,
    title: "Alice's change",
    body: "",
    author: "alice",
    authorAvatarUrl: "",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feat",
    crossRepository: true,
    headRepositoryOwner: "alice",
    additions: 1,
    deletions: 1,
    url: "https://github.com/me/repo/pull/7",
    commits: [],
    files: [],
    reviews: [],
    comments: [],
    checks: [],
    checksUnknown: false,
    checksTruncated: false,
    commentsUnknown: false,
    commentsTruncated: false,
    commitsUnknown: false,
    commitsTruncated: false,
    headSha: "0123456789abcdef0123456789abcdef01234567",
    filesUnknown: false,
    filesTruncated: false,
    reviewersUnknown: false,
    labels: [],
    assignees: [],
    reviewers: [],
    completedReviewers: [],
    mergeCommitAllowed: null,
    squashMergeAllowed: null,
    rebaseMergeAllowed: null,
    stackMembers: [],
    stackUnknown: false,
    membersUnknown: false,
    ...over,
  } as unknown as PrDetails;
}

const status = (name: string, upstream: string | null = null) =>
  ({
    branch: { name, detached: false, oid: null, upstream },
    entries: [],
  }) as unknown as RepoStatus;
const plan = (over: Partial<PrCheckoutPlan> = {}): PrCheckoutPlan => ({
  current: "feat",
  landsOn: "alice/feat",
  checkedOut: false,
  currentIsNamedLikeIt: true,
  worktreeBranch: "alice/feat",
  ...over,
});
const CHECKED_OUT = plan({ current: "alice/feat", checkedOut: true });

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const clients: QueryClient[] = [];
function mount(lens: "origin" | "upstream" = "origin") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(lensKey(REPO), lens);
  const ui = (number: number) => (
    <QueryClientProvider client={client}>
      <RemotePrView repoPath={REPO} number={number} />
    </QueryClientProvider>
  );
  const view = render(ui(7));
  const show = (number: number) => {
    act(() =>
      useUiStore.setState({
        selectedPr: { kind: "remote", id: String(number) },
      }),
    );
    view.rerender(ui(number));
  };
  return { client, show };
}
/** What a commit, a checkout or a push does to the status and its children. */
const refresh = (client: QueryClient) =>
  act(async () => {
    void client.invalidateQueries({ queryKey: repoKeys.status(REPO) });
  });

const chip = (branch: string) =>
  screen.findByRole("img", {
    name: `Checked out — ${branch} is the current branch`,
  });
const checkoutButton = () => screen.getByRole("button", { name: "Checkout" });
/** The button while its own checkout runs: the spinner is part of its name. */
const runningCheckout = () =>
  screen.getByRole("button", { name: /^Loading ?Checkout$/ });
const caret = () =>
  screen.getByRole("button", { name: "Checkout options for #7" });
const loaded = () => screen.findByRole("heading", { name: /Alice's change/ });
/** The loaded header's press-ready Checkout; the loading frame's is held. */
async function liveCheckout() {
  await loaded();
  await waitFor(() =>
    expect(checkoutButton()).not.toHaveAttribute("aria-disabled", "true"),
  );
  return checkoutButton();
}
async function heldForThePlan() {
  await loaded();
  await waitFor(() =>
    expect(checkoutButton()).toHaveAccessibleDescription(
      CHECKING_BRANCH_REASON,
    ),
  );
  expect(checkoutButton()).toHaveAttribute("aria-disabled", "true");
  expect(screen.queryByText("Checked out")).toBeNull();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
  vi.mocked(forgePrView).mockImplementation(async () => pr());
  vi.mocked(gitStatus).mockResolvedValue(status("feat", "origin/feat"));
  vi.mocked(gitPrCheckoutPlan).mockResolvedValue(plan());
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(gitBranches).mockResolvedValue([]);
  vi.mocked(nativePrCheckout).mockResolvedValue("alice/feat");
  useUiStore.setState({
    repoPath: REPO,
    repoTab: "pulls",
    selectedPr: { kind: "remote", id: "7" },
  });
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
});

describe("the pull request header's checkout state", () => {
  it("offers Checkout where the plan says so, names the branch, and follows it there", async () => {
    const success = vi.spyOn(toast, "success");
    const user = userEvent.setup();
    mount();
    const button = await liveCheckout();
    expect(screen.queryByText("Checked out")).toBeNull();
    expect(button).toHaveAttribute("title", "Check out alice/feat locally");
    // The checkout moves the tree to the branch it answers with.
    vi.mocked(nativePrCheckout).mockImplementation(async () => {
      vi.mocked(gitStatus).mockResolvedValue(status("alice/feat"));
      vi.mocked(gitPrCheckoutPlan).mockResolvedValue(CHECKED_OUT);
      return "alice/feat";
    });
    await user.click(button);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith("Checked out alice/feat"),
    );
    expect(nativePrCheckout).toHaveBeenCalledTimes(1);
    expect(nativePrCheckout).toHaveBeenCalledWith(REPO, 7, "origin");
    await chip("alice/feat");
    expect(screen.queryByRole("button", { name: "Checkout" })).toBeNull();
  });

  describe("onto an agent session's branch", () => {
    const row = (name: string, session: string) =>
      ({ name, session }) as Branch;
    const palette = () => getAvailableSnapshot().has("pr-checkout-worktree");

    it("holds both halves and the palette while the session is open, and frees them once it is kept", async () => {
      vi.mocked(gitBranches).mockResolvedValue([row("alice/feat", "s1")]);
      listSessions([summary("s1", { title: "Fix the login" })]);
      const waiting = deferred<PrCheckoutPlan>();
      vi.mocked(gitPrCheckoutPlan).mockReturnValue(waiting.promise);
      const user = userEvent.setup();
      mount();
      await heldForThePlan();
      await act(async () => waiting.resolve(plan()));
      const sentence = openSentence("alice/feat", "Fix the login");
      await waitFor(() =>
        expect(checkoutButton()).toHaveAccessibleDescription(sentence),
      );
      expect(checkoutButton()).toHaveAttribute("aria-disabled", "true");
      expect(caret()).toHaveAttribute("aria-disabled", "true");
      expect(caret()).toHaveAccessibleDescription(sentence);
      expect(palette()).toBe(false);
      await user.click(checkoutButton());
      expect(nativePrCheckout).not.toHaveBeenCalled();
      listSessions([summary("s1", { kept: true })]);
      await liveCheckout();
      expect(caret()).not.toHaveAttribute("aria-disabled", "true");
      expect(palette()).toBe(true);
    });

    it.each<[string, string, string]>([
      ["a mark the list doesn't hold", "alice/feat", "s2"],
      ["an open session on another branch", "feat", "s1"],
    ])("%s holds nothing", async (_name, name, mark) => {
      vi.mocked(gitBranches).mockResolvedValue([row(name, mark)]);
      listSessions([summary("s1")]);
      mount();
      await liveCheckout();
      expect(caret()).not.toHaveAttribute("aria-disabled", "true");
    });
  });

  it("holds Checkout until the status has read the branch it moved to", async () => {
    const success = vi.spyOn(toast, "success");
    const user = userEvent.setup();
    mount();
    const button = await liveCheckout();
    const landed = deferred<string>();
    vi.mocked(nativePrCheckout).mockReturnValue(landed.promise);
    await user.click(button);
    await waitFor(runningCheckout);
    // Every state the header passes through, not only the last one.
    const offered: number[] = [];
    const seen = new MutationObserver(() =>
      offered.push(
        screen
          .queryAllByRole("button", { name: "Checkout" })
          .filter((b) => b.getAttribute("aria-disabled") !== "true").length,
      ),
    );
    seen.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
    });
    const moved = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockReturnValue(moved.promise);
    vi.mocked(gitPrCheckoutPlan).mockReturnValue(
      moved.promise.then(() => CHECKED_OUT),
    );
    const read = vi.mocked(gitStatus).mock.calls.length;
    await act(async () => landed.resolve("alice/feat"));
    await waitFor(() =>
      expect(vi.mocked(gitStatus).mock.calls.length).toBeGreaterThan(read),
    );
    // Time for a finished write to reach the header.
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(offered.filter((n) => n > 0)).toEqual([]);
    expect(runningCheckout()).toHaveAttribute("aria-disabled", "true");
    expect(runningCheckout()).toHaveAccessibleDescription("Checking out…");
    expect(success).not.toHaveBeenCalled();
    await act(async () => moved.resolve(status("alice/feat")));
    await chip("alice/feat");
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith("Checked out alice/feat"),
    );
    seen.disconnect();
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.filter((n) => n > 0)).toEqual([]);
  });

  it("reports the checkout as done when the status can't be read after it", async () => {
    const success = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    const user = userEvent.setup();
    mount();
    const button = await liveCheckout();
    const read = vi.mocked(gitStatus).mock.calls.length;
    vi.mocked(gitStatus).mockRejectedValue(new Error("no status"));
    await user.click(button);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith("Checked out alice/feat"),
    );
    expect(vi.mocked(gitStatus).mock.calls.length).toBeGreaterThan(read);
    await liveCheckout();
    expect(error).not.toHaveBeenCalled();
  });

  it("asks once, with what the details name, and shows the chip the plan claims", async () => {
    vi.mocked(gitStatus).mockResolvedValue(status("alice/feat"));
    vi.mocked(gitPrCheckoutPlan).mockResolvedValue(CHECKED_OUT);
    mount();
    await chip("alice/feat");
    expect(gitPrCheckoutPlan).toHaveBeenCalledExactlyOnceWith(
      REPO,
      7,
      "origin",
      {
        headRefName: "feat",
        crossRepository: true,
        headRepositoryOwner: "alice",
        headRepository: null,
        originRepository: null,
      },
    );
  });

  it("asks again when the details give the head's repository another name", async () => {
    vi.mocked(forgePrView).mockImplementation(async () =>
      pr({ headRepository: "alice/repo" }),
    );
    const { client } = mount();
    await liveCheckout();
    const named = () =>
      vi
        .mocked(gitPrCheckoutPlan)
        .mock.calls.map(([, , , head]) => head.headRepository);
    expect(named()).toEqual(["alice/repo"]);
    vi.mocked(forgePrView).mockImplementation(async () =>
      pr({ headRepository: "alice/renamed" }),
    );
    await act(async () => {
      void client.invalidateQueries({
        predicate: ({ queryKey }) => !queryKey.includes("status"),
      });
    });
    await waitFor(() =>
      expect(named()).toEqual(["alice/repo", "alice/renamed"]),
    );
  });

  it("holds Checkout with a reason until the plan answers", async () => {
    const answer = deferred<PrCheckoutPlan>();
    vi.mocked(gitStatus).mockResolvedValue(status("alice/feat"));
    vi.mocked(gitPrCheckoutPlan).mockReturnValue(answer.promise);
    mount();
    await heldForThePlan();
    // The caret too: its popover looks for the branch's worktree as it opens.
    expect(caret()).toHaveAccessibleDescription(CHECKING_BRANCH_REASON);
    expect(caret()).toHaveAttribute("aria-disabled", "true");
    await act(async () => answer.resolve(CHECKED_OUT));
    await chip("alice/feat");
    expect(caret()).not.toHaveAttribute("aria-disabled", "true");
  });

  it("offers Checkout by number when the plan can't be read", async () => {
    vi.mocked(gitPrCheckoutPlan).mockRejectedValue(new Error("no plan"));
    mount();
    const button = await liveCheckout();
    expect(button).toHaveAttribute("title", "Check out PR #7 locally");
    expect(caret()).not.toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText("Checked out")).toBeNull();
  });

  it("offers Checkout when the status can't be read either", async () => {
    vi.mocked(gitStatus).mockRejectedValue(new Error("no status"));
    mount();
    await liveCheckout();
    expect(gitPrCheckoutPlan).not.toHaveBeenCalled();
  });

  it("asks again on a branch switch, and never shows the old branch's answer", async () => {
    vi.mocked(gitStatus).mockResolvedValue(status("alice/feat"));
    vi.mocked(gitPrCheckoutPlan).mockResolvedValue(CHECKED_OUT);
    const { client } = mount();
    await chip("alice/feat");
    const answer = deferred<PrCheckoutPlan>();
    vi.mocked(gitPrCheckoutPlan).mockReturnValue(answer.promise);
    vi.mocked(gitStatus).mockResolvedValue(status("feat", "origin/feat"));
    // The status alone, as its poll reads it after a switch outside the app.
    await act(async () => {
      void client.invalidateQueries({
        queryKey: repoKeys.status(REPO),
        exact: true,
      });
    });
    await heldForThePlan();
    expect(gitPrCheckoutPlan).toHaveBeenCalledTimes(2);
    await act(async () => answer.resolve(plan()));
    await liveCheckout();
    expect(screen.queryByText("Checked out")).toBeNull();
  });

  it("keeps the last answer through a refresh and an upstream change", async () => {
    vi.mocked(gitStatus).mockResolvedValue(status("alice/feat"));
    vi.mocked(gitPrCheckoutPlan).mockResolvedValue(CHECKED_OUT);
    const { client } = mount();
    await chip("alice/feat");
    // Every state the header passes through, not only the last one.
    const offered: number[] = [];
    const seen = new MutationObserver(() =>
      offered.push(
        screen.queryAllByRole("button", { name: "Checkout" }).length,
      ),
    );
    seen.observe(document.body, { childList: true, subtree: true });
    const asked = vi.mocked(gitPrCheckoutPlan).mock.calls.length;
    const answer = deferred<PrCheckoutPlan>();
    vi.mocked(gitPrCheckoutPlan).mockReturnValue(answer.promise);
    vi.mocked(gitStatus).mockResolvedValue(
      status("alice/feat", "fork/alice/feat"),
    );
    await refresh(client);
    await waitFor(() =>
      expect(vi.mocked(gitPrCheckoutPlan).mock.calls.length).toBeGreaterThan(
        asked + 1,
      ),
    );
    await chip("alice/feat");
    await act(async () => answer.resolve(CHECKED_OUT));
    await chip("alice/feat");
    seen.disconnect();
    expect(offered.filter((n) => n > 0)).toEqual([]);
  });

  it("takes no plan that names another branch than the status, and asks until they agree", async () => {
    // HEAD was elsewhere for the plan's read, and is back.
    vi.mocked(gitPrCheckoutPlan)
      .mockResolvedValueOnce(CHECKED_OUT)
      .mockResolvedValue(plan());
    mount();
    await heldForThePlan();
    await waitFor(
      () =>
        expect(checkoutButton()).not.toHaveAttribute("aria-disabled", "true"),
      { timeout: 3000 },
    );
  });

  it("stops asking after five more tries, and offers Checkout by number", async () => {
    vi.mocked(gitPrCheckoutPlan).mockResolvedValue(CHECKED_OUT);
    const { client } = mount();
    await heldForThePlan();
    await waitFor(
      () =>
        expect(checkoutButton()).not.toHaveAttribute("aria-disabled", "true"),
      { timeout: 10_000 },
    );
    expect(gitPrCheckoutPlan).toHaveBeenCalledTimes(6);
    expect(checkoutButton()).toHaveAttribute(
      "title",
      "Check out PR #7 locally",
    );
    await act(() => new Promise((r) => setTimeout(r, 1300)));
    expect(gitPrCheckoutPlan).toHaveBeenCalledTimes(6);
    // The next commit, checkout or push asks once more, and its answer counts.
    vi.mocked(gitPrCheckoutPlan).mockResolvedValue(plan());
    await refresh(client);
    await waitFor(() =>
      expect(checkoutButton()).toHaveAttribute(
        "title",
        "Check out alice/feat locally",
      ),
    );
  }, 20_000);

  it("stops at once when the status it disagrees with can't be read", async () => {
    vi.mocked(gitPrCheckoutPlan).mockResolvedValue(CHECKED_OUT);
    const { client } = mount();
    await heldForThePlan();
    vi.mocked(gitStatus).mockRejectedValue(new Error("no status"));
    await act(async () => {
      void client.invalidateQueries({
        queryKey: repoKeys.status(REPO),
        exact: true,
      });
    });
    await liveCheckout();
    const asked = vi.mocked(gitPrCheckoutPlan).mock.calls.length;
    expect(asked).toBeLessThan(6);
    await act(() => new Promise((r) => setTimeout(r, 1300)));
    expect(gitPrCheckoutPlan).toHaveBeenCalledTimes(asked);
  }, 20_000);

  it("claims nothing in the loading frame before the details name the pull request", async () => {
    const details = deferred<PrDetails>();
    vi.mocked(forgePrView).mockReturnValue(details.promise);
    vi.mocked(gitStatus).mockResolvedValue(status("feat"));
    vi.mocked(gitPrCheckoutPlan).mockResolvedValue(
      plan({ landsOn: "feat", checkedOut: true }),
    );
    mount();
    await screen.findByRole("button", { name: "Checkout" });
    await waitFor(() => expect(gitStatus).toHaveBeenCalled());
    expect(screen.queryByText("Checked out")).toBeNull();
    expect(gitPrCheckoutPlan).not.toHaveBeenCalled();
    await act(async () => details.resolve(pr()));
    await chip("feat");
  });

  it("never lends one pull request's answer to the next one's loading frame", async () => {
    vi.mocked(gitStatus).mockResolvedValue(status("alice/feat"));
    vi.mocked(gitPrCheckoutPlan).mockResolvedValue(CHECKED_OUT);
    const { show } = mount();
    await chip("alice/feat");
    vi.mocked(forgePrView).mockReturnValue(new Promise(() => undefined));
    show(8);
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: /Alice's change/ }),
      ).toBeNull(),
    );
    expect(checkoutButton()).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText("Checked out")).toBeNull();
  });

  it("under Upstream passes the lens and the name the forge gives origin", async () => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    vi.mocked(forgePrView).mockImplementation(async () =>
      pr({ crossRepository: false, headRepositoryOwner: "base" }),
    );
    vi.mocked(nativePrCheckout).mockResolvedValue("base/feat");
    const user = userEvent.setup();
    mount("upstream");
    await user.click(await liveCheckout());
    await waitFor(() =>
      expect(nativePrCheckout).toHaveBeenCalledWith(REPO, 7, "upstream"),
    );
    const upstreams = vi
      .mocked(gitPrCheckoutPlan)
      .mock.calls.filter(([, , lens]) => lens === "upstream");
    expect(upstreams.length).toBeGreaterThan(0);
    for (const call of upstreams)
      expect(call).toEqual([
        REPO,
        7,
        "upstream",
        {
          headRefName: "feat",
          crossRepository: false,
          headRepositoryOwner: "base",
          headRepository: null,
          originRepository: "me/repo",
        },
      ]);
  });
});
