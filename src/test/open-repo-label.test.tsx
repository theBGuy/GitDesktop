import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepoSwitcher } from "@/features/repository/RepoSwitcher";
import { useOpenRepoLabel } from "@/features/repository/use-open-repo-label";
import type { UserWorktree } from "@/lib/git/worktree";
import type { RecentRepo } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";

// The open repository's label as the header picker shows it: the worktree list
// is mocked at the query hook (data only, as each fixture's state would leave
// it), settings are seeded into the cache, and RepoList is mocked to capture
// the `currentPath` the picker hands it.
const h = vi.hoisted(() => ({
  worktrees: undefined as UserWorktree[] | undefined,
  currentPaths: [] as (string | null)[],
}));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useUserWorktrees: () => ({ data: h.worktrees }),
}));
vi.mock("@/features/repository/RepoList", () => ({
  RepoList: ({ currentPath }: { currentPath: string | null }) => {
    h.currentPaths.push(currentPath);
    return null;
  },
}));
vi.mock("@/features/repository/RepoDialogs", () => ({
  RepoAliasDialog: () => null,
  RemoveRepoDialog: () => null,
}));

const MAIN_GIT = "C:/repos/gamma";
const LINKED_GIT = "C:/repos/gamma-feat";
const MAIN_ROW = "C:\\repos\\gamma";
const LINKED_ROW = "C:\\repos\\gamma-feat";

function worktree(path: string, isMain: boolean): UserWorktree {
  return {
    path,
    branch: isMain ? "main" : "feat",
    head: "c".repeat(40),
    isMain,
    isDetached: false,
    isLocked: false,
    lockReason: "",
    lastActivityMs: null,
  };
}

function row(path: string, alias?: string): RecentRepo {
  return {
    path,
    name: path.split("\\").pop() ?? path,
    lastOpenedAt: "2026-12-01T00:00:00.000Z",
    ...(alias ? { alias } : {}),
  };
}

interface Fixture {
  name: string;
  repoPath: string | null;
  repoName: string | null;
  worktrees: UserWorktree[] | undefined;
  recents: RecentRepo[];
  label: string;
  worktreeName: string | null;
  pickerCurrentPath: string | null;
}

const BOTH = [worktree(MAIN_GIT, true), worktree(LINKED_GIT, false)];

const FIXTURES: Fixture[] = [
  {
    name: "main checkout without an alias",
    repoPath: MAIN_ROW,
    repoName: "gamma",
    worktrees: BOTH,
    recents: [row(MAIN_ROW)],
    label: "gamma",
    worktreeName: null,
    pickerCurrentPath: MAIN_ROW,
  },
  {
    name: "main checkout with an alias",
    repoPath: MAIN_ROW,
    repoName: "gamma",
    worktrees: BOTH,
    recents: [row(MAIN_ROW, "Gamma Prod")],
    label: "Gamma Prod",
    worktreeName: null,
    pickerCurrentPath: MAIN_ROW,
  },
  {
    name: "linked worktree whose main has a backslash recents row",
    repoPath: LINKED_ROW,
    repoName: "gamma-feat",
    worktrees: BOTH,
    recents: [row(LINKED_ROW), row(MAIN_ROW, "Gamma Prod")],
    label: "Gamma Prod",
    worktreeName: "gamma-feat",
    pickerCurrentPath: MAIN_ROW,
  },
  {
    name: "linked worktree whose main has no recents row",
    repoPath: LINKED_ROW,
    repoName: "gamma-feat",
    worktrees: BOTH,
    recents: [row(LINKED_ROW)],
    label: "gamma",
    worktreeName: "gamma-feat",
    pickerCurrentPath: LINKED_ROW,
  },
  {
    name: "worktree list pending",
    repoPath: LINKED_ROW,
    repoName: "gamma-feat",
    worktrees: undefined,
    recents: [row(LINKED_ROW), row(MAIN_ROW, "Gamma Prod")],
    label: "gamma-feat",
    worktreeName: null,
    pickerCurrentPath: LINKED_ROW,
  },
  {
    name: "worktree list failed",
    repoPath: LINKED_ROW,
    repoName: "gamma-feat",
    worktrees: undefined,
    recents: [row(LINKED_ROW, "Feature"), row(MAIN_ROW, "Gamma Prod")],
    label: "Feature",
    worktreeName: null,
    pickerCurrentPath: LINKED_ROW,
  },
  {
    name: "no repository open",
    repoPath: null,
    repoName: null,
    worktrees: [],
    recents: [row(MAIN_ROW)],
    label: "Repository",
    worktreeName: null,
    pickerCurrentPath: null,
  },
];

function seedFixture(f: Fixture) {
  h.worktrees = f.worktrees;
  useUiStore.setState({ repoPath: f.repoPath, repoName: f.repoName });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, {
    ...DEFAULT_SETTINGS,
    recentRepos: f.recents,
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

const initialUi = useUiStore.getState();

afterEach(() => {
  h.worktrees = undefined;
  h.currentPaths = [];
  useUiStore.setState(initialUi, true);
});

describe("RepoSwitcher's open-repository label", () => {
  it.each(FIXTURES)("$name", async (f) => {
    const user = userEvent.setup();
    render(<RepoSwitcher />, { wrapper: seedFixture(f) });
    const trigger = screen.getByRole("button");
    expect(trigger.textContent).toBe(
      f.worktreeName ? `${f.label}worktree ${f.worktreeName}` : f.label,
    );
    await user.click(trigger);
    expect(h.currentPaths.length).toBeGreaterThan(0);
    expect(h.currentPaths.at(-1)).toBe(f.pickerCurrentPath);
  });

  it("marks its trigger as the repository picker's", () => {
    render(<RepoSwitcher />, { wrapper: seedFixture(FIXTURES[0]) });
    expect(
      screen.getByRole("button").hasAttribute("data-repo-picker-trigger"),
    ).toBe(true);
  });
});

describe("useOpenRepoLabel", () => {
  it.each(FIXTURES)("$name", (f) => {
    const { result } = renderHook(() => useOpenRepoLabel(), {
      wrapper: seedFixture(f),
    });
    expect(result.current).toEqual({
      label: f.label,
      worktreeName: f.worktreeName,
      pickerCurrentPath: f.pickerCurrentPath,
    });
  });
});
