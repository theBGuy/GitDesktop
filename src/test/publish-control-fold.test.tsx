import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { publishingHold } from "@/features/repository/PublishPendingBanner";
import {
  type PublishProvider,
  PublishRepoControl,
} from "@/features/repository/PublishRepoControl";
import { RepoHeader } from "@/features/repository/RepoHeader";
import { SyncControls } from "@/features/repository/SyncControls";
import {
  forgeDetectForkPrForBranch,
  forgePublishTargets,
  forgeStatus,
  gitBranches,
  gitBranchRewriteStatus,
  gitFetch,
  gitRemoteBranches,
  gitRemotePushUrl,
  gitRemotes,
  gitRemoteUrl,
  gitStatus,
} from "@/lib/git/api";
import { usePublishRepo } from "@/lib/git/queries";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import type { BranchHead, ForgeStatus } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The header's Publish arm folds to its icon by a container class the header
// host supplies; jsdom loads no stylesheet, so these cases assert the class and
// the explicit name, never what a name query would compute from hidden text.
const FOLD = "@max-3xl/repo-header:hidden";
const SIGN_IN =
  "Sign in with the GitHub CLI (gh auth login), GitLab CLI (glab auth login), or connect a Bitbucket account to publish";

// The publish callee is reached only through its spy: publish-hold-routes lets
// no file but its one hook import it by name.
const publishSpy = vi.hoisted(() => vi.fn());
const dialog = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock("@/features/repository/PublishDialog", () => ({
  PublishDialog: (p: { open: boolean; provider: string }) => {
    if (p.open) dialog.opened.push(p.provider);
    return p.open ? <div data-testid="publish-dialog">{p.provider}</div> : null;
  },
}));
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
  forgePublishTargets: vi.fn(),
  forgePublishRepo: publishSpy,
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => `${path}/.git`,
  repoIdentityStrict: (path: string) => Promise.resolve(`${path}/.git`),
}));

// The header's other children read stores and commands this file doesn't
// serve; stubbed, the header around SyncControls is the real one.
vi.mock("@/features/repository/RepoSwitcher", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/RepoSwitcher")
  >()),
  RepoSwitcher: () => null,
}));
vi.mock("@/features/repository/RepositoryMenu", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/RepositoryMenu")
  >()),
  RepositoryMenu: () => null,
}));
vi.mock("@/features/repository/BranchSwitcher", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/BranchSwitcher")
  >()),
  BranchSwitcher: () => null,
}));
vi.mock("@/features/actions/BranchCiBadge", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/actions/BranchCiBadge")
  >()),
  BranchCiBadge: () => null,
}));
vi.mock("@/features/actions/BranchJiraBadge", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/actions/BranchJiraBadge")
  >()),
  BranchJiraBadge: () => null,
}));
vi.mock("@/features/activity/ActivityDock", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/activity/ActivityDock")
  >()),
  ActivityDock: () => null,
}));
vi.mock("@/features/updates/useUpdateCheck", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/updates/useUpdateCheck")
  >()),
  useUpdateCheck: () => ({ data: undefined }),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

const REPO = "C:/repos/fold";

const HEAD: BranchHead = {
  name: "main",
  detached: false,
  oid: "abcdef0123456789abcdef0123456789abcdef01",
  upstream: null,
  ahead: 0,
  behind: 0,
  upstreamGone: false,
  upstreamRemote: null,
  upstreamBranch: null,
  pushNameMismatch: false,
  upstreamIsRemoteDefault: false,
  pushRemote: null,
  pushBranch: null,
};

/** A repository with no hosted remote; `cli` is whether gh is signed in. */
const forge = (cli: boolean) =>
  ({
    provider: null,
    installed: cli,
    authenticated: cli,
    repo: null,
    host: null,
    login: null,
    capabilities: {},
    implemented: {},
  }) as unknown as ForgeStatus;

type Targets = { github: boolean; gitlab: boolean; bitbucket: boolean };
const ONE: Targets = { github: true, gitlab: false, bitbucket: false };
const THREE: Targets = { github: true, gitlab: true, bitbucket: true };
const NONE: Targets = { github: false, gitlab: false, bitbucket: false };

beforeEach(() => {
  vi.clearAllMocks();
  dialog.opened = [];
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(gitStatus).mockResolvedValue({ branch: HEAD, entries: [] });
  vi.mocked(gitBranches).mockResolvedValue([]);
  // No `origin`: SyncControls renders its Publish arm.
  vi.mocked(gitRemotes).mockResolvedValue([]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitBranchRewriteStatus).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(gitFetch).mockResolvedValue(undefined);
  vi.mocked(gitRemoteUrl).mockResolvedValue("");
  vi.mocked(gitRemotePushUrl).mockResolvedValue("");
  vi.mocked(forgeDetectForkPrForBranch).mockResolvedValue(null);
  publishSpy.mockImplementation(() => new Promise(() => undefined));
  useUiStore.setState({ repoPath: REPO, repoName: "fold" });
});

function setProviders(targets: Targets) {
  vi.mocked(forgeStatus).mockResolvedValue(forge(targets.github));
  vi.mocked(forgePublishTargets).mockResolvedValue(targets);
}

