// The real open hook under a terminal's request: what `onApplied` reports and
// when, and that a `"terminal"` open is a picker open in all but its tracking.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import {
  claimRepoOpen,
  useOpenRepoByPath,
} from "@/features/repository/useOpenRepoByPath";
import { track } from "@/lib/analytics";
import type { RepoInfo } from "@/lib/git/types";
import type { LastCheckoutEntry } from "@/lib/last-checkout/store";
import { useUiStore } from "@/lib/stores/ui";

const h = vi.hoisted(() => ({
  records: [] as readonly LastCheckoutEntry[],
  ready: vi.fn(async () => undefined),
  validate: vi.fn<(path: string) => Promise<RepoInfo>>(),
  addRecent: vi.fn<(row: { path: string; name: string }) => Promise<void>>(),
  openRepo:
    vi.fn<(info: RepoInfo, opts?: { onApplied?: () => void }) => void>(),
}));

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: (path: string) => h.validate(path),
}));
vi.mock("@/lib/last-checkout/store", () => ({
  getLastCheckoutSnapshot: () => h.records,
  lastCheckoutReady: () => h.ready(),
  refreshLastCheckout: async () => undefined,
  subscribeLastCheckout: () => () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAddRecentRepo: () => ({ mutateAsync: h.addRecent }),
  useRemoveRecentRepo: () => ({ mutateAsync: vi.fn() }),
  useRelocateRecentRepo: () => ({ mutateAsync: vi.fn() }),
  useSettings: () => ({ data: undefined }),
}));
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: async () => undefined,
  }),
);

const REPO: RepoInfo = { root: "C:\\my repos\\café", name: "café" };
const OTHER: RepoInfo = { root: "C:\\my repos\\other", name: "other" };
const NOT_A_REPO = { kind: "notARepo", message: "not a git repository" };

function deferred<T>() {
  const gate: { resolve?: (value: T) => void } = {};
  const promise = new Promise<T>((resolve) => {
    gate.resolve = resolve;
  });
  return { promise, resolve: (value: T) => gate.resolve?.(value) };
}

function renderOpen() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useOpenRepoByPath(), { wrapper }).result.current;
}

const opened = () => h.openRepo.mock.calls.map(([info]) => info.root);
/** Lands every switch requested so far, as the store's callback would. */
const landAll = () => {
  for (const [, opts] of h.openRepo.mock.calls) opts?.onApplied?.();
};

beforeEach(() => {
  h.records = [];
  h.ready.mockClear();
  h.validate.mockReset().mockImplementation(async (path) => {
    // A subfolder resolves to its repository's root, as `validate_repo` does.
    if (path.startsWith(REPO.root)) return REPO;
    if (path.startsWith(OTHER.root)) return OTHER;
    throw NOT_A_REPO;
  });
  h.addRecent.mockReset().mockResolvedValue(undefined);
  h.openRepo.mockReset();
  vi.mocked(track).mockClear();
  vi.mocked(toast.error).mockClear();
  useUiStore.setState({ repoPath: null, openRepo: h.openRepo });
});

it("reports the repository opened, only once the switch lands", async () => {
  const onApplied = vi.fn();
  const open = renderOpen();
  await expect(
    open(`${REPO.root}\\src\\`, "terminal", undefined, { onApplied }),
  ).resolves.toBe(true);
  expect(opened()).toEqual([REPO.root]);
  expect(onApplied).not.toHaveBeenCalled();
  expect(track).not.toHaveBeenCalled();
  landAll();
  expect(onApplied.mock.calls).toEqual([[REPO]]);
  expect(vi.mocked(track).mock.calls).toEqual([
    [{ name: "repo_opened", properties: { source: "terminal" } }],
  ]);
});

it("reports nothing for an open a newer claim retired", async () => {
  const onApplied = vi.fn();
  const validated = deferred<RepoInfo>();
  h.validate.mockImplementationOnce(() => validated.promise);
  const open = renderOpen();
  const pending = open(REPO.root, "terminal", undefined, { onApplied });
  claimRepoOpen();
  validated.resolve(REPO);
  await expect(pending).resolves.toBe(false);
  landAll();
  expect(opened()).toEqual([]);
  expect(onApplied).not.toHaveBeenCalled();
});

it("says a folder isn't a repository in the picker's words, with nothing to repair", async () => {
  const onApplied = vi.fn();
  const open = renderOpen();
  await expect(
    open("C:\\plain folder", "terminal", undefined, { onApplied }),
  ).resolves.toBe(false);
  expect(vi.mocked(toast.error).mock.calls).toEqual([
    ["C:\\plain folder is not a git repository."],
  ]);
  expect(opened()).toEqual([]);
  expect(onApplied).not.toHaveBeenCalled();
});

it("opens the folder named, never the worktree its repository was left in", async () => {
  h.records = [
    {
      identity: `${REPO.root}/.git`,
      path: "C:/my repos/café-wt",
      mainPath: "C:/my repos/café",
      at: Date.now(),
    },
  ];
  const open = renderOpen();
  await open(REPO.root, "terminal");
  expect(opened()).toEqual([REPO.root]);
  expect(h.ready).not.toHaveBeenCalled();
  expect(h.addRecent.mock.calls).toEqual([
    [{ path: REPO.root, name: REPO.name }],
  ]);
});

it("lands only the later of two picks, the first still validating", async () => {
  const validated = deferred<RepoInfo>();
  h.validate.mockImplementationOnce(() => validated.promise);
  const open = renderOpen();
  const first = open(REPO.root, "picker");
  await expect(open(OTHER.root, "picker")).resolves.toBe(true);
  validated.resolve(REPO);
  await expect(first).resolves.toBe(false);
  expect(opened()).toEqual([OTHER.root]);
});
