// The real worktree open: a folder that git still lists but that holds another
// repository now isn't opened.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import { warmRepoShell } from "@/features/repository/repo-shell-prefetch";
import { useOpenWorktree } from "@/features/repository/useOpenRepoByPath";
import { validateRepo } from "@/lib/git/api";
import {
  peekRepoIdentity,
  repoIdentityStrict,
  repoIdentityUnmemoized,
} from "@/lib/git/repo-identity";
import type { RepoInfo } from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: vi.fn(),
  repoIdentityStrict: vi.fn(),
  repoIdentityUnmemoized: vi.fn(),
}));
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: vi.fn(),
  }),
);

const REPO = "C:/repos/shop";
const SHOP_ID = "C:/repos/shop/.git";
const ON_SCREEN = "C:/repos/other";
const PLACE = "C:/repos/shop-feat";
const PLACE_ID = "C:/repos/shop-feat/.git";
const INFO: RepoInfo = { root: "C:\\repos\\shop-feat", name: "shop-feat" };
const REFUSAL = [
  "Another repository is at C:/repos/shop-feat now",
  {
    description:
      "Git still lists that folder as a worktree, so it wasn't opened. To open the repository that is there now, use Open repository…",
    duration: 10_000,
  },
];

const openRepo = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(validateRepo).mockResolvedValue(INFO);
  vi.mocked(warmRepoShell).mockResolvedValue(undefined);
  vi.mocked(repoIdentityStrict).mockImplementation(async (p) => `${p}/.git`);
  vi.mocked(repoIdentityUnmemoized).mockResolvedValue(SHOP_ID);
  useUiStore.setState({ repoPath: REPO, openRepo });
});

/** Opens PLACE as a worktree that REPO's list named. */
function open() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useOpenWorktree(REPO), { wrapper });
  return result.current(PLACE);
}

async function expectOpened() {
  openRepo.mockClear();
  expect(await open()).toBe(true);
  expect(openRepo.mock.calls).toEqual([[INFO, {}]]);
  expect(vi.mocked(toast.error).mock.calls).toEqual([]);
  expect(toastError).not.toHaveBeenCalled();
}

async function expectRefused() {
  openRepo.mockClear();
  vi.mocked(warmRepoShell).mockClear();
  expect(await open()).toBe(false);
  expect(vi.mocked(toast.error).mock.calls).toEqual([REFUSAL]);
  expect(openRepo).not.toHaveBeenCalled();
  expect(warmRepoShell).not.toHaveBeenCalled();
  expect(toastError).not.toHaveBeenCalled();
}

it("leaves another repository at the place alone", async () => {
  vi.mocked(repoIdentityUnmemoized).mockResolvedValue(PLACE_ID);
  await expectRefused();
  expect(vi.mocked(repoIdentityUnmemoized).mock.calls).toEqual([[INFO.root]]);
});

it.each([
  ["as the list spells it", SHOP_ID],
  ["in other letter case", "c:/Repos/SHOP/.git"],
  ["with backslashes", "C:\\repos\\shop\\.git"],
])("opens a worktree of the same repository, %s", async (_name, theirs) => {
  vi.mocked(repoIdentityUnmemoized).mockResolvedValue(theirs);
  await expectOpened();
});

it("compares with the repository it was given, not the one on screen", async () => {
  useUiStore.setState({ repoPath: ON_SCREEN });
  await expectOpened();
  vi.mocked(repoIdentityUnmemoized).mockResolvedValue(`${ON_SCREEN}/.git`);
  await expectRefused();
  expect(new Set(vi.mocked(repoIdentityStrict).mock.calls.flat())).toEqual(
    new Set([REPO]),
  );
});

const UNKNOWN: [string, () => Promise<string>][] = [
  ["can't be read", () => Promise.reject(new Error("no git"))],
  ["is gone", async () => REPO],
  ["is gone, spelled otherwise", async () => "c:\\repos\\shop"],
];

it.each(UNKNOWN)(
  "opens when its repository %s and nothing was learned",
  async (_name, ours) => {
    vi.mocked(repoIdentityStrict).mockImplementation(ours);
    vi.mocked(repoIdentityUnmemoized).mockResolvedValue(PLACE_ID);
    await expectOpened();
    // The memo holds the path itself once it asked about a folder that is gone.
    vi.mocked(peekRepoIdentity).mockReturnValue(REPO);
    await expectOpened();
  },
);

it.each(UNKNOWN)(
  "compares with the learned identity when its repository %s",
  async (_name, ours) => {
    vi.mocked(repoIdentityStrict).mockImplementation(ours);
    vi.mocked(peekRepoIdentity).mockReturnValue(SHOP_ID);
    await expectOpened();
    expect(vi.mocked(peekRepoIdentity).mock.calls).toEqual([[REPO]]);
    vi.mocked(repoIdentityUnmemoized).mockResolvedValue(PLACE_ID);
    await expectRefused();
  },
);

// What git before 2.31 answers for a main checkout and for a linked worktree of it.
const OLD_MAIN = "--path-format=absolute\n.git";
const OLD_LINKED = "--path-format=absolute\n/repos/shop/.git";

it.each([
  ["main checkout", OLD_MAIN, OLD_LINKED],
  ["linked worktree", OLD_LINKED, OLD_MAIN],
])(
  "opens when an old git can't name the %s's repository",
  async (_name, ours, theirs) => {
    vi.mocked(repoIdentityUnmemoized).mockResolvedValue(theirs);
    vi.mocked(repoIdentityStrict).mockResolvedValue(ours);
    await expectOpened();
    vi.mocked(repoIdentityStrict).mockRejectedValue(new Error("no git"));
    vi.mocked(peekRepoIdentity).mockReturnValue(ours);
    await expectOpened();
  },
);

it("doesn't open a place whose repository can't be read", async () => {
  const failure = new Error("git timed out");
  vi.mocked(repoIdentityUnmemoized).mockRejectedValue(failure);
  expect(await open()).toBe(false);
  expect(vi.mocked(toastError).mock.calls).toEqual([[failure]]);
  expect(toast.error).not.toHaveBeenCalled();
  expect(openRepo).not.toHaveBeenCalled();
  expect(warmRepoShell).not.toHaveBeenCalled();
});

it.each([
  ["a share and a local path", "//localhost/C$/repos/shop/.git", SHOP_ID],
  ["a local path and a share", SHOP_ID, "//localhost/C$/repos/shop/.git"],
  [
    "one server under two names",
    "//nas/code/shop/.git",
    "//nas.lan/code/shop/.git",
  ],
])("opens over %s, which prove nothing", async (_name, theirs, ours) => {
  vi.mocked(repoIdentityUnmemoized).mockResolvedValue(theirs);
  vi.mocked(repoIdentityStrict).mockResolvedValue(ours);
  await expectOpened();
});

it.each([
  ["one share", "//nas/code/feat/.git", "//NAS/Code/shop/.git"],
  ["two local drives", "D:/wt/feat/.git", SHOP_ID],
])("refuses another repository on %s", async (_name, theirs, ours) => {
  vi.mocked(repoIdentityUnmemoized).mockResolvedValue(theirs);
  vi.mocked(repoIdentityStrict).mockResolvedValue(ours);
  await expectRefused();
});
