import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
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
import { repoKeys } from "@/lib/git/queries";
import type { Branch, BranchHead } from "@/lib/git/types";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const worktrees = vi.hoisted(() => ({ list: [] as UserWorktree[] }));

// How the header's names share a compact header's width is layout, which jsdom
// doesn't do and which is measured in real browsers instead; these cases pin
// the classes and structure that decide it, the same for every name, and the
// only-when-clipped tooltips.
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
  gitOpState: vi.fn(() => new Promise(() => undefined)),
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
const NAMES: [string, string][] = [
  ["3 letters", "abc"],
  ["30 letters", "h".repeat(30)],
  ["a CJK name", "港口监视塔楼"],
  ["a Tamil name", "திட்டப்பணி"],
];

Element.prototype.scrollIntoView ??= () => undefined;
// An accessible name puts a space between boxes that aren't inline, and jsdom
// has none of the app's CSS to say which are.
const DISPLAYS = document.createElement("style");
DISPLAYS.textContent =
  ".flex{display:flex}.inline-flex{display:inline-flex}.grid{display:grid}";
const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  document.head.append(DISPLAYS);
  for (const [k, v] of Object.entries(CLIENT_SIZE)) {
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
  }
});
afterAll(() => {
  DISPLAYS.remove();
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
  return queryClient;
}

const minWidths = (el: Element) =>
  [...el.classList].filter((c) => /(^|:)min-w-/.test(c));

/** The shown text of a floored label, after checking the structure that gives
 *  it a floor: a grid track around it and a hidden copy capped by `cap`. */
function expectFloored(root: HTMLElement, name: string, cap: string) {
  const shown = within(root).getByText(name);
  expect(shown).toHaveClass("truncate");
  const track = shown.parentElement as HTMLElement;
  expect([...track.classList]).toEqual([
    "grid",
    "grid-cols-[minmax(0,max-content)]",
  ]);
  const copy = track.nextElementSibling as HTMLElement;
  expect(copy).toHaveAttribute("data-text", name);
  expect(copy).toHaveAttribute("aria-hidden", "true");
  expect(copy).toBeEmptyDOMElement();
  expect([...copy.classList]).toEqual([
    "h-0",
    "overflow-hidden",
    "whitespace-nowrap",
    "before:content-[attr(data-text)]",
    cap,
  ]);
  const outer = track.parentElement as HTMLElement;
  expect(outer).toHaveClass("flex", "flex-col");
  // The boxes inside the control stay free of a second minimum or clip.
  for (
    let el: HTMLElement | null = outer;
    el && el !== root;
    el = el.parentElement
  ) {
    expect(minWidths(el)).toEqual([]);
    expect(el).not.toHaveClass("overflow-hidden");
  }
  return shown;
}

function expectTitledOnlyWhileCut(shown: HTMLElement, name: string) {
  const size = (scroll: number, client: number) => {
    Object.defineProperty(shown, "scrollWidth", {
      configurable: true,
      value: scroll,
    });
    Object.defineProperty(shown, "clientWidth", {
      configurable: true,
      value: client,
    });
  };
  expect(shown).not.toHaveAttribute("title");
  size(185, 128);
  fireEvent.mouseEnter(shown);
  expect(shown).toHaveAttribute("title", name);
  fireEvent.mouseLeave(shown);
  size(185, 185);
  fireEvent.mouseEnter(shown);
  expect(shown).not.toHaveAttribute("title");
}

describe("the repo switcher in a compact header", () => {
  const trigger = () =>
    document.querySelector("[data-repo-picker-trigger]") as HTMLElement;

  function expectTriggerClasses() {
    const classes = [...trigger().classList];
    expect(classes).toEqual(
      expect.arrayContaining([
        "max-w-56",
        "gap-1.5",
        "@max-4xl/repo-header:shrink",
        "@max-5xl/repo-header:px-1.5",
      ]),
    );
    expect(minWidths(trigger())).toEqual([]);
    expect(classes.filter((c) => /:max-w-/.test(c))).toEqual([]);
  }

  it.each(NAMES)("%s shrinks to its floor", (_, name) => {
    renderSwitchers({ name });
    expectTriggerClasses();
    expect(trigger()).not.toHaveClass("h-auto");
    const shown = expectFloored(trigger(), name, "max-w-[7ch]");
    expect(shown.parentElement?.parentElement).toHaveClass(
      "text-sm",
      "font-medium",
      "leading-tight",
    );
    expect(trigger()).toHaveAccessibleName(name);
  });

  it.each(NAMES)("%s as a worktree shrinks to its floor", (_, folder) => {
    renderSwitchers({ name: folder, path: linkWorktree("app", folder) });
    expectTriggerClasses();
    expect(trigger()).toHaveClass("h-auto", "py-1");
    expectFloored(trigger(), "app", "max-w-[7ch]");
    expectFloored(trigger(), folder, "max-w-[7ch]");
    expect(trigger()).toHaveAccessibleName(`app worktree ${folder}`);
  });

  it("titles each name only while it is clipped", () => {
    renderSwitchers({
      name: "features",
      path: linkWorktree(LONG_NAME, "features"),
    });
    for (const name of [LONG_NAME, "features"])
      expectTitledOnlyWhileCut(within(trigger()).getByText(name), name);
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
  it.each<[string, () => BranchHead, string]>([
    ...NAMES.map(([what, name]): [string, () => BranchHead, string] => [
      what,
      () => headOn(name),
      name,
    ]),
    [
      "a detached HEAD",
      () => headOn("", { detached: true, upstream: null }),
      "detached @ abcdef0",
    ],
  ])("%s takes the large weight and its floor", async (_, make, name) => {
    head = make();
    renderSwitchers();
    const button = (await screen.findByText(name)).closest(
      "button",
    ) as HTMLElement;
    const wrapper = button.parentElement as HTMLElement;
    expect([...wrapper.classList]).toEqual([
      "inline-flex",
      "shrink-[100000]",
      "text-xs",
      "@4xl/repo-header:shrink-4",
    ]);
    expect(button).toHaveClass("min-w-0", "shrink", "overflow-hidden");
    expectFloored(button, name, "max-w-[9ch]");
    expect(button).toHaveAccessibleName(
      head.detached ? `${name} detached` : name,
    );
  });

  it("titles the label only while it is clipped", async () => {
    renderSwitchers();
    expectTitledOnlyWhileCut(await screen.findByText(LONG_BRANCH), LONG_BRANCH);
  });

  it("drops a hovered label's title when the branch changes under the pointer", async () => {
    const queryClient = renderSwitchers();
    const before = await screen.findByText(LONG_BRANCH);
    Object.defineProperty(before, "scrollWidth", {
      configurable: true,
      value: before.clientWidth + 1,
    });
    fireEvent.mouseEnter(before);
    expect(before).toHaveAttribute("title", LONG_BRANCH);

    head = headOn("feature/widening");
    await act(() =>
      queryClient.invalidateQueries({ queryKey: repoKeys.status(REPO) }),
    );
    const after = await screen.findByText("feature/widening");
    expect(after).toBeVisible();
    expect(screen.queryByText(LONG_BRANCH)).toBeNull();
    expect(after).not.toHaveAttribute("title");
  });
});
