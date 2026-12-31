// The real worktree open: a folder that git still lists but that holds another
// repository now isn't opened. The identity module and its memo are real too, over
// answers from the backend.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { warmRepoShell } from "@/features/repository/repo-shell-prefetch";
import { useOpenWorktree } from "@/features/repository/useOpenRepoByPath";
import { validateRepo } from "@/lib/git/api";
import { peekRepoIdentity, repoIdentityStrict } from "@/lib/git/repo-identity";
import type { RepoInfo } from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";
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
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(),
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
// Both are read once at import, and jsdom's empty platform reads as Linux: a getter
// lets a case pick.
const platform = vi.hoisted(() => ({ windows: true, mac: false }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return platform.windows;
  },
  get isMac() {
    return platform.mac;
  },
}));

const REPO = "C:/repos/shop";
const SHOP_ID = "C:/repos/shop/.git";
const ON_SCREEN = "C:/repos/other";
const PLACE = "C:/repos/shop-feat";
const PLACE_ID = "C:/repos/shop-feat/.git";
const INFO: RepoInfo = { root: "C:\\repos\\shop-feat", name: "shop-feat" };
const refusalAt = (root: string) => [
  `Another repository is at ${root} now`,
  {
    description:
      "Git still lists that folder as a worktree, so it wasn't opened. To open the repository that is there now, use Open repository…",
    duration: 10_000,
  },
];

const openRepo = vi.fn();

type Answer = string | Error;
let answers: Map<string, Answer>;
/** What git says of the place, and of the repository whose list named it. */
function identities(theirs: Answer, ours: Answer, repo = REPO) {
  answers.set(INFO.root, theirs);
  answers.set(repo, ours);
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(platform, { windows: true, mac: false });
  answers = new Map();
  identities(SHOP_ID, SHOP_ID);
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const answer =
      command === "git_repo_identity"
        ? answers.get(String(args?.repoPath))
        : undefined;
    if (typeof answer === "string") return answer;
    throw answer ?? new Error(`unanswered: ${command} ${JSON.stringify(args)}`);
  });
  vi.mocked(validateRepo).mockResolvedValue(INFO);
  vi.mocked(warmRepoShell).mockResolvedValue(undefined);
  useUiStore.setState({ repoPath: REPO, openRepo });
});

/** Opens `path` as a worktree that `repo`'s list named. */
function open(repo = REPO, path = PLACE) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useOpenWorktree(repo), { wrapper });
  return result.current(path);
}

async function expectOpened(repo?: string) {
  openRepo.mockClear();
  expect(await open(repo)).toBe(true);
  expect(openRepo.mock.calls).toEqual([[INFO, {}]]);
  expect(vi.mocked(toast.error).mock.calls).toEqual([]);
  expect(toastError).not.toHaveBeenCalled();
}

async function expectRefused(repo?: string) {
  openRepo.mockClear();
  vi.mocked(warmRepoShell).mockClear();
  expect(await open(repo)).toBe(false);
  expect(vi.mocked(toast.error).mock.calls).toEqual([refusalAt(INFO.root)]);
  expect(openRepo).not.toHaveBeenCalled();
  expect(warmRepoShell).not.toHaveBeenCalled();
  expect(toastError).not.toHaveBeenCalled();
}

it("leaves another repository at the place alone", async () => {
  identities(PLACE_ID, SHOP_ID);
  await expectRefused();
});

it("names the folder that was opened, not the listed one", async () => {
  // Git can list a submodule's main checkout as its git folder.
  const listed = "C:/repos/outer/.git/modules/lib";
  const root = "C:\\repos\\outer\\lib";
  vi.mocked(validateRepo).mockResolvedValue({ root, name: "lib" });
  answers.set(root, "C:/repos/outer/lib/.git");
  answers.set(REPO, listed);
  expect(await open(REPO, listed)).toBe(false);
  expect(vi.mocked(validateRepo).mock.calls).toEqual([[listed]]);
  expect(vi.mocked(toast.error).mock.calls).toEqual([refusalAt(root)]);
  expect(openRepo).not.toHaveBeenCalled();
});

