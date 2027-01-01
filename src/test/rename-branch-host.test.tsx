import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, type ReactNode, useState } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import type { RenameBranchDialog } from "@/features/repository/RenameBranchDialog";
import { RenameBranchHost } from "@/features/repository/RenameBranchHost";
import {
  forgePrsOnRemoteBranch,
  forgeStatus,
  getSecret,
  gitBranchAhead,
  gitBranches,
  gitDefaultBranch,
  gitRemoteBranches,
  gitRemoteRenameCheck,
  gitRemotes,
  gitStashCount,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import type { Branch } from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

type DialogProps = ComponentProps<typeof RenameBranchDialog>;
/** What the dialog was last given, by whichever host renders it. */
const seen = vi.hoisted(() => ({ props: null as unknown }));
vi.mock("@/features/repository/RenameBranchDialog", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/repository/RenameBranchDialog")
    >();
  return {
    ...actual,
    RenameBranchDialog: (props: DialogProps) => {
      seen.props = props;
      return <actual.RenameBranchDialog {...props} />;
    },
  };
});

// The remote rename callee is reached only through its spy: publish-hold-routes
// lets no file but its one hook import it by name.
const renameSpy = vi.hoisted(() => vi.fn());
const renameRemoteSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitBranchAhead: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitStashCount: vi.fn(),
  gitOpState: vi.fn(() => new Promise(() => undefined)),
  readRepoBranchRules: vi.fn(),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
  gitRemoteRenameCheck: vi.fn(),
  forgePrsOnRemoteBranch: vi.fn(),
  gitRenameBranch: renameSpy,
  gitRenameBranchRemote: renameRemoteSpy,
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));

const REPO = "C:/repos/ren-host";
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: () => `${REPO}/.git`,
  repoIdentityStrict: async () => `${REPO}/.git`,
}));

const TIP = "a".repeat(40);

afterAll(() => expect(unmockedCommands).toEqual([]));

const row = (name: string, over: Partial<Branch> = {}): Branch => ({
  name,
  isCurrent: false,
  upstream: `origin/${name}`,
  lastCommitDate: "2026-12-01T10:00:00Z",
  archived: false,
  upstreamAhead: 1,
  upstreamBehind: 0,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamRemoteRef: `refs/heads/${name}`,
  keepLocal: false,
  upstreamIsRemoteDefault: false,
  ...over,
});

let rows: Branch[];

