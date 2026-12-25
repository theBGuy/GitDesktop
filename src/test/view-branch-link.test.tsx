import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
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
import { RepositoryMenu } from "@/features/repository/RepositoryMenu";
import { openBranchPage } from "@/features/repository/view-on-host";
import {
  forgeStatus,
  forgeWebLink,
  forgeWebRemotes,
  gitBranches,
  gitCheckoutBranch,
  gitRemoteBranches,
  gitRemotes,
  gitStatus,
  type WebRemote,
} from "@/lib/git/api";
import { forgeStatusOptions } from "@/lib/git/queries";
import type { Branch, ForgeStatus, RepoStatus } from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => undefined),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeWebLink: vi.fn(),
  forgeWebRemotes: vi.fn(),
  gitBranches: vi.fn(),
  gitCheckoutBranch: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitRemotes: vi.fn(),
  gitStatus: vi.fn(),
}));

const REPO = "C:/repos/links";
const PAGE = "https://github.com/me/project/page";

const GITHUB = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "me/project",
  host: "github.com",
  login: "me",
  capabilities: {},
  implemented: {},
} as unknown as ForgeStatus;

const REMOTES: WebRemote[] = [
  { name: "origin", provider: "github", lookup: false },
  { name: "mirror", provider: "gitlab", lookup: false },
  { name: "backup", provider: null, lookup: false },
];

// The virtualized list sizes its viewport from clientWidth/clientHeight, which
// jsdom leaves at 0 (no row would paint).
Element.prototype.scrollIntoView ??= () => undefined;
const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  for (const [k, v] of Object.entries(CLIENT_SIZE))
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
});
afterAll(() => {
  for (const k of Object.keys(CLIENT_SIZE))
    Reflect.deleteProperty(HTMLElement.prototype, k);
});

/** The checked-out branch's row, tracking `origin/work` unless told otherwise. */
const current = (over: Partial<Branch> = {}): Branch => ({
  name: "work",
  isCurrent: true,
  upstream: "origin/work",
  lastCommitDate: "2026-11-01T10:00:00Z",
  archived: false,
  upstreamAhead: 0,
  upstreamBehind: 0,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamRemoteRef: "refs/heads/work",
  keepLocal: false,
  upstreamIsRemoteDefault: false,
  ...over,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const NEVER = new Promise<never>(() => undefined);
let info: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  info = vi.spyOn(toast, "info");
  useUiStore.setState({ repoPath: REPO });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
  vi.mocked(forgeWebRemotes).mockResolvedValue(REMOTES);
  vi.mocked(forgeWebLink).mockResolvedValue(PAGE);
  vi.mocked(gitBranches).mockResolvedValue([current()]);
  vi.mocked(gitRemotes).mockResolvedValue(["origin", "mirror", "backup"]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  // As the backend spells it for a local upstream and a failed tracking read
  // alike: no remote.
  vi.mocked(gitStatus).mockResolvedValue({
    branch: {
      name: "work",
      detached: false,
      oid: "abcdef0123".repeat(4),
      upstream: null,
      upstreamRemote: null,
      upstreamBranch: null,
    },
    entries: [],
  } as unknown as RepoStatus);
});
afterEach(() => {
  cleanup();
  info.mockRestore();
});

/** The switcher and the repository menu, which registers the palette entry. */
async function renderBoth() {
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <BranchSwitcher repoPath={REPO} />
      <RepositoryMenu repoPath={REPO} />
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: /^work/ });
  await waitFor(() =>
    expect(client.getQueriesData({ queryKey: ["repo", REPO] })).toContainEqual([
      expect.anything(),
      GITHUB,
    ]),
  );
  return { user, client };
}
type User = Awaited<ReturnType<typeof renderBoth>>["user"];