/** Starts a publish of REPO through the publish hook, outside the control. */
function PublishHarness() {
  const publish = usePublishRepo(REPO);
  return (
    <button
      type="button"
      onClick={() =>
        void publish.mutateAsync({
          provider: "github",
          name: "fold",
          isPrivate: true,
          description: "",
          homepage: "",
          topics: [],
        })
      }
    >
      start publish
    </button>
  );
}

function renderHeader() {
  const user = userEvent.setup();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <SyncControls repoPath={REPO} />
      <PublishHarness />
    </QueryClientProvider>,
  );
  return { user, queryClient };
}

/** The Publish trigger, once the identity and both provider probes settled. */
async function settledTrigger(name: RegExp = /^Publish/) {
  await waitFor(() => expect(forgePublishTargets).toHaveBeenCalled());
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name }),
    ).not.toHaveAccessibleDescription(/Checking/),
  );
  return screen.getByRole("button", { name });
}

const labelSpan = (button: HTMLElement) =>
  [...button.querySelectorAll("span")].find((s) =>
    /^Publish(ing)?/.test(s.textContent ?? ""),
  ) as HTMLElement;

describe("the header's Publish control folds to its icon", () => {
  it("one provider: names itself, keeps its hint, folds the label and the placeholder caret", async () => {
    setProviders(ONE);
    renderHeader();
    const button = await settledTrigger();
    await waitFor(() =>
      expect(button).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(button).toHaveAttribute("aria-label", "Publish repository…");
    expect(button).toHaveAttribute(
      "title",
      "Create a GitHub repository and push this one",
    );
    expect(labelSpan(button)).toHaveClass(FOLD);
    const icons = button.querySelectorAll("svg");
    const lead = icons[0];
    const caret = icons[icons.length - 1];
    expect(lead.getAttribute("class") ?? "").not.toContain(FOLD);
    expect(caret).toHaveClass("invisible");
    expect(caret).toHaveClass(FOLD);
  });

  it("folds under the container the repository header declares", async () => {
    setProviders(ONE);
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <RepoHeader repoPath={REPO} />
      </QueryClientProvider>,
    );
    const button = await settledTrigger();
    expect(labelSpan(button)).toHaveClass(FOLD);
    expect(button.closest('[class~="@container/repo-header"]')?.tagName).toBe(
      "HEADER",
    );
  });

  it("two or more providers: a named, titled menu trigger whose menu keeps its width", async () => {
    setProviders(THREE);
    const { user } = renderHeader();
    const trigger = await waitFor(() => {
      const t = screen.getByRole("button", { name: /^Publish/ });
      expect(t).toHaveAttribute("aria-haspopup", "menu");
      expect(t).not.toHaveAttribute("aria-disabled", "true");
      return t;
    });
    expect(trigger).toHaveAttribute("aria-label", "Publish repository…");
    expect(trigger).toHaveAttribute("title", "Publish repository…");
    expect(labelSpan(trigger)).toHaveClass(FOLD);
    // The real caret is the trailing icon; it never folds away.
    const caret = trigger.querySelector('svg[data-icon="inline-end"]');
    expect(caret).not.toBeNull();
    expect(caret?.getAttribute("class") ?? "").not.toContain(FOLD);
    expect(caret?.getAttribute("class") ?? "").not.toContain("invisible");

    for (const key of ["{Enter}", " ", "{ArrowDown}"]) {
      trigger.blur();
      await user.tab();
      expect(trigger).toHaveFocus();
      await user.keyboard(key);
      const menu = await screen.findByRole("menu");
      expect(menu).toHaveClass("min-w-48");
      expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual(
        ["Publish to GitHub…", "Publish to GitLab…", "Publish to Bitbucket…"],
      );
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBe(null));
      await waitFor(() => expect(trigger).toHaveFocus());
    }

    await user.click(trigger);
    await user.click(
      await screen.findByRole("menuitem", { name: "Publish to GitLab…" }),
    );
    expect(await screen.findByTestId("publish-dialog")).toHaveTextContent(
      "gitlab",
    );
  });

  it("no provider: held with the sign-in reason, named, no title of its own", async () => {
    setProviders(NONE);
    const { user } = renderHeader();
    const button = await settledTrigger();
    await waitFor(() => expect(button).toHaveAccessibleDescription(SIGN_IN));
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("aria-label", "Publish repository…");
    expect(button).not.toHaveAttribute("title");
    expect(button.parentElement).toHaveAttribute("title", SIGN_IN);
    await user.tab();
    expect(button).toHaveFocus();
    await user.click(button);
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("publish-dialog")).toBe(null);
    expect(dialog.opened).toEqual([]);
  });

  it.each([
    ["one provider", ONE],
    ["two or more providers", THREE],
  ])(
    "a publish in flight (%s): named Publishing…, held by the publish, still folding",
    async (_, targets) => {
      setProviders(targets);
      const { user, queryClient } = renderHeader();
      await waitFor(() =>
        expect(
          queryClient.getQueryData(repoIdentityQueryOptions(REPO).queryKey),
        ).toBeDefined(),
      );
      await waitFor(() => expect(forgePublishTargets).toHaveBeenCalled());
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "start publish" }));
      });
      await waitFor(() => expect(publishSpy).toHaveBeenCalled());
      const hold = publishingHold({
        provider: "github",
        name: "fold",
        branch: null,
      });
      const button = await waitFor(() => {
        const b = screen.getByRole("button", { name: "Publishing…" });
        expect(b).toHaveAccessibleDescription(hold);
        return b;
      });
      expect(button).toHaveAttribute("aria-label", "Publishing…");
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).not.toHaveAttribute("title");
      expect(labelSpan(button)).toHaveTextContent("Publishing…");
      expect(labelSpan(button)).toHaveClass(FOLD);
      // Folded, the spinner stands in for the hidden label.
      const spinner = button.querySelector('svg[data-icon="inline-start"]');
      expect(spinner).toHaveClass("animate-spin");
      expect(spinner?.getAttribute("class") ?? "").not.toContain(FOLD);
      // Held, it stays a tab stop, so keyboard users reach the reason.
      (document.activeElement as HTMLElement | null)?.blur();
      await user.tab();
      expect(button).toHaveFocus();
    },
  );
});

