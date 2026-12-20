import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import { RepoSwitcher } from "@/features/repository/RepoSwitcher";
import {
  forgeStatus,
  getSecret,
  gitBranchDivergence,
  gitBranches,
  gitBranchRewriteStatus,
  gitDefaultBranch,
  gitRemoteBranches,
  gitRemotes,
  gitStashCount,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import type { Branch, BranchHead } from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// How the header's two names share a compact header's width is layout, which
// jsdom doesn't do; these cases pin the classes that decide it and the
// only-when-clipped tooltip on the repository name.
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useUserWorktrees: () => ({ data: [] }),
}));
vi.mock("@/features/repository/RepoList", () => ({ RepoList: () => null }));
vi.mock("@/features/repository/RepoDialogs", () => ({
  RepoAliasDialog: () => null,
  RemoveRepoDialog: () => null,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitBranchDivergence: vi.fn(),
  gitBranchRewriteStatus: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitStashCount: vi.fn(),
  readRepoBranchRules: vi.fn(),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => `${path}/.git`,
  repoIdentityStrict: (path: string) => Promise.resolve(`${path}/.git`),
}));

const REPO = "C:\\repos\\harborwatchtowers";
const LONG_NAME = "harborwatchtowers";
const LONG_BRANCH = "feature/narrowing";

Element.prototype.scrollIntoView ??= () => undefined;
const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  for (const [k, v] of Object.entries(CLIENT_SIZE)) {
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
  }
});
afterAll(() => {
  for (const k of Object.keys(CLIENT_SIZE)) {
    Reflect.deleteProperty(HTMLElement.prototype, k);
  }
  expect(unmockedCommands).toEqual([]);
});

function headOn(name: string, over: Partial<BranchHead> = {}): BranchHead {
  return {
    name,
    detached: false,
    oid: "abcdef0123456789abcdef0123456789abcdef01",
    upstream: `origin/${name}`,
    ahead: 0,
    behind: 0,
    upstreamGone: false,
    upstreamRemote: "origin",
    upstreamBranch: name,
    pushNameMismatch: false,
    upstreamIsRemoteDefault: null,
    pushRemote: "origin",
    pushBranch: name,
    ...over,
  };
}

function row(name: string): Branch {
  return {
    name,
    isCurrent: true,
    upstream: `origin/${name}`,
    lastCommitDate: "2026-11-01T10:00:00Z",
    archived: false,
    upstreamAhead: 0,
    upstreamBehind: 0,
    upstreamGone: false,
    upstreamRemote: "origin",
    upstreamRemoteRef: `refs/heads/${name}`,
    keepLocal: false,
    upstreamIsRemoteDefault: false,
  };
}

let head: BranchHead;

beforeEach(() => {
  vi.clearAllMocks();
  head = headOn(LONG_BRANCH);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: head,
    entries: [],
  }));
  vi.mocked(gitBranches).mockImplementation(async () =>
    head.detached ? [] : [row(head.name ?? "")],
  );
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranchDivergence).mockResolvedValue([]);
  vi.mocked(gitBranchRewriteStatus).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(getSecret).mockResolvedValue(null);
  // The forge read stays pending: no PR chips, no forge-gated reads.
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(listUserWorktrees).mockResolvedValue([]);
  vi.mocked(listLocalPrs).mockResolvedValue([]);
});

const initialUi = useUiStore.getState();
afterEach(() => {
  useUiStore.setState(initialUi, true);
});

function renderSwitchers() {
  useUiStore.setState({ repoPath: REPO, repoName: LONG_NAME });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(settingsKeys.settings, {
    ...DEFAULT_SETTINGS,
    recentRepos: [
      { path: REPO, name: LONG_NAME, lastOpenedAt: "2026-12-01T00:00:00.000Z" },
    ],
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RepoSwitcher />
      <BranchSwitcher repoPath={REPO} />
    </QueryClientProvider>,
  );
}

describe("the repo switcher in a compact header", () => {
  const trigger = () =>
    document.querySelector("[data-repo-picker-trigger]") as HTMLElement;
  const label = () => screen.getByText(LONG_NAME);

  it("keeps the wide cap and shrinks at weight 1, with no compact cap", () => {
    renderSwitchers();
    const classes = [...trigger().classList];
    expect(classes).toEqual(
      expect.arrayContaining([
        "max-w-56",
        "@max-4xl/repo-header:shrink",
        "@max-4xl/repo-header:min-w-10.5",
      ]),
    );
    expect(
      classes.filter((c) => c.startsWith("@max-4xl/repo-header:max-w-")),
    ).toEqual([]);
    expect(label()).toHaveClass("truncate");
  });

  it("titles the name only while it is clipped", () => {
    renderSwitchers();
    const span = label();
    const size = (scroll: number, client: number) => {
      Object.defineProperty(span, "scrollWidth", {
        configurable: true,
        value: scroll,
      });
      Object.defineProperty(span, "clientWidth", {
        configurable: true,
        value: client,
      });
    };
    size(185, 128);
    fireEvent.mouseEnter(span);
    expect(span).toHaveAttribute("title", LONG_NAME);
    fireEvent.mouseLeave(span);
    size(185, 185);
    fireEvent.mouseEnter(span);
    expect(span).not.toHaveAttribute("title");
  });
});

describe("the branch label's wrapper gives up width first", () => {
  const LONG = [
    "min-w-[calc(9ch+3.125rem)]",
    "shrink-[100000]",
    "@4xl/repo-header:shrink-4",
  ];

  it.each([
    ["a 17-character branch", () => headOn(LONG_BRANCH), /^feature\/narrowing/],
    [
      "a detached HEAD",
      () => headOn("", { detached: true, upstream: null }),
      /^detached @/,
    ],
  ])("%s takes the large weight and the floor", async (_, make, name) => {
    head = make();
    renderSwitchers();
    const button = await screen.findByRole("button", { name });
    const wrapper = button.parentElement as HTMLElement;
    expect(wrapper).toHaveClass(...LONG);
    expect(wrapper).not.toHaveClass("shrink-20");
  });

  it("a 4-character branch never shrinks", async () => {
    head = headOn("main");
    renderSwitchers();
    const button = await screen.findByRole("button", { name: /^main/ });
    const wrapper = button.parentElement as HTMLElement;
    expect(wrapper).toHaveClass("shrink-0");
    for (const c of [...LONG, "shrink-20"]) expect(wrapper).not.toHaveClass(c);
  });
});