it.each([
  ["as the list spells it", SHOP_ID],
  ["in other letter case", "c:/Repos/SHOP/.git"],
  ["with backslashes", "C:\\repos\\shop\\.git"],
])("opens a worktree of the same repository, %s", async (_name, theirs) => {
  identities(theirs, SHOP_ID);
  await expectOpened();
});

it("tells two repositories apart by letter case on Linux alone", async () => {
  identities("/repos/Shop/.git", "/repos/shop/.git");
  await expectOpened();
  Object.assign(platform, { windows: false, mac: true });
  await expectOpened();
  platform.mac = false;
  await expectRefused();
});

it("opens a worktree after its repository was moved and repaired", async () => {
  // A linked worktree of the moved repository, whose own folder stayed.
  const linked = "C:/repos/shop-other";
  useUiStore.setState({ repoPath: linked });
  answers.set(linked, "C:/old/shop/.git");
  await expect(repoIdentityStrict(linked)).resolves.toBe("C:/old/shop/.git");

  const now = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(now + 60_000);
  onTestFinished(() => clock.mockRestore());
  identities("C:/new/shop/.git", "C:/new/shop/.git", linked);
  // The memo still answers with the old place.
  await expect(repoIdentityStrict(linked)).resolves.toBe("C:/old/shop/.git");
  await expectOpened(linked);
  identities(PLACE_ID, "C:/new/shop/.git", linked);
  await expectRefused(linked);
});

it("compares with the repository it was given, not the one on screen", async () => {
  useUiStore.setState({ repoPath: ON_SCREEN });
  answers.set(ON_SCREEN, `${ON_SCREEN}/.git`);
  await expectOpened();
  identities(`${ON_SCREEN}/.git`, SHOP_ID);
  await expectRefused();
});

it.each([
  ["can't be read", new Error("no git")],
  ["is gone", REPO],
  ["is gone, spelled otherwise", "c:\\repos\\shop"],
])("opens when its repository %s", async (_name, ours) => {
  identities(PLACE_ID, ours);
  await expectOpened();
});

it.each<[string, Answer]>([
  ["can't be read", new Error("no git")],
  ["is gone", "C:/repos/learned"],
])(
  "opens when its repository %s, whatever was learned of it before",
  async (_name, ours) => {
    const learned = "C:/repos/learned";
    answers.set(learned, SHOP_ID);
    await expect(repoIdentityStrict(learned)).resolves.toBe(SHOP_ID);
    identities(PLACE_ID, ours, learned);
    await expectOpened(learned);
    expect(peekRepoIdentity(learned)).toBe(SHOP_ID);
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
    identities(theirs, ours);
    await expectOpened();
  },
);

// Linux and macOS allow a line break in a folder's name.
const BROKEN_ID = "/repos/my\nshop/.git";

it.each([
  ["our", "/repos/feat/.git", BROKEN_ID],
  ["its", BROKEN_ID, "/repos/shop/.git"],
])(
  "refuses another repository when the name of %s folder has a line break",
  async (_name, theirs, ours) => {
    platform.windows = false;
    identities(theirs, ours);
    await expectRefused();
  },
);

it("opens a worktree of a repository with a line break in its folder's name", async () => {
  platform.windows = false;
  identities(BROKEN_ID, BROKEN_ID);
  await expectOpened();
});

it("doesn't open a place whose repository can't be read", async () => {
  const failure = new Error("git timed out");
  identities(failure, SHOP_ID);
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
  identities(theirs, ours);
  await expectOpened();
});

it.each([
  ["one share", "//nas/code/feat/.git", "//NAS/Code/shop/.git"],
  ["two local drives", "D:/wt/feat/.git", SHOP_ID],
])("refuses another repository on %s", async (_name, theirs, ours) => {
  identities(theirs, ours);
  await expectRefused();
});