describe("the sync words follow the header's own width", () => {
  const WORDS = "@min-[50rem]/repo-header:inline";
  const PAD = "@max-[50rem]/repo-header:pr-1.5";

  /** A tracked branch with commits both ways, or one tracking another name. */
  function setRemote(over: Partial<BranchHead>) {
    setProviders(ONE);
    vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
    vi.mocked(gitStatus).mockResolvedValue({
      branch: {
        ...HEAD,
        upstream: "origin/main",
        upstreamRemote: "origin",
        upstreamBranch: "main",
        pushRemote: "origin",
        pushBranch: "main",
        ...over,
      },
      entries: [],
    });
  }

  function expectWordFolds(button: HTMLElement, word: string) {
    const span = [...button.querySelectorAll("span")].find(
      (s) => s.textContent === word,
    );
    expect(span).toHaveClass("hidden", WORDS);
    expect(button).toHaveClass(PAD);
    const group = button.closest('[role="group"]') as HTMLElement;
    const viewportTokens = [group, ...group.querySelectorAll("*")]
      .flatMap((el) => [...el.classList])
      .filter((c) => /^(max-)?md:/.test(c));
    expect(viewportTokens).toEqual([]);
  }

  it("Fetch, Pull and Push show their words from 50rem of header", async () => {
    setRemote({ ahead: 2 });
    renderHeader();
    const push = await screen.findByRole("button", { name: /^Push.*2 commit/ });
    expectWordFolds(screen.getByRole("button", { name: "Fetch" }), "Fetch");
    expectWordFolds(
      screen.getByRole("button", { name: /^Pull(?! options)/ }),
      "Pull",
    );
    expectWordFolds(push, "Push");
    expect(push).not.toHaveAttribute("aria-haspopup");
  });

  it("the push-destination menu's Push does the same", async () => {
    setRemote({
      ahead: 2,
      upstream: "origin/old",
      upstreamBranch: "old",
      pushNameMismatch: true,
    });
    renderHeader();
    const push = await waitFor(() => {
      const b = screen.getByRole("button", { name: /^Push/ });
      expect(b).toHaveAttribute("aria-haspopup", "menu");
      return b;
    });
    expectWordFolds(push, "Push");
  });
});

describe("the empty-state host keeps its label", () => {
  const providers = (n: number): PublishProvider[] =>
    (
      [
        { id: "github", label: "GitHub" },
        { id: "gitlab", label: "GitLab" },
      ] as const
    ).slice(0, n);

  function renderBare(n: number) {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // The props ForgeNotReady passes, and nothing else.
    render(
      <QueryClientProvider client={queryClient}>
        <PublishRepoControl
          repoPath={REPO}
          providers={providers(n)}
          disabledTitle={SIGN_IN}
        />
      </QueryClientProvider>,
    );
    return { user };
  }

  it("one provider: a plain labelled button", async () => {
    renderBare(1);
    const button = await waitFor(() => {
      const b = screen.getByRole("button", { name: /^Publish/ });
      expect(b).not.toHaveAttribute("aria-disabled", "true");
      return b;
    });
    expect(button).not.toHaveAttribute("aria-label");
    expect(labelSpan(button).getAttribute("class")).toBe(null);
  });

  it("two providers: no title, no name override, no menu width floor", async () => {
    const { user } = renderBare(2);
    const trigger = await waitFor(() => {
      const t = screen.getByRole("button", { name: /^Publish/ });
      expect(t).not.toHaveAttribute("aria-disabled", "true");
      return t;
    });
    expect(trigger).not.toHaveAttribute("aria-label");
    expect(trigger).not.toHaveAttribute("title");
    expect(labelSpan(trigger).getAttribute("class")).toBe(null);
    await user.click(trigger);
    expect(await screen.findByRole("menu")).not.toHaveClass("min-w-48");
  });
});
