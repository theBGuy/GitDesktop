import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
import { presentError } from "@/lib/error-summary";
import {
  forgeStatus,
  getSecret,
  gitBranchDivergence,
  gitBranches,
  gitBranchRewriteStatus,
  gitDefaultBranch,
  gitMergeAncestry,
  gitRebase,
  gitRebaseAutostash,
  gitRemoteBranches,
  gitRemotes,
  gitStashCount,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import type {
  Branch,
  BranchAncestry,
  BranchHead,
  RebasePin,
} from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { getTransport, installTransport } from "@/lib/transport";
import { unmockedCommands } from "./setup";

// The switcher harness of branch-switcher-start-point.test.tsx, plus the
// picker's shared-history read and the two rebase writes.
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
  gitMergeAncestry: vi.fn(),
  gitRebase: vi.fn(),
  gitRebaseAutostash: vi.fn(),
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

const REPO = "C:/repos/pin";
const HEAD_OID = "abcdef0123456789abcdef0123456789abcdef01";
const HEAD_MOVED =
  "HEAD moved while the dialog was open — nothing was rebased.";
const ONTO_MISSING = "alien no longer exists. Pick another branch.";
const ONTO_MOVED =
  "alien changed while the dialog was open — nothing was rebased.";

// The verdict as the backend sends it, pin included.
const PIN_JSON = `{"headBranch":"main","headTip":"${HEAD_OID}","ontoTip":"${"b".repeat(40)}"}`;
const PIN = JSON.parse(PIN_JSON) as RebasePin;
const UNRELATED = JSON.parse(
  `{"status":"unrelated","replayCount":3,"shallow":false,"pin":${PIN_JSON}}`,
) as BranchAncestry;
const RELATED = JSON.parse('{"status":"related"}') as BranchAncestry;

// Rejections shaped as the IPC sends them: plain objects, never an Error.
const DIRTY = {
  kind: "git",
  message: "git rebase failed",
  stderr: "error: cannot rebase: You have unstaged changes.",
};
const stale = (reason: string) => ({
  kind: "command",
  message: `REBASE_PIN_STALE:${reason}`,
});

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

function row(name: string, isCurrent: boolean): Branch {
  return {
    name,
    isCurrent,
    upstream: null,
    lastCommitDate: "2026-11-01T10:00:00Z",
    archived: false,
    upstreamAhead: 0,
    upstreamBehind: 0,
    upstreamGone: false,
    upstreamRemote: null,
    upstreamRemoteRef: null,
    keepLocal: false,
    upstreamIsRemoteDefault: false,
  } as Branch;
}

const HEAD = {
  name: "main",
  detached: false,
  oid: HEAD_OID,
  upstream: null,
  ahead: 0,
  behind: 0,
  upstreamGone: false,
  upstreamRemote: null,
  upstreamBranch: null,
  pushNameMismatch: false,
  upstreamIsRemoteDefault: null,
  pushRemote: null,
  pushBranch: null,
} as unknown as BranchHead;

let ancestry: BranchAncestry;
let info: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
let success: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  ancestry = UNRELATED;
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: HEAD,
    entries: [],
  }));
  vi.mocked(gitBranches).mockImplementation(async () => [
    row("main", true),
    row("alien", false),
  ]);
  vi.mocked(gitRemotes).mockResolvedValue([]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranchDivergence).mockResolvedValue([]);
  vi.mocked(gitBranchRewriteStatus).mockResolvedValue({
    remoteRewritten: null,
    localOnly: 0,
    remoteOnly: 0,
    patchEqual: 0,
    upstream: null,
    upstreamTip: null,
    localTip: null,
  });
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  vi.mocked(listUserWorktrees).mockResolvedValue([]);
  vi.mocked(gitMergeAncestry).mockImplementation(async () => ancestry);
  vi.mocked(gitRebase).mockResolvedValue(undefined);
  vi.mocked(gitRebaseAutostash).mockResolvedValue({ kind: "reapplied" });
  info = vi.spyOn(toast, "info");
  error = vi.spyOn(toast, "error");
  success = vi.spyOn(toast, "success");
  useUiStore.setState({ repoPath: REPO });
});
afterEach(() => {
  info.mockRestore();
  error.mockRestore();
  success.mockRestore();
  if (useConfirm.getState().request) useConfirm.getState().answer(false);
});

/** Renders the switcher, opens the Rebase picker on `alien` and presses its
 *  Rebase, answering the no-shared-history confirm when one is asked. */