beforeEach(() => {
  vi.clearAllMocks();
  seen.props = null;
  rows = [row("main"), row("feat", { isCurrent: true }), row("old")];
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(getSecret).mockResolvedValue("a-saved-key");
  vi.mocked(gitStatus).mockResolvedValue({
    branch: {
      name: "feat",
      detached: false,
      oid: TIP,
      upstream: "origin/feat",
      ahead: 0,
      behind: 0,
      upstreamGone: false,
      upstreamRemote: "origin",
      upstreamBranch: "feat",
      pushNameMismatch: false,
      upstreamIsRemoteDefault: null,
      pushRemote: "origin",
      pushBranch: "feat",
    },
    entries: [{ path: "a.ts", unstaged: "modified" }],
  } as never);
  vi.mocked(gitBranches).mockImplementation(async () => rows);
  vi.mocked(gitRemotes).mockResolvedValue(["origin", "fork"]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([
    {
      name: "main",
      remote: "origin",
      lastCommitDate: "2026-12-01T10:00:00Z",
    },
  ]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranchAhead).mockResolvedValue([
    { subject: "Add parser" },
  ] as never);
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(listUserWorktrees).mockResolvedValue([]);
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  vi.mocked(gitRemoteRenameCheck).mockResolvedValue({
    status: "clear",
    oldTip: TIP,
  });
  vi.mocked(forgePrsOnRemoteBranch).mockResolvedValue({
    status: "checked",
    provider: "github",
    items: [],
    unchecked: [],
  });
  renameSpy.mockResolvedValue({ warning: null });
  renameRemoteSpy.mockResolvedValue({ status: "renamed", warning: null });
  useUiStore.setState({ repoPath: REPO });
});

function mountWith(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
}

const shown = () => seen.props as DialogProps;

/** The dialog's data props once its lookup answered. */
async function settledProps() {
  await waitFor(() => {
    expect(shown().committedStatus).toBe("ready");
    expect(shown().committedFallback).not.toBeNull();
    expect(shown().entries).toHaveLength(1);
  });
  const { onClose, onOpenSettings, ...data } = shown();
  expect(onOpenSettings).toBe(useUiStore.getState().openSettings);
  return data;
}

describe("the rename dialog outside the branch menu", () => {
  const CASES: [string, Partial<Branch>, DialogProps["remoteRename"]][] = [
    ["a tracked branch", {}, { remote: "origin", blocked: null }],
    [
      "no upstream",
      { upstream: null, upstreamRemote: null, upstreamRemoteRef: null },
      null,
    ],
    ["a gone upstream", { upstreamGone: true }, null],
    [
      "an upstream of another name",
      { upstream: "origin/topic", upstreamRemoteRef: "refs/heads/topic" },
      null,
    ],
    ["a local upstream", { upstreamRemote: "." }, null],
    ["an unlisted remote", { upstreamRemote: "away" }, null],
    [
      "the remote's default",
      { upstreamIsRemoteDefault: true },
      { remote: "origin", blocked: "remoteDefault" },
    ],
    [
      "a kept-local branch",
      { keepLocal: true },
      { remote: "origin", blocked: "keepLocal" },
    ],
    [
      "a push to another remote",
      { namedPushRemote: "fork", namedPushBranch: "feat" },
      { remote: "origin", blocked: "pushesElsewhere", pushRemote: "fork" },
    ],
  ];

  it.each(CASES)(
    "gets what the branch menu gives it: %s",
    async (_, over, offer) => {
      rows = [row("main"), row("feat", { isCurrent: true, ...over })];
      mountWith(<BranchSwitcher repoPath={REPO} />);
      await screen.findByRole("button", { name: /^feat/ });
      act(() => {
        dispatchAction("rename-branch");
      });
      const fromMenu = await settledProps();
      cleanup();
      seen.props = null;
      mountWith(
        <RenameBranchHost
          repoPath={REPO}
          branch="feat"
          onClose={() => undefined}
        />,
      );
      const fromHost = await settledProps();
      expect(fromHost).toEqual({ ...fromMenu, note: undefined });
      expect(fromHost.remoteRename).toEqual(offer);
      expect(fromHost.target).toBe("feat");
    },
  );

  it("compares a branch that isn't checked out by its own commits", async () => {
    mountWith(
      <RenameBranchHost
        repoPath={REPO}
        branch="old"
        onClose={() => undefined}
      />,
    );
    const props = await settledProps();
    expect(props.currentName).toBe("feat");
    expect(props.committedRev).toBe("refs/heads/old");
    expect(props.targetUpstream).toEqual({ remote: "origin", branch: "old" });
    expect(vi.mocked(gitBranchAhead).mock.calls).toEqual([
      [REPO, "refs/remotes/origin/main", "refs/heads/old"],
    ]);
  });

  /** The host as an opener holds it: a close drops the branch. */
  function Opener(props: { branch: string | null; note?: string }) {
    const [branch, setBranch] = useState(props.branch);
    return (
      <RenameBranchHost
        repoPath={REPO}
        branch={branch}
        note={props.note}
        onClose={() => setBranch(null)}
      />
    );
  }

  it("stays closed, with no remote listing and no log walk, without a branch", async () => {
    mountWith(<Opener branch={null} />);
    await waitFor(() => expect(shown().currentName).toBe("feat"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(gitRemoteBranches).not.toHaveBeenCalled();
    expect(gitBranchAhead).not.toHaveBeenCalled();
  });

  it("hands the dialog no committed work while AI is hidden", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...structuredClone(DEFAULT_SETTINGS),
      hideAi: true,
    });
    mountWith(<Opener branch="old" />);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    await waitFor(() => expect(shown().aiEnabled).toBe(false));
    expect(shown().committedFallback).toBeNull();
    expect(shown().committedStatus).toBe("ready");
  });

  async function typeName(name: string) {
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog");
    const box = await within(dialog).findByRole("checkbox", {
      name: "Also rename on origin",
    });
    const field = within(dialog).getByLabelText("New name");
    await user.clear(field);
    await user.type(field, name);
    return { user, box };
  }

  it("shows the note, renames the branch here and closes", async () => {
    mountWith(<Opener branch="old" note="It keeps working on this branch." />);
    const { user } = await typeName("fresh");
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
      "Renames old. It keeps working on this branch. old tracks origin/old.",
    );
    await user.click(screen.getByRole("button", { name: /Rename$/ }));
    await waitFor(() =>
      expect(renameSpy.mock.calls).toEqual([[REPO, "old", "fresh"]]),
    );
    expect(renameRemoteSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("renames it on the remote too when the box is ticked", async () => {
    mountWith(<Opener branch="old" />);
    const { user, box } = await typeName("fresh");
    await user.click(box);
    await screen.findByText(
      /^Pushes fresh to origin, then deletes origin\//,
      undefined,
      { timeout: 4000 },
    );
    await user.click(screen.getByRole("button", { name: /Rename$/ }));
    await waitFor(() =>
      expect(renameRemoteSpy.mock.calls).toEqual([
        [REPO, "old", "fresh", "origin", TIP],
      ]),
    );
    expect(renameSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
