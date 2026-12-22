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
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const worktrees = vi.hoisted(() => ({ list: [] as UserWorktree[] }));

// How the header's two names share a compact header's width is layout, which
// jsdom doesn't do; these cases pin the classes that decide it and the
// only-when-clipped tooltip on the repository name.
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useUserWorktrees: () => ({ data: worktrees.list }),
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
  worktrees.list = [];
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

/** REPO as the linked worktree `folder` of the repository `main`. */
function linkWorktree(main: string, folder: string) {
  const row = (path: string, isMain: boolean): UserWorktree => ({
    path,
    branch: isMain ? "main" : LONG_BRANCH,
    head: "abcdef0123456789abcdef0123456789abcdef01",
    isMain,
    isDetached: false,
    isLocked: false,
    lockReason: "",
    lastActivityMs: null,
  });
  const path = `C:/trees/${folder}`;
  worktrees.list = [row(`C:/repos/${main}`, true), row(path, false)];
  return path;
}

function renderSwitchers({ name = LONG_NAME, path = REPO } = {}) {
  useUiStore.setState({ repoPath: path, repoName: name });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(settingsKeys.settings, {
    ...DEFAULT_SETTINGS,
    recentRepos: [{ path, name, lastOpenedAt: "2026-12-01T00:00:00.000Z" }],
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RepoSwitcher />
      <BranchSwitcher repoPath={path} />
    </QueryClientProvider>,
  );
}

describe("the repo switcher in a compact header", () => {
  const trigger = () =>
    document.querySelector("[data-repo-picker-trigger]") as HTMLElement;
  const label = () => screen.getByText(LONG_NAME);

  const PAD = "@max-5xl/repo-header:px-1.5";
  const SHRINK = "@max-4xl/repo-header:shrink";
  const FLOOR = "@max-5xl/repo-header:min-w-[5.8rem]";
  const OLD_FLOOR = "@max-4xl/repo-header:min-w-10.5";

  it("keeps the wide cap and shrinks at weight 1, with no compact cap", () => {
    renderSwitchers();
    const classes = [...trigger().classList];
    expect(classes).toEqual(
      expect.arrayContaining(["max-w-56", SHRINK, FLOOR, PAD]),
    );
    expect(classes).not.toContain(OLD_FLOOR);
    expect(
      classes.filter((c) => c.startsWith("@max-4xl/repo-header:max-w-")),
    ).toEqual([]);
    expect(label()).toHaveClass("truncate");
  });

  it.each([
    ["3 letters", "abc", null, false],
    ["6 letters", "harbor", null, false],
    ["7 letters", "harbors", null, true],
    ["30 letters", "h".repeat(30), null, true],
    ["a short name over a 7-character worktree", "abc", "feature", false],
    ["a short name over an 8-character worktree", "abc", "features", true],
  ])("%s: the floor never pads (%s, %s)", (_, name, folder, shrinks) => {
    if (folder === null) renderSwitchers({ name });
    else renderSwitchers({ name: folder, path: linkWorktree(name, folder) });
    expect(trigger()).toHaveTextContent(
      folder === null ? name : `${name}worktree ${folder}`,
    );
    const classes = [...trigger().classList];
    expect(classes.includes(FLOOR)).toBe(shrinks);
    expect(classes.includes(SHRINK)).toBe(shrinks);
    expect(classes).toEqual(expect.arrayContaining(["max-w-56", PAD]));
    expect(classes).not.toContain(OLD_FLOOR);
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

  it("caps its popup to the window and lets only the list give way", async () => {
    renderSwitchers();
    fireEvent.click(trigger());
    const popup = await screen.findByRole("dialog");
    expect(popup).toHaveClass(
      "flex",
      "flex-col",
      "w-80",
      "max-h-(--available-height)",
      "**:data-[slot=scroll-area]:flex",
      "**:data-[slot=scroll-area]:flex-col",
      "**:data-[slot=scroll-area-viewport]:min-h-0",
      "**:data-[slot=scroll-area-viewport]:flex-1",
    );
    const footer = screen.getByRole("button", {
      name: "Open repository…",
    }).parentElement;
    expect(footer?.parentElement).toBe(popup);
    expect(footer).toHaveClass("shrink-0", "border-t");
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