async function pressRebase() {
  const user = userEvent.setup();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <BranchSwitcher repoPath={REPO} />
    </QueryClientProvider>,
  );
  // The action stays disabled until the branch list has read another branch.
  await waitFor(() => {
    act(() => dispatchAction("rebase-current"));
    expect(screen.getByText("Rebase main onto")).toBeInTheDocument();
  });
  const picker = screen
    .getAllByRole("dialog")
    .find((d) => d.textContent?.includes("Rebase main onto")) as HTMLElement;
  await waitFor(() =>
    expect(
      within(picker).getByRole("combobox", { name: "Branch" }),
    ).toHaveTextContent("alien"),
  );
  await waitFor(() => expect(gitMergeAncestry).toHaveBeenCalled());
  await user.click(within(picker).getByRole("button", { name: "Rebase" }));
  if (ancestry.status === "unrelated") {
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    act(() => useConfirm.getState().answer(true));
  }
  return { user };
}

const stashPrompt = () =>
  screen.findByRole("button", { name: "Stash and reapply" });

describe("a confirmed Rebase sends the verdict's pin", () => {
  it("passes the pin to the plain run", async () => {
    await pressRebase();
    await waitFor(() => expect(gitRebase).toHaveBeenCalledTimes(1));
    expect(gitRebase).toHaveBeenCalledWith(REPO, "alien", PIN);
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith("Rebased onto alien"),
    );
  });

  it("passes the same pin to the stash-and-retry run", async () => {
    vi.mocked(gitRebase).mockRejectedValue(DIRTY);
    const { user } = await pressRebase();
    await user.click(await stashPrompt());
    await waitFor(() => expect(gitRebaseAutostash).toHaveBeenCalledTimes(1));
    expect(gitRebaseAutostash).toHaveBeenCalledWith(REPO, "alien", PIN);
  });

  it("sends no pin for a related pick", async () => {
    ancestry = RELATED;
    await pressRebase();
    await waitFor(() => expect(gitRebase).toHaveBeenCalledTimes(1));
    expect(gitRebase).toHaveBeenCalledWith(REPO, "alien", undefined);
    expect(useConfirm.getState().request).toBeNull();
  });
});

describe("a stale pin's refusal", () => {
  it.each([
    ["head", "info", HEAD_MOVED],
    ["onto-moved", "info", ONTO_MOVED],
    ["onto-missing", "error", ONTO_MISSING],
  ] as const)(
    "from the plain run (%s) shows its line and no raw error",
    async (reason, kind, text) => {
      vi.mocked(gitRebase).mockRejectedValue(stale(reason));
      await pressRebase();
      const spy = kind === "info" ? info : error;
      await waitFor(() => expect(spy).toHaveBeenCalledWith(text));
      expect(error).toHaveBeenCalledTimes(kind === "error" ? 1 : 0);
      expect(gitRebaseAutostash).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("button", { name: "Stash and reapply" }),
      ).toBeNull();
    },
  );

  it("from the stash-and-retry run shows the HEAD-moved line and no raw error", async () => {
    vi.mocked(gitRebase).mockRejectedValue(DIRTY);
    vi.mocked(gitRebaseAutostash).mockRejectedValue(stale("head"));
    const { user } = await pressRebase();
    await user.click(await stashPrompt());
    await waitFor(() => expect(info).toHaveBeenCalledWith(HEAD_MOVED));
    expect(gitRebaseAutostash).toHaveBeenCalledWith(REPO, "alien", PIN);
    expect(error).not.toHaveBeenCalled();
  });

  it("from the stash-and-retry run shows the onto-moved line and no raw error", async () => {
    vi.mocked(gitRebase).mockRejectedValue(DIRTY);
    vi.mocked(gitRebaseAutostash).mockRejectedValue(stale("onto-moved"));
    const { user } = await pressRebase();
    await user.click(await stashPrompt());
    await waitFor(() => expect(info).toHaveBeenCalledWith(ONTO_MOVED));
    expect(gitRebaseAutostash).toHaveBeenCalledWith(REPO, "alien", PIN);
    expect(error).not.toHaveBeenCalled();
  });

  it("from the stash-and-retry run shows the onto-missing line once", async () => {
    vi.mocked(gitRebase).mockRejectedValue(DIRTY);
    vi.mocked(gitRebaseAutostash).mockRejectedValue(stale("onto-missing"));
    const { user } = await pressRebase();
    await user.click(await stashPrompt());
    await waitFor(() => expect(error).toHaveBeenCalledWith(ONTO_MISSING));
    expect(gitRebaseAutostash).toHaveBeenCalledWith(REPO, "alien", PIN);
    expect(error).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
  });
});