async function openRow(user: User, name: string) {
  if (!screen.queryByPlaceholderText("Filter branches"))
    await user.click(screen.getByRole("button", { name: /^work/ }));
  await screen.findByPlaceholderText("Filter branches");
  const row = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-row="${name}"]`);
    if (!el) throw new Error(`no row ${name}`);
    return el;
  });
  await user.pointer({ keys: "[MouseRight]", target: row });
  return screen.findByRole("menu");
}

const viewItem = (menu: HTMLElement) =>
  within(menu).findByRole("menuitem", { name: /^View on / });

const runEntry = () =>
  act(async () => {
    expect(dispatchAction("view-branch-on-forge")).toBe(true);
  });

describe("a branch row's View on item", () => {
  it("follows Copy branch name and opens the upstream's own name and remote", async () => {
    vi.mocked(gitBranches).mockResolvedValue([
      current(),
      current({
        name: "fix",
        isCurrent: false,
        upstream: "mirror/feature/y",
        upstreamRemote: "mirror",
        upstreamRemoteRef: "refs/heads/feature/y",
      }),
    ]);
    const { user } = await renderBoth();
    const menu = await openRow(user, "fix");
    const item = await within(menu).findByRole("menuitem", {
      name: "View on GitLab",
    });
    const names = within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.textContent);
    expect(names[names.indexOf("Copy branch name") + 1]).toBe("View on GitLab");
    await user.click(item);
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(PAGE));
    expect(forgeWebLink).toHaveBeenCalledExactlyOnceWith(REPO, "mirror", {
      kind: "branch",
      name: "feature/y",
    });
  });

  it("opens a remote-only row on its own remote", async () => {
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { name: "idea/z", remote: "mirror", lastCommitDate: "2026-11-01" },
    ]);
    const { user } = await renderBoth();
    const menu = await openRow(user, "idea/z");
    const names = within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.textContent);
    expect(names[names.indexOf("Copy branch name") + 1]).toMatch(/^View on /);
    await user.click(
      await within(menu).findByRole("menuitem", { name: "View on GitLab" }),
    );
    await waitFor(() =>
      expect(forgeWebLink).toHaveBeenCalledExactlyOnceWith(REPO, "mirror", {
        kind: "branch",
        name: "idea/z",
      }),
    );
  });

  it("swallows a second press that lands on the list under the closing menu", async () => {
    vi.mocked(gitBranches).mockResolvedValue([
      current(),
      current({ name: "fix", isCurrent: false }),
    ]);
    const { user } = await renderBoth();
    const menu = await openRow(user, "fix");
    await user.click(await viewItem(menu));
    act(() => document.querySelector<HTMLElement>('[data-row="fix"]')?.click());
    await waitFor(() => expect(openUrl).toHaveBeenCalled());
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("Filter branches")).toBeInTheDocument();
  });

  it("reads the remotes only once the switcher opens", async () => {
    const { user } = await renderBoth();
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(forgeWebRemotes).not.toHaveBeenCalled();
    await openRow(user, "work");
    await waitFor(() => expect(forgeWebRemotes).toHaveBeenCalledTimes(1));
    expect(forgeWebLink).not.toHaveBeenCalled();
  });

  it("says checking while the remotes read runs, and is held", async () => {
    vi.mocked(forgeWebRemotes).mockReturnValue(NEVER);
    const { user } = await renderBoth();
    const item = await viewItem(await openRow(user, "work"));
    expect(item).toHaveTextContent("View on GitHub (checking…)");
    expect(item).toHaveAttribute("aria-disabled", "true");
  });

  it("says a branch isn't published only from the list's own answer", async () => {
    vi.mocked(gitBranches).mockResolvedValue([current({ upstream: null })]);
    const { user, client } = await renderBoth();
    const item = await viewItem(await openRow(user, "work"));
    await waitFor(() =>
      expect(item).toHaveTextContent("View on GitHub (not published)"),
    );
    vi.mocked(gitBranches).mockReturnValue(NEVER);
    act(() => {
      void client.refetchQueries({ queryKey: ["repo", REPO, "branches"] });
    });
    await waitFor(() =>
      expect(item).toHaveTextContent("View on GitHub (checking…)"),
    );
  });

  it("is missing, with the palette entry, where the repository has no host", async () => {
    vi.mocked(forgeStatus).mockResolvedValue({
      ...GITHUB,
      provider: null,
    } as ForgeStatus);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BranchSwitcher repoPath={REPO} />
        <RepositoryMenu repoPath={REPO} />
      </QueryClientProvider>,
    );
    await screen.findByRole("button", { name: /^work/ });
    const menu = await openRow(user, "work");
    await within(menu).findByRole("menuitem", { name: "Copy branch name" });
    expect(within(menu).queryByRole("menuitem", { name: /^View on/ })).toBe(
      null,
    );
    expect(dispatchAction("view-branch-on-forge")).toBe(false);
    expect(forgeWebRemotes).not.toHaveBeenCalled();
  });
});

it("the item waits for the next opening when the host is unknown as the menu opens", async () => {
  const probe = deferred<ForgeStatus>();
  vi.mocked(forgeStatus).mockReturnValue(probe.promise);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BranchSwitcher repoPath={REPO} />
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: /^work/ });
  const menu = await openRow(user, "work");
  const names = () =>
    within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.textContent);
  const before = names();
  await act(async () => probe.resolve(GITHUB));
  await act(() => new Promise((r) => setTimeout(r, 20)));
  expect(names()).toEqual(before);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(await viewItem(await openRow(user, "work"))).toBeInTheDocument();
});

describe("the menu and the palette entry agree on the current branch", () => {
  it.each([
    [
      "never published",
      { upstream: null, upstreamRemote: null, upstreamRemoteRef: null },
      "not published",
      "work isn't published yet.",
    ],
    [
      "deleted on the remote",
      { upstreamGone: true },
      "deleted on the remote",
      "work was deleted on the remote.",
    ],
    [
      "tracking a local branch",
      { upstream: "main", upstreamRemote: "." },
      "no remote branch",
      "work has no remote branch.",
    ],
    [
      "a tracking read that failed",
      { upstreamRemote: null, upstreamRemoteRef: null },
      "couldn't check the remotes",
      "Couldn't check work.",
    ],
    [
      "a remote with no page",
      { upstreamRemote: "backup" },
      "no web page for backup",
      "backup has no web page GitDesktop can open.",
    ],
  ])("%s", async (_name, over, words, sentence) => {
    vi.mocked(gitBranches).mockResolvedValue([current(over)]);
    const { user } = await renderBoth();
    await runEntry();
    await waitFor(() => expect(info).toHaveBeenCalledWith(sentence));
    expect(info).toHaveBeenCalledTimes(1);
    const item = await viewItem(await openRow(user, "work"));
    await waitFor(() =>
      expect(item).toHaveTextContent(`View on GitHub (${words})`),
    );
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(forgeWebLink).not.toHaveBeenCalled();
  });

  it("the entry opens the branch under its name on the remote", async () => {
    vi.mocked(gitBranches).mockResolvedValue([
      current({ upstreamRemoteRef: "refs/heads/other" }),
    ]);
    await renderBoth();
    await runEntry();
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(PAGE));
    expect(forgeWebLink).toHaveBeenCalledExactlyOnceWith(REPO, "origin", {
      kind: "branch",
      name: "other",
    });
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ["without a commit", null, "work isn't published yet."],
    ["the list doesn't hold", "abcdef0123".repeat(4), "Couldn't check work."],
  ])("the entry on a branch %s", async (_name, oid, sentence) => {
    vi.mocked(gitBranches).mockResolvedValue([]);
    vi.mocked(gitStatus).mockResolvedValue({
      branch: { name: "work", detached: false, oid, upstream: null },
      entries: [],
    } as unknown as RepoStatus);
    await renderBoth();
    await runEntry();
    await waitFor(() => expect(info).toHaveBeenCalledExactlyOnceWith(sentence));
  });

  it("the entry uses a forge status that lands while its reads run", async () => {
    vi.mocked(forgeWebRemotes).mockResolvedValue([
      { name: "origin", provider: null, lookup: true },
    ]);
    const list = deferred<Branch[]>();
    vi.mocked(gitBranches).mockReturnValue(list.promise);
    const client = new QueryClient();
    const pressed = openBranchPage(
      client,
      REPO,
      { name: "work", unborn: false },
      { present: true, provider: "github", label: "GitHub", forge: "pending" },
    );
    client.setQueryData(forgeStatusOptions(REPO).queryKey, GITHUB);
    list.resolve([current()]);
    await pressed;
    expect(openUrl).toHaveBeenCalledWith(PAGE);
    expect(forgeStatus).not.toHaveBeenCalled();
  });

  it.each([
    [
      "is still being read",
      () => new Promise<ForgeStatus>(() => undefined),
      "Still checking the remotes. Try again in a moment.",
    ],
    [
      "couldn't be read",
      () => Promise.reject(new Error("no gh")),
      "Couldn't check the remotes.",
    ],
  ])("the entry over a forge status that %s", async (_name, read, line) => {
    vi.mocked(forgeWebRemotes).mockResolvedValue([
      { name: "origin", provider: null, lookup: true },
    ]);
    const client = new QueryClient();
    const { queryKey } = forgeStatusOptions(REPO);
    client
      .fetchQuery({ queryKey, queryFn: read, retry: false })
      .catch(() => undefined);
    await openBranchPage(
      client,
      REPO,
      { name: "work", unborn: false },
      { present: true, provider: "github", label: "GitHub", forge: "pending" },
    );
    expect(info).toHaveBeenCalledExactlyOnceWith(line);
    expect(openUrl).not.toHaveBeenCalled();
    expect(forgeStatus).not.toHaveBeenCalled();
  });

  it("the entry says a failed read failed", async () => {
    await renderBoth();
    vi.mocked(gitBranches).mockRejectedValue(new Error("boom"));
    await runEntry();
    await waitFor(() =>
      expect(info).toHaveBeenLastCalledWith("Couldn't check work."),
    );
  });

  it("the entry says so when the remotes can't be read", async () => {
    vi.mocked(forgeWebRemotes).mockRejectedValue(new Error("boom"));
    await renderBoth();
    await runEntry();
    await waitFor(() =>
      expect(info).toHaveBeenLastCalledWith("Couldn't check the remotes."),
    );
  });
});