describe("an error that only quotes the marker is no refusal", () => {
  it("a conflict whose report quotes a refusal shows the conflict", async () => {
    const report =
      'error: could not apply abc1234... fix REBASE_PIN_STALE:head\nhint: Resolve all conflicts manually, then run "git rebase --continue".';
    expect(report).toContain("REBASE_PIN_STALE:head");
    vi.mocked(gitRebase).mockRejectedValue({
      kind: "conflict",
      op: "rebase",
      paths: ["f.txt"],
      report,
      message: report,
    });
    await pressRebase();
    await waitFor(() =>
      expect(info.mock.calls.length + error.mock.calls.length).toBe(1),
    );
    expect(info).not.toHaveBeenCalledWith(HEAD_MOVED);
    expect(error).toHaveBeenCalledWith(
      "Rebase paused — resolve the conflicts, then continue.",
      expect.anything(),
    );
    expect(
      screen.queryByRole("button", { name: "Stash and reapply" }),
    ).toBeNull();
  });

  it("a command error with the marker after other text takes the error path", async () => {
    const e = { kind: "command", message: "error: REBASE_PIN_STALE:head" };
    vi.mocked(gitRebase).mockRejectedValue(e);
    await pressRebase();
    await waitFor(() =>
      expect(info.mock.calls.length + error.mock.calls.length).toBe(1),
    );
    expect(info).not.toHaveBeenCalledWith(HEAD_MOVED);
    expect(error).toHaveBeenCalledWith(
      presentError(e).summary,
      expect.anything(),
    );
  });

  it("a command error whose reason only starts with one takes the error path", async () => {
    const e = { kind: "command", message: "REBASE_PIN_STALE:head2" };
    vi.mocked(gitRebase).mockRejectedValue(e);
    await pressRebase();
    await waitFor(() =>
      expect(info.mock.calls.length + error.mock.calls.length).toBe(1),
    );
    expect(info).not.toHaveBeenCalledWith(HEAD_MOVED);
    expect(error).toHaveBeenCalledWith(
      presentError(e).summary,
      expect.anything(),
    );
  });

  it("an unknown reason takes the error path", async () => {
    const e = stale("tree");
    vi.mocked(gitRebase).mockRejectedValue(e);
    await pressRebase();
    await waitFor(() =>
      expect(info.mock.calls.length + error.mock.calls.length).toBe(1),
    );
    expect(info).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      presentError(e).summary,
      expect.anything(),
    );
  });
});

describe("with Always stash and reapply saved", () => {
  beforeEach(() => {
    vi.mocked(loadSettings).mockImplementation(async () => ({
      ...structuredClone(DEFAULT_SETTINGS),
      autoStashOnPull: true,
    }));
  });

  it("runs the stash route at once with the same pin", async () => {
    vi.mocked(gitRebase).mockRejectedValue(DIRTY);
    await pressRebase();
    await waitFor(() => expect(gitRebaseAutostash).toHaveBeenCalledTimes(1));
    expect(gitRebaseAutostash).toHaveBeenCalledWith(REPO, "alien", PIN);
    expect(
      screen.queryByRole("button", { name: "Stash and reapply" }),
    ).toBeNull();
  });

  it("shows the HEAD-moved line for a stale pin and no raw error", async () => {
    vi.mocked(gitRebase).mockRejectedValue(DIRTY);
    vi.mocked(gitRebaseAutostash).mockRejectedValue(stale("head"));
    await pressRebase();
    await waitFor(() => expect(info).toHaveBeenCalledWith(HEAD_MOVED));
    expect(gitRebaseAutostash).toHaveBeenCalledWith(REPO, "alien", PIN);
    expect(error).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Stash and reapply" }),
    ).toBeNull();
  });
});

// Every test above mocks the api module, so only this level sees whether a
// wrapper hands the pin to the transport, which is all the backend reads.
describe("the rebase wrappers' wire arguments", () => {
  async function record(run: () => Promise<unknown>) {
    const previous = getTransport();
    const calls: { cmd: string; args: unknown }[] = [];
    installTransport({
      invoke: async (cmd: string, args?: unknown) => {
        calls.push({ cmd, args });
        return undefined;
      },
    } as Parameters<typeof installTransport>[0]);
    try {
      await run();
    } finally {
      installTransport(previous);
    }
    return calls;
  }

  it.each([
    ["git_rebase", "branches"],
    ["git_rebase_autostash", "sync"],
  ] as const)("%s sends the pin, or null without one", async (cmd, leaf) => {
    // The real wrapper, from its leaf module: the barrel mock doesn't reach it.
    const wrapper =
      leaf === "branches"
        ? (
            await vi.importActual<typeof import("@/lib/git/api/branches")>(
              "@/lib/git/api/branches",
            )
          ).gitRebase
        : (
            await vi.importActual<typeof import("@/lib/git/api/sync")>(
              "@/lib/git/api/sync",
            )
          ).gitRebaseAutostash;
    const pinned = await record(() => wrapper(REPO, "alien", PIN));
    expect(pinned).toEqual([
      { cmd, args: { repoPath: REPO, branch: "alien", pin: PIN } },
    ]);
    const bare = await record(() => wrapper(REPO, "alien"));
    expect(bare).toEqual([
      { cmd, args: { repoPath: REPO, branch: "alien", pin: null } },
    ]);
  });
});
