// What a session's header does with the branch once it has a name: pushes it, renames it, opens
// its pull request, and finds it again after a rename elsewhere. Over the real store and the
// real push hook; the api and git answer when told.
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import type { BranchWish, SessionSummary } from "@/features/agent/contract";
import { Header } from "@/features/agent/conversation/Header";
import { fits } from "@/features/agent/conversation/whole";
import { AgentDialogsHost } from "@/features/agent/dialogs/AgentDialogsHost";
import { useAgentStore } from "@/features/agent/store";
import { useAgentDialogs } from "@/features/agent/store/dialogs";
import { useGoneFolders } from "@/features/agent/store/folders";
import { useBranchFollow } from "@/features/agent/store/use-branch-follow";
import { createAiClient } from "@/lib/ai/client";
import {
  forgeStatus,
  gitBranches,
  gitRemoteBranches,
  gitRemotes,
  gitStatus,
} from "@/lib/git/api";
import {
  beginHeaderDetection,
  branchesOptions,
  endHeaderDetection,
} from "@/lib/git/queries";
import type { Branch, ForgeStatus } from "@/lib/git/types";
import { hasEligibleHandler } from "@/lib/hotkeys/handler-registry";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import type { ActionId } from "@/lib/hotkeys/registry";
import type { PrAudit } from "@/lib/pulls/audit";
import { queryClient } from "@/lib/query-client";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { usePrCreateStore } from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";
import {
  callsOf,
  fake,
  freshFake,
  commitsAre as harnessCommitsAre,
  holdFade,
  OF,
  saidIn,
  settle,
  settledAs,
} from "./fixtures/agent/store-harness";
import {
  OTHER_REPO,
  REPO,
  summary,
  worktree,
} from "./fixtures/agent/summaries";

const { audits, pushSpy, renameHost } = vi.hoisted(() => ({
  audits: new Map<string, unknown>(),
  pushSpy: vi.fn(),
  renameHost: {
    props: undefined as
      | { branch: string | null; note?: string; onClose: () => void }
      | undefined,
  },
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({}));
vi.mock("@/features/repository/RenameBranchHost", async (original) => ({
  ...(await original<
    typeof import("@/features/repository/RenameBranchHost")
  >()),
  RenameBranchHost: (props: NonNullable<typeof renameHost.props>) => {
    renameHost.props = props;
    return null;
  },
}));
vi.mock("@/lib/pulls/audit", async (original) => ({
  ...(await original<typeof import("@/lib/pulls/audit")>()),
  usePrAuditByBranch: () => audits,
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
}));
vi.mock("@/lib/settings/queries", async (original) => ({
  ...(await original<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => true,
  useAiConfigured: () => true,
}));
vi.mock("@/lib/ai/client", async (original) => ({
  ...(await original<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitStatus: vi.fn(),
  gitPush: pushSpy,
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

const TIP = "c".repeat(40);
const NAMED = "fix/upload";
const WORDS = { title: "Retry uploads", description: "Three times." };
/** Of the branch with a name of the user's, unless `change` says otherwise. */
const commitsAre = (change: Parameters<typeof harnessCommitsAre>[0]) =>
  harnessCommitsAre(change && { branch: NAMED, ...change });
const done = (branch = NAMED) => ({
  branch,
  head: TIP,
  joined: true,
  warning: null,
});

const status = (over: Partial<ForgeStatus> = {}): ForgeStatus => ({
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "me/shop",
  host: "github.com",
  login: "me",
  capabilities: {} as ForgeStatus["capabilities"],
  implemented: { mrCreate: true } as ForgeStatus["implemented"],
  ...over,
});

/** The session's branch, `upstreamAhead` commits ahead of its own on origin. */
const row = (upstreamAhead: number, over: Partial<Branch> = {}): Branch => ({
  name: NAMED,
  isCurrent: false,
  upstream: `origin/${NAMED}`,
  lastCommitDate: "2026-12-01T10:00:00Z",
  archived: false,
  upstreamAhead,
  upstreamBehind: 0,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamRemoteRef: `refs/heads/${NAMED}`,
  keepLocal: false,
  upstreamIsRemoteDefault: false,
  namedPushRemote: "origin",
  namedPushBranch: NAMED,
  session: "a",
  ...over,
});
const NOT_THERE = { upstream: null, upstreamRemote: null };
const ON_FORK = {
  upstream: `fork/${NAMED}`,
  upstreamRemote: "fork",
  namedPushRemote: "fork",
};
const branchesAre = (...rows: Branch[]) =>
  vi.mocked(gitBranches).mockResolvedValue(rows);

const CLEAN = { files: 0, additions: 0, deletions: 0 };
const session = (change: Partial<SessionSummary> = {}) =>
  summary("a", {
    title: "Retry failed uploads",
    changes: CLEAN,
    workspace: { ...worktree("a"), branch: NAMED, base: "a".repeat(40) },
    ...change,
  });
const under = (branch: string) =>
  session({ workspace: { ...session().workspace, branch } });
const upsert = (...sessions: SessionSummary[]) =>
  useAgentStore.setState(({ summaries }) => ({
    summaries: {
      ...summaries,
      ...Object.fromEntries(sessions.map((one) => [one.id, one])),
    },
  }));

const pull = (
  state: PrAudit["state"] = "open",
  label = "#128",
  lens: "origin" | "upstream" = "origin",
): PrAudit => ({
  state,
  label,
  pull: { kind: "remote", number: 128, lens, headSha: null },
});
const local = (state: PrAudit["state"]): PrAudit => ({
  state,
  label: "local",
  pull: { kind: "local", id: "l", headSha: null },
});

// Its first load can take longer than a query waits.
beforeAll(() => import("@/features/agent/dialogs/AgentDialogs"));

beforeEach(() => {
  vi.clearAllMocks();
  audits.clear();
  renameHost.props = undefined;
  queryClient.clear();
  Object.assign(fake, freshFake());
  fake.answers = {};
  commitsAre({ words: WORDS, only: WORDS });
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
  });
  useAgentStore.setState({
    summaries: {},
    open: {},
    busy: {},
    activeId: "a",
    sideId: null,
  });
  useConfirm.setState((s) => ({
    request: null,
    closesCompleted: s.closesCompleted + 1,
  }));
  useAgentDialogs.setState((s) => ({
    dialog: null,
    isSubmitting: false,
    closes: s.closes + 1,
  }));
  useGoneFolders.setState({ paths: new Set() });
  branchesAre(row(1));
  pushSpy.mockResolvedValue(undefined);
  fake.settles = async () => settledAs(NAMED);
  usePrCreateStore.setState({ byRepo: {} });
  vi.mocked(forgeStatus).mockResolvedValue(status());
  vi.mocked(gitRemotes).mockResolvedValue(["origin", "fork"]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main", oid: TIP },
    entries: [],
  } as never);
});
afterEach(() => {
  act(() => useAgentDialogs.setState({ dialog: null, isSubmitting: false }));
  vi.restoreAllMocks();
});

function Page({ narrow }: { narrow: boolean }) {
  const one = useAgentStore((s): SessionSummary | undefined => s.summaries.a);
  return (
    <>
      <div data-agent-screen="" tabIndex={-1}>
        {one && <Header repoPath={REPO} summary={one} narrow={narrow} />}
        <textarea data-agent-composer-input="" aria-label="Message" />
      </div>
      <AgentDialogsHost />
      <ConfirmDialogHost />
    </>
  );
}

/** Long enough for every read that is answered at once, and for what follows from it. */
const wait = (ms = 50) =>
  act(async () => {
    await settle();
    await new Promise((resolve) => setTimeout(resolve, ms));
    await settle();
  });

async function draw(one = session(), { narrow = false } = {}) {
  upsert(one);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={queryClient}>
      <Page narrow={narrow} />
    </QueryClientProvider>,
  );
  await wait(0);
  return user;
}
type User = Awaited<ReturnType<typeof draw>>;

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const noButton = (name: string | RegExp) =>
  expect(screen.queryByRole("button", { name })).toBeNull();
const host = () => document.querySelector("[data-agent-screen]");
const shown = () => useAgentDialogs.getState().dialog;
const isLive = (id: ActionId) =>
  hasEligibleHandler(id, ({ enabled }) => enabled);
const key = (id: ActionId) => act(async () => void dispatchAction(id));
const told = () => vi.mocked(toast.info).mock.calls;

const dialog = () => screen.queryByRole("dialog");
const titleField = () => screen.findByLabelText("Commit title");
const writes = () => callsOf("setSessionBranch").map(({ args }) => args);
const answer = (at: number, how: "resolve" | "reject", value: unknown) =>
  act(async () => {
    await callsOf("setSessionBranch")[at][how](value);
    await settle();
  });
/** Opens the Push dialog, once it has counted. */
async function openPush(one = session()) {
  const user = await openPushHeld(one);
  await ready();
  return user;
}
/** The same where the press waits for what the user does first. */
async function openPushHeld(one = session()) {
  const user = await draw(one);
  await user.click(button(/^Push \d/));
  await waitFor(() => expect(dialog()).not.toBeNull());
  return user;
}
const ready = () =>
  waitFor(() =>
    expect(button("Push")).not.toHaveAttribute("aria-disabled", "true"),
  );
const send = (user: User) => user.click(button("Push"));
const isOver = () => waitFor(() => expect(dialog()).toBeNull());

describe("the Push button", () => {
  it.each<[string, Branch[], Partial<SessionSummary>, string | null]>([
    ["one commit ahead", [row(1)], {}, "Push 1 commit"],
    ["several ahead", [row(3)], {}, "Push 3 commits"],
    ["nothing ahead", [row(0)], {}, null],
    ["never pushed", [row(1, NOT_THERE)], {}, null],
    ["gone from the remote", [row(1, { upstreamGone: true })], {}, null],
    ["a branch that isn't listed", [], {}, null],
    ["a kept session", [row(1)], { kept: true }, null],
    [
      "the app's own name",
      [row(1, { name: "gd/session/a" })],
      { workspace: worktree("a") },
      null,
    ],
    [
      "a folder that is only partly there",
      [row(1)],
      { removingSince: 1 },
      null,
    ],
  ])("shows by the branch: %s", async (_, rows, change, name) => {
    branchesAre(...rows);
    await draw(session(change));
    if (name === null) noButton(/^Push/);
    else button(name);
    expect(isLive("agent-push-branch")).toBe(name !== null);
  });

  it.each<[string, number, PrAudit | null, object, string]>([
    ["ahead, with changes", 1, null, {}, "Push 1 commit"],
    ["ahead, under a pull request", 1, pull(), {}, "Push 1 commit"],
    ["not ahead, with changes", 0, null, {}, "Create PR"],
    ["not ahead, under a pull request", 0, pull(), {}, "Keep"],
    ["ahead, with nothing of its own", 2, null, { all: 0 }, "Push 2 commits"],
    ["nothing at all", 0, null, { all: 0 }, "Keep"],
  ])(
    "leaves one primary button: %s",
    async (_, ahead, audit, commits, name) => {
      branchesAre(row(ahead));
      commitsAre(commits);
      if (audit) audits.set(NAMED, audit);
      await draw();
      await wait();
      const primary = screen
        .getAllByRole("button")
        .filter((one) => one.classList.contains("bg-primary"));
      expect(primary.map((one) => one.textContent)).toEqual([name]);
    },
  );

  it("holds Push with the push hook's reason", async () => {
    branchesAre(row(1, { upstreamBehind: 2 }));
    const user = await draw();
    const why = "GitHub has 2 commits this session doesn't have.";
    expect(button("Push 1 commit")).toHaveAccessibleDescription(why);
    await user.click(button("Push 1 commit"));
    expect(shown()).toBeNull();
    await key("agent-push-branch");
    expect(told()).toEqual([[why]]);
    expect(shown()).toBeNull();
  });

  const UNLINKED =
    "This branch isn't linked to a remote. Publish it from the branch menu.";
  it.each<[string, Partial<Branch>, PrAudit]>([
    ["no upstream, an open one", NOT_THERE, pull()],
    ["no upstream, a draft", NOT_THERE, pull("draft")],
    ["an upstream that is gone", { upstreamGone: true }, pull()],
    ["a local upstream", { upstream: "main", upstreamRemote: "." }, pull()],
  ])(
    "is held under a pull request the branch has no link to: %s",
    async (_, over, audit) => {
      branchesAre(row(0, over));
      audits.set(NAMED, audit);
      const user = await draw();
      noButton("Create PR");
      expect(button("Push")).toHaveAccessibleDescription(UNLINKED);
      expect(button("Push")).toHaveClass("bg-primary");
      await user.click(button("Push"));
      await key("agent-push-branch");
      expect(told()).toEqual([[UNLINKED]]);
      expect([shown(), pushSpy.mock.calls]).toEqual([null, []]);
    },
  );

  it.each<[string, Branch[], PrAudit, Partial<SessionSummary>]>([
    ["a merged one", [row(0, NOT_THERE)], pull("merged"), {}],
    ["a local one", [row(0, NOT_THERE)], local("open"), {}],
    ["a kept session", [row(0, NOT_THERE)], pull(), { kept: true }],
    ["a link and nothing ahead", [row(0)], pull(), {}],
    ["a branch that isn't listed", [], pull(), {}],
  ])("isn't there for %s", async (_, rows, audit, change) => {
    branchesAre(...rows);
    audits.set(NAMED, audit);
    await draw(session(change));
    noButton(/^Push/);
    expect(isLive("agent-push-branch")).toBe(false);
  });

  it.each<["origin" | "upstream", number, boolean]>([
    ["origin", 128, false],
    ["upstream", 128, false],
    // A row of the fork's parent never names its commit.
    ["upstream", 127, true],
  ])(
    "waits for the link of a pull request that was just created: %s, %i",
    async (lens, number, shows) => {
      branchesAre(row(0, NOT_THERE));
      audits.set(NAMED, pull("open", "#128", lens));
      usePrCreateStore.setState({
        byRepo: {
          [REPO.toLowerCase()]: {
            [NAMED]: { phase: "created", number, lens, head: NAMED } as never,
          },
        },
      });
      await draw();
      screen.getByRole("button", { name: "#128 open" });
      if (shows) button("Push");
      else noButton(/^Push/);
    },
  );

  it.each<[string, object, object]>([
    ["the host has answered its commit", { headSha: TIP }, {}],
    ["its create still runs", {}, { phase: "creating" }],
    ["the created one is the fork parent's", {}, { lens: "upstream" }],
  ])(
    "says that it isn't linked though one was created for it: %s",
    async (_, listed, created) => {
      branchesAre(row(0, NOT_THERE));
      const audit = pull();
      audits.set(NAMED, { ...audit, pull: { ...audit.pull, ...listed } });
      usePrCreateStore.setState({
        byRepo: {
          [REPO.toLowerCase()]: {
            [NAMED]: {
              phase: "created",
              number: 128,
              lens: "origin",
              head: NAMED,
              ...created,
            } as never,
          },
        },
      });
      await draw();
      expect(button("Push")).toHaveAccessibleDescription(UNLINKED);
    },
  );

  it("says that a branch kept local is, before that", async () => {
    branchesAre(row(0, { ...NOT_THERE, keepLocal: true }));
    audits.set(NAMED, pull());
    await draw();
    expect(button("Push")).toHaveAccessibleDescription(/kept local/i);
  });

  it("waits for the agent first", async () => {
    branchesAre(row(1, { upstreamBehind: 2 }));
    await draw(session({ phase: "running" }));
    const why = "The agent is still working.";
    for (const name of ["Push 1 commit", "Rename branch"])
      expect(button(name)).toHaveAccessibleDescription(why);
    await key("agent-push-branch");
    await key("agent-rename-branch");
    expect(told()).toEqual([[why], [why]]);
    // What runs behind a finished turn is in nobody's way here.
    act(() => upsert(session({ background: true })));
    expect(button("Rename branch")).not.toHaveAttribute("aria-disabled");
  });

  it("stays the same button while its count and the branch's name change", async () => {
    await draw();
    const own = button("Push 1 commit");
    branchesAre(row(3));
    await act(() => queryClient.invalidateQueries());
    await wait();
    expect(button("Push 3 commits")).toBe(own);
    // The session hears of the name before the list does, or after it.
    act(() => upsert(under("fix/new")));
    await wait();
    expect(button("Push 3 commits")).toBe(own);
    branchesAre(row(3, { name: "fix/newer" }));
    await act(() => queryClient.invalidateQueries());
    await wait();
    expect(button("Push 3 commits")).toBe(own);
  });
});

describe("what the Push dialog says", () => {
  const one = (place: string) => `Sends it to ${NAMED} on ${place}.`;
  const more = (place: string) => `Sends them to ${NAMED} on ${place}.`;
  const GITLAB = { provider: "gitlab" } as const;
  it.each<
    [string, Partial<ForgeStatus>, Branch, PrAudit | undefined, string, string]
  >([
    [
      "one, an open pull request",
      {},
      row(1),
      pull(),
      "Push 1 commit",
      `${one("GitHub")} Pull request #128 updates with it.`,
    ],
    [
      "several, a draft",
      {},
      row(3),
      pull("draft"),
      "Push 3 commits",
      `${more("GitHub")} Pull request #128 updates with them.`,
    ],
    [
      "one opened to the fork's parent",
      {},
      row(1),
      pull("open", "#128", "upstream"),
      "Push 1 commit",
      `${one("GitHub")} Pull request #128 updates with it.`,
    ],
    [
      "GitLab",
      GITLAB,
      row(1),
      pull("open", "!128"),
      "Push 1 commit",
      `${one("GitLab")} Merge request !128 updates with it.`,
    ],
    [
      "GitLab, several",
      GITLAB,
      row(2),
      pull("open", "!128"),
      "Push 2 commits",
      `${more("GitLab")} Merge request !128 updates with them.`,
    ],
    ["none", {}, row(1), undefined, "Push 1 commit", one("GitHub")],
    ["several, none", {}, row(2), undefined, "Push 2 commits", more("GitHub")],
    ["merged", {}, row(1), pull("merged"), "Push 1 commit", one("GitHub")],
    ["closed", {}, row(1), pull("closed"), "Push 1 commit", one("GitHub")],
    ["a local one", {}, row(1), local("open"), "Push 1 commit", one("GitHub")],
    [
      "a host nobody knows",
      { provider: null },
      row(1),
      undefined,
      "Push 1 commit",
      one("origin"),
    ],
    [
      "another remote, which the pull request isn't from",
      {},
      row(1, ON_FORK),
      pull(),
      "Push 1 commit",
      one("fork"),
    ],
  ])("%s", async (_, over, at, audit, title, text) => {
    vi.mocked(forgeStatus).mockResolvedValue(status(over));
    branchesAre(at);
    if (audit) audits.set(NAMED, audit);
    await openPush();
    expect(dialog()).toHaveAccessibleName(title);
    expect(dialog()).toHaveAccessibleDescription(text);
  });

  it("names the remote while nobody has said what the host is", async () => {
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    await openPush();
    expect(dialog()).toHaveAccessibleDescription(one("origin"));
  });

  it("waits for the branch list that was read after it opened, and counts by that", async () => {
    const user = await draw();
    let read = (_: Branch[]) => undefined as undefined;
    vi.mocked(gitBranches).mockImplementation(
      () =>
        new Promise((resolve) => {
          read = (rows) => void resolve(rows) as undefined;
        }),
    );
    await user.click(button("Push 1 commit"));
    await titleField();
    expect(dialog()).toHaveAccessibleName("Push 1 commit");
    expect(button("Push")).toHaveAccessibleDescription(
      "Counting the session's commits.",
    );
    await act(async () => void read([row(3)]));
    await ready();
    expect(dialog()).toHaveAccessibleName("Push 3 commits");
  });

  it("gives the title the focus once the commits are counted", async () => {
    await openPush();
    expect(await titleField()).toHaveValue("Retry uploads");
    await waitFor(async () => expect(await titleField()).toHaveFocus());
  });
});

describe("a press on Push", () => {
  const PUSHED = [
    REPO,
    false,
    false,
    NAMED,
    "origin",
    undefined,
    { creates: false, expectedBranch: undefined, expectedHead: undefined },
  ];

  it("sends the branch as it is where nothing changed, never by force", async () => {
    const user = await openPush();
    await send(user);
    await isOver();
    expect(writes()).toEqual([]);
    expect(pushSpy.mock.calls).toEqual([PUSHED]);
    expect(vi.mocked(toast.success).mock.calls).toEqual([
      [`Pushed 1 commit to ${NAMED}`],
    ]);
    expect(useAgentStore.getState().busy).toEqual({});
  });

  it.each([false, true])(
    "lands in the message box though its button is still there, narrow: %s",
    async (narrow) => {
      let read = () => undefined as undefined;
      pushSpy.mockImplementation(async () => {
        vi.mocked(gitBranches).mockImplementation(
          () =>
            new Promise((resolve) => {
              read = () => void resolve([row(0)]) as undefined;
            }),
        );
      });
      const user = await draw(session(), { narrow });
      if (narrow) {
        await user.click(button("More actions"));
        await user.click(
          await screen.findByRole("menuitem", { name: "Push 1 commit" }),
        );
      } else await user.click(button("Push 1 commit"));
      await waitFor(() => expect(dialog()).not.toBeNull());
      await ready();
      await send(user);
      await isOver();
      button(narrow ? "More actions" : "Push 1 commit");
      const box = screen.getByRole("textbox", { name: "Message" });
      await waitFor(() => expect(box).toHaveFocus());
      await act(async () => void read());
      await wait();
      noButton(/^Push/);
      expect(box).toHaveFocus();
    },
  );

  it.each([1, 3])(
    "asks for a title that nobody wrote, and sends it then: %s",
    async (count) => {
      branchesAre(row(count));
      commitsAre({ count, all: count, words: null, only: null });
      const user = await openPushHeld();
      await waitFor(async () => expect(await titleField()).toHaveFocus());
      expect(await titleField()).toHaveValue("");
      await waitFor(() =>
        expect(button("Push")).toHaveAccessibleDescription("Required"),
      );
      expect(await titleField()).toBeValid();
      expect(await titleField()).not.toHaveAccessibleDescription();
      await user.keyboard("{Enter}");
      await waitFor(async () =>
        expect(await titleField()).toHaveAccessibleDescription("Required"),
      );
      expect(await titleField()).toHaveFocus();
      expect([writes(), pushSpy.mock.calls]).toEqual([[], []]);
      await user.keyboard("Retry");
      await ready();
      await send(user);
      branchesAre(row(1));
      await answer(0, "resolve", done());
      await isOver();
      expect(writes()).toEqual([
        ["a", { join: { title: "Retry", description: "", of: OF } }],
      ]);
      expect(pushSpy).toHaveBeenCalledOnce();
    },
  );

  it("drops empty words without a question, and asks over typed ones", async () => {
    commitsAre({ words: null, only: null });
    const user = await openPushHeld();
    await titleField();
    await user.click(button("Cancel"));
    await isOver();
    expect(useConfirm.getState().request).toBeNull();
    await user.click(button(/^Push \d/));
    await user.type(await titleField(), "Retry");
    await user.click(button("Cancel"));
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    expect(shown()).not.toBeNull();
  });

  it("writes the one commit first, then sends what the branch has by then", async () => {
    branchesAre(row(3));
    commitsAre({ count: 3, all: 3, words: null });
    let land = () => undefined as undefined;
    pushSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          land = () => void resolve(undefined) as undefined;
        }),
    );
    const user = await openPushHeld();
    await user.type(await titleField(), "Retry uploads");
    await ready();
    const seen: unknown[] = [];
    const stop = useAgentStore.subscribe(({ busy }, was) => {
      if (busy !== was.busy) seen.push(busy.a ?? null);
    });
    await send(user);
    expect(writes()).toEqual([
      ["a", { join: { title: "Retry uploads", description: "", of: OF } }],
    ]);
    expect(pushSpy).not.toHaveBeenCalled();
    const running = button(/Push$/);
    for (const held of [running, button("Cancel")])
      expect(held).toHaveAccessibleDescription("Updating the branch…");
    branchesAre(row(1));
    await answer(0, "resolve", done());
    await waitFor(() => expect(pushSpy.mock.calls).toEqual([PUSHED]));
    expect(button("Cancel")).toHaveAccessibleDescription("Pushing…");
    expect(screen.getByRole("banner", { hidden: true })).toHaveTextContent(
      "Pushing",
    );
    await act(async () => void land());
    await isOver();
    stop();
    expect(seen).toEqual(["name", "push", null]);
    expect(vi.mocked(toast.success).mock.calls).toEqual([
      [`Pushed 1 commit to ${NAMED}`],
    ]);
  });

  it("joins one commit beside uncommitted work, and none for all of several", async () => {
    const user = await openPush(session({ notCommitted: "It can't." }));
    await send(user);
    expect(writes()).toEqual([["a", { join: { ...WORDS, of: OF } }]]);
    await answer(0, "resolve", done());
    await isOver();
    branchesAre(row(2));
    commitsAre({ count: 2, all: 2, words: null });
    await act(() => queryClient.invalidateQueries());
    await wait();
    act(() => upsert(session()));
    await user.click(button("Push 2 commits"));
    await user.click(
      await screen.findByRole("radio", { name: "All 2 commits" }),
    );
    await ready();
    await send(user);
    await isOver();
    expect(writes()).toHaveLength(1);
    expect(vi.mocked(toast.success).mock.lastCall).toEqual([
      `Pushed 2 commits to ${NAMED}`,
    ]);
  });

  it("pushes again without rewriting", async () => {
    pushSpy.mockRejectedValueOnce(new Error("remote rejected"));
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    await answer(0, "resolve", done());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^The commit has its new words, but the push didn't work\.$/,
    );
    expect(toast.error).toHaveBeenCalledOnce();
    // They are the commit's by now, whatever a later read says.
    expect(await titleField()).toHaveValue("Retry uploads again");
    expect(await titleField()).toHaveAttribute("readonly");
    noButton(/^Generate/);
    await ready();
    await send(user);
    expect(writes()).toHaveLength(1);
    await isOver();
    expect(pushSpy).toHaveBeenCalledTimes(2);
    expect(useConfirm.getState().request).toBeNull();
  });

  it("stays open with the words editable when a push alone failed, which said why", async () => {
    pushSpy.mockRejectedValueOnce(new Error("remote rejected"));
    const user = await openPush();
    await send(user);
    await ready();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toast.error).toHaveBeenCalledOnce();
    expect(await titleField()).not.toHaveAttribute("readonly");
  });

  it("leaves a commit that nobody gave words as it is once Git refused the new title", async () => {
    commitsAre({ words: null, only: null });
    const user = await openPushHeld();
    await waitFor(async () => expect(await titleField()).toHaveFocus());
    expect(
      screen.getByRole("radio", { name: "With a new title" }),
    ).toBeChecked();
    await user.keyboard("Retry");
    await ready();
    await send(user);
    await answer(0, "reject", {
      kind: "git",
      code: 1,
      message: "hook: refused",
      stderr: "hook: refused",
    });
    await screen.findByRole("alert");
    await user.click(screen.getByRole("radio", { name: "As it is" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    await ready();
    await send(user);
    await isOver();
    expect(writes()).toHaveLength(1);
    expect(pushSpy.mock.calls).toEqual([PUSHED]);
  });

  it("offers no such choice for a commit with words", async () => {
    await openPush();
    await titleField();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("says first that nothing was pushed when Git refuses the one commit", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    await answer(0, "reject", {
      kind: "git",
      code: 1,
      message: "hook: refused",
      stderr: "hook: refused",
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Nothing was pushed: Git refused the commit. hook: refused",
    );
    expect(pushSpy).not.toHaveBeenCalled();
    expect(await titleField()).toHaveValue("Retry uploads again");
    expect(await titleField()).not.toHaveAttribute("readonly");
  });

  it.each([
    ["a push that Git refused after it", { kind: "git", code: 1 }],
    ["one that failed otherwise", { kind: "git", code: 128 }],
  ])("doesn't say that of %s", async (_, error) => {
    pushSpy.mockRejectedValueOnce({ ...error, message: "no", stderr: "no" });
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    await answer(0, "resolve", done());
    expect(await screen.findByRole("alert")).not.toHaveTextContent(
      "Nothing was pushed",
    );
  });

  it("rewrites nothing when the branch fell behind while the dialog was open", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    const push = button("Push");
    // The list has it, and the button that is pressed doesn't yet.
    await act(async () => {
      queryClient.setQueryData(branchesOptions(REPO).queryKey, [
        row(1, { upstreamBehind: 1 }),
      ]);
      fireEvent.click(push);
      await settle();
    });
    expect([writes(), pushSpy.mock.calls]).toEqual([[], []]);
    const why = "GitHub has 1 commit this session doesn't have.";
    expect(await screen.findByRole("alert")).toHaveTextContent(why);
    await waitFor(() => expect(push).toHaveAccessibleDescription(why));
    expect(await titleField()).toHaveValue("Retry uploads again");
  });

  const MORE =
    "This session's work changed since you opened this. Look at it, then push again.";
  const CHANGED = {
    kind: "agentSession",
    code: "changedSince",
    message:
      "This session's work changed since you opened this. Look at it, then try again.",
  };
  it("sends nothing where its work isn't what it showed, until it shows that", async () => {
    branchesAre(row(3));
    commitsAre({ count: 3, all: 3, words: null });
    const user = await openPushHeld();
    await user.type(await titleField(), "Retry uploads");
    await ready();
    await send(user);
    const join = { title: "Retry uploads", description: "" };
    expect(writes()).toEqual([["a", { join: { ...join, of: OF } }]]);
    branchesAre(row(4));
    const tip = "d".repeat(40);
    commitsAre({ count: 4, all: 4, words: null, tip });
    await answer(0, "reject", CHANGED);
    expect((await screen.findByRole("alert")).textContent).toBe(MORE);
    expect(pushSpy).not.toHaveBeenCalled();
    await screen.findByRole("radio", { name: "All 4 commits" });
    expect(await titleField()).toHaveValue("Retry uploads");
    expect(await titleField()).not.toHaveAttribute("readonly");
    await ready();
    await send(user);
    expect(writes().slice(1)).toEqual([
      ["a", { join: { ...join, of: { ...OF, tip } } }],
    ]);
    await answer(1, "resolve", done());
    await isOver();
    expect(pushSpy).toHaveBeenCalledOnce();
  });

  const STAGED =
    "Files that are staged in this session's folder go into this commit too.";
  it.each<[string, string | null]>([
    ["nothing", null],
    ["another file", "s1"],
  ])(
    "says which staged files it told of, and tells of new ones beside %s",
    async (_, staged) => {
      commitsAre({ words: WORDS, only: WORDS, staged });
      const user = await openPush();
      await titleField();
      expect(screen.queryByText(STAGED)).toBeNull();
      await user.type(await titleField(), " again");
      if (staged)
        expect(await titleField()).toHaveAccessibleDescription(STAGED);
      else expect(screen.queryByText(STAGED)).toBeNull();
      const sent = () =>
        writes().map(([, how]) => (how as BranchWish).join?.of.staged);
      await send(user);
      expect(sent()).toEqual([staged]);
      commitsAre({ words: WORDS, only: WORDS, staged: "s2" });
      await answer(0, "reject", CHANGED);
      expect(await screen.findByRole("alert")).toHaveTextContent(MORE);
      expect(screen.getByText(STAGED)).toBeVisible();
      await ready();
      await send(user);
      expect(sent()).toEqual([staged, "s2"]);
      await answer(1, "resolve", done());
      await isOver();
      expect(pushSpy).toHaveBeenCalledOnce();
    },
  );

  it("says nothing of staged files once the commit is made", async () => {
    pushSpy.mockRejectedValueOnce(new Error("remote rejected"));
    commitsAre({ words: WORDS, only: WORDS, staged: "s1" });
    // Beside uncommitted work the same words would be written again.
    const user = await openPush(session({ notCommitted: "It can't." }));
    expect(await titleField()).toHaveAccessibleDescription(STAGED);
    await send(user);
    await answer(0, "resolve", done());
    await screen.findByRole("alert");
    expect(await titleField()).toHaveAttribute("readonly");
    expect(screen.queryByText(STAGED)).toBeNull();
  });

  it("commits nothing first where the commits go as they are", async () => {
    branchesAre(row(2));
    commitsAre({ count: 2, all: 2, words: null });
    fake.settles = undefined;
    const user = await openPushHeld();
    await user.click(
      await screen.findByRole("radio", { name: "All 2 commits" }),
    );
    await ready();
    await send(user);
    await isOver();
    expect(writes()).toEqual([]);
    expect(pushSpy).toHaveBeenCalledOnce();
  });

  const moved = (ahead: number) =>
    row(ahead, {
      name: "moved",
      upstream: "origin/moved",
      upstreamRemoteRef: "refs/heads/moved",
      namedPushBranch: "moved",
    });
  const sent = () => pushSpy.mock.calls.map((args) => args[3]);
  /** The dialog on two commits, all of which are to go. */
  async function openAll() {
    branchesAre(row(2));
    commitsAre({ count: 2, all: 2, words: null });
    const user = await openPushHeld();
    await user.click(
      await screen.findByRole("radio", { name: "All 2 commits" }),
    );
    await ready();
    return user;
  }

  it("sends its own branch, not a new one of its name", async () => {
    const user = await openPush();
    branchesAre(row(5, { session: null }), moved(1));
    commitsAre({ branch: "moved", words: WORDS, only: WORDS });
    await send(user);
    await isOver();
    expect(sent()).toEqual(["moved"]);
  });

  it("takes no branch list that was begun before the engine answered", async () => {
    const user = await openPush();
    let land = () => undefined as undefined;
    vi.mocked(gitBranches).mockReturnValueOnce(
      new Promise((resolve) => {
        land = () => void resolve([row(1)]) as undefined;
      }),
    );
    void queryClient.invalidateQueries(branchesOptions(REPO));
    branchesAre(moved(1));
    commitsAre({ branch: "moved", words: WORDS, only: WORDS });
    await send(user);
    await act(async () => void land());
    await isOver();
    expect(sent()).toEqual(["moved"]);
  });

  it("sends the branch its folder is on, not the one that was set aside with the mark", async () => {
    branchesAre(row(1, { session: null }), moved(1));
    const user = await openPush();
    expect(dialog()).toHaveTextContent(NAMED);
    await user.type(await titleField(), " again");
    await send(user);
    await waitFor(() => expect(writes()).toHaveLength(1));
    await answer(0, "resolve", done());
    await isOver();
    expect(sent()).toEqual([NAMED]);
  });

  it.each([
    ["the one its folder is on", NAMED],
    ["the one the engine found", "moved"],
  ])("sends all commits of %s, whatever has the mark", async (_, branch) => {
    const user = await openAll();
    branchesAre(row(2, { session: null }), moved(2));
    commitsAre({ branch, count: 2, all: 2, words: null });
    await send(user);
    await isOver();
    expect(sent()).toEqual([branch]);
    expect(writes()).toEqual([]);
  });

  it("sends nothing where the joined branch is gone and another one has the mark", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    branchesAre(moved(1));
    await answer(0, "resolve", done());
    expect(await screen.findByRole("alert")).toHaveTextContent(UNREAD);
    expect(sent()).toEqual([]);
  });

  it.each(["one", "all"])(
    "sends nothing while the engine can't tell the branch: %s",
    async (pick) => {
      const user = pick === "all" ? await openAll() : await openPush();
      commitsAre(null);
      await send(user);
      expect(await screen.findByRole("alert")).toHaveTextContent(UNREAD);
      expect([writes(), sent()]).toEqual([[], []]);
    },
  );

  it("counts the new commits again before the next press", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    const TWO = { count: 2, all: 2, words: null, tip: "d".repeat(40) };
    fake.answers = {};
    let asked = callsOf("sessionCommits").length;
    const answerAsked = () =>
      act(async () => {
        const calls = callsOf("sessionCommits").slice(asked);
        asked += calls.length;
        commitsAre(TWO);
        const two = fake.answers.sessionCommits;
        fake.answers = {};
        for (const call of calls) void call.resolve(two);
        await settle();
      });
    await answer(0, "reject", CHANGED);
    await wait();
    expect(callsOf("sessionCommits").length).toBeGreaterThan(asked);
    expect(useAgentDialogs.getState().isSubmitting).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    await answerAsked();
    expect(await screen.findByRole("alert")).toHaveTextContent(MORE);
    expect(useAgentDialogs.getState().isSubmitting).toBe(false);
  });

  it("can't be pressed on the old commits while the session still shows as busy", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    fake.showPhase = (phase) => upsert(session({ phase }));
    await send(user);
    fake.answers = {};
    const asked = callsOf("sessionCommits").length;
    await answer(0, "reject", CHANGED);
    await wait();
    const isHeld = () =>
      button(/Push$/).getAttribute("aria-disabled") === "true";
    expect(isHeld()).toBe(true);
    const tip = "d".repeat(40);
    commitsAre({ count: 2, all: 2, words: null, tip });
    const two = fake.answers.sessionCommits;
    fake.answers = {};
    await act(async () => {
      for (const one of callsOf("sessionCommits").slice(asked))
        await one.resolve(two);
      await settle();
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(MORE);
    expect(isHeld()).toBe(true);
    act(() => fake.showPhase?.("idle"));
    await ready();
    await send(user);
    expect(writes()[1]).toMatchObject(["a", { join: { of: { ...OF, tip } } }]);
  });

  it("says why it sent nothing when another window then keeps it", async () => {
    const user = await openPush();
    commitsAre(null);
    await send(user);
    await screen.findByRole("alert");
    expect(toast.error).not.toHaveBeenCalled();
    act(() => upsert(session({ kept: true })));
    await isOver();
    expect(vi.mocked(toast.error).mock.calls).toEqual([[UNREAD]]);
  });

  it("sends nothing of another session's branch that has the name", async () => {
    const user = await openPush();
    branchesAre(row(5, { session: "b" }));
    await send(user);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNREAD);
    expect(pushSpy).not.toHaveBeenCalled();
  });

  const UNREAD = "GitDesktop couldn't read this branch, so nothing was pushed.";
  it.each<[string, () => void]>([
    [
      "isn't in the list",
      () => branchesAre(row(1, { name: "other", session: null })),
    ],
    [
      "can't be read",
      () => vi.mocked(gitBranches).mockRejectedValue(new Error("no list")),
    ],
  ])("pushes nothing when the branch %s", async (_, moves) => {
    const user = await openPush();
    moves();
    await send(user);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNREAD);
    await user.type(await titleField(), " again");
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    branchesAre(row(1));
    await act(() => queryClient.invalidateQueries());
    await ready();
    await send(user);
    moves();
    await answer(0, "resolve", done());
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        `The commit has its new words, but the push didn't work. ${UNREAD}`,
      ),
    );
    expect(pushSpy).not.toHaveBeenCalled();
    expect(await titleField()).toHaveAttribute("readonly");
  });

  it("closes without a push where somebody else sent them meanwhile", async () => {
    const user = await openPush();
    branchesAre(row(0));
    await send(user);
    await isOver();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  const ELSEWHERE =
    "This branch's remote changed since you opened this. Look at it, then push again.";
  const places = () =>
    pushSpy.mock.calls.map(([, , , name, remote]) => [name, remote]);
  const isOn = (place: string) =>
    waitFor(() =>
      expect(dialog()).toHaveAccessibleDescription(
        expect.stringContaining(`${NAMED} on ${place}.`),
      ),
    );

  it.each([
    ["one", 1],
    ["all", 2],
  ])(
    "sends nothing to another remote than it showed, until it shows that: %s",
    async (pick, ahead) => {
      const user = pick === "all" ? await openAll() : await openPush();
      await isOn("GitHub");
      branchesAre(row(ahead, ON_FORK));
      await send(user);
      expect((await screen.findByRole("alert")).textContent).toBe(ELSEWHERE);
      expect(places()).toEqual([]);
      await isOn("fork");
      await ready();
      await send(user);
      await isOver();
      expect(places()).toEqual([[NAMED, "fork"]]);
      expect(writes()).toEqual([]);
    },
  );

  it.each(["one", "all"])(
    "doesn't take them for sent where another remote has them: %s",
    async (pick) => {
      const user = pick === "all" ? await openAll() : await openPush();
      branchesAre(row(0, ON_FORK));
      await send(user);
      // There is nothing left to send from here.
      await isOver();
      expect(places()).toEqual([]);
      expect(vi.mocked(toast.error).mock.calls).toEqual([[ELSEWHERE]]);
    },
  );

  it("says that the one commit is made when its remote changed meanwhile", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    branchesAre(row(1, ON_FORK));
    await answer(0, "resolve", done());
    expect((await screen.findByRole("alert")).textContent).toBe(
      `The commit has its new words, but the push didn't work. ${ELSEWHERE}`,
    );
    expect(places()).toEqual([]);
    await isOn("fork");
    await ready();
    await send(user);
    await isOver();
    expect(writes()).toHaveLength(1);
    expect(places()).toEqual([[NAMED, "fork"]]);
  });

  it.each([1, 0])(
    "rewrites nothing where the list has another remote that it doesn't show yet, and says so: %s ahead",
    async (ahead) => {
      const user = await openPush();
      await user.type(await titleField(), " again");
      const push = button("Push");
      await act(async () => {
        queryClient.setQueryData(branchesOptions(REPO).queryKey, [
          row(ahead, ON_FORK),
        ]);
        fireEvent.click(push);
        await settle();
      });
      expect([writes(), places()]).toEqual([[], []]);
      if (ahead > 0) {
        expect((await screen.findByRole("alert")).textContent).toBe(ELSEWHERE);
        return;
      }
      await isOver();
      expect(vi.mocked(toast.error).mock.calls).toEqual([[ELSEWHERE]]);
    },
  );

  it("names the pull request that it named at the press while that runs", async () => {
    audits.set(NAMED, pull("open", "#128"));
    audits.set("moved", pull("open", "#200"));
    let land = () => undefined as undefined;
    pushSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          land = () => void resolve(undefined) as undefined;
        }),
    );
    const user = await openPush();
    await send(user);
    await waitFor(() => expect(pushSpy).toHaveBeenCalled());
    await act(async () => {
      queryClient.setQueryData(branchesOptions(REPO).queryKey, [
        row(1, { session: "b" }),
        moved(1),
      ]);
      await settle();
    });
    await wait();
    expect(dialog()).toHaveAccessibleDescription(
      `Sends it to ${NAMED} on GitHub. Pull request #128 updates with it.`,
    );
    await act(async () => void land());
    await isOver();
  });

  it.each<[string, PrAudit | null, string]>([
    ["none", null, ""],
    ["one", pull("open", "#200"), " Pull request #200 updates with it."],
  ])(
    "names its own pull request, not that of the session that has its old name: %s",
    async (_, own, text) => {
      audits.set(NAMED, pull());
      if (own) audits.set("moved", own);
      branchesAre(row(1, { session: "b" }), moved(1));
      await openPush();
      expect(dialog()).toHaveAccessibleDescription(
        `Sends it to moved on GitHub.${text}`,
      );
    },
  );

  it("pushes the name that the engine found", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    branchesAre(
      row(1, {
        name: "moved",
        upstream: "origin/moved",
        upstreamRemoteRef: "refs/heads/moved",
        namedPushBranch: "moved",
      }),
    );
    await answer(0, "resolve", done("moved"));
    await isOver();
    expect(pushSpy.mock.calls[0][3]).toBe("moved");
  });

  it("pushes nothing once its repository was left, and says what is done", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    await act(async () => {
      useUiStore.setState({ repoPath: OTHER_REPO });
      await settle();
    });
    await answer(0, "resolve", done());
    await wait();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      ["The commit has its new words, but the push didn't work."],
    ]);
    expect(told()).toEqual([]);
  });

  it("shows the commits as they were at the press until it is over", async () => {
    const user = await openPush();
    await titleField();
    const before = saidIn(dialog());
    let sent = () => undefined as void;
    pushSpy.mockReturnValue(
      new Promise<void>((resolve) => {
        sent = resolve;
      }),
    );
    await user.click(button("Push"));
    await waitFor(() => expect(pushSpy).toHaveBeenCalledOnce());
    const running = saidIn(dialog());
    commitsAre(null);
    await act(() => queryClient.invalidateQueries());
    await wait();
    expect(saidIn(dialog())).toEqual(running);
    const endFade = holdFade();
    await act(async () => {
      sent();
      await settle();
    });
    await waitFor(() => expect(shown()).toBeNull());
    expect(saidIn(dialog())).toEqual(before);
    endFade();
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it("closes nothing and keeps the fields while it runs", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    await user.keyboard("{Escape}");
    await user.click(button("Close"));
    await user.click(button("Cancel"));
    await user.keyboard("{Control>}g{/Control}");
    expect(shown()).not.toBeNull();
    expect(useConfirm.getState().request).toBeNull();
    expect(createAiClient).not.toHaveBeenCalled();
    expect(await titleField()).toHaveAttribute("readonly");
    expect(button(/^Generate from/)).toHaveAccessibleDescription(
      "A push is running.",
    );
    await answer(0, "resolve", done());
    await isOver();
    expect(host()).not.toBeNull();
  });
});

describe("the open Push dialog when the world moves", () => {
  it("waits for the agent, with what was typed, and closes once it is kept", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    act(() => upsert(session({ phase: "running" })));
    expect(button("Push")).toHaveAccessibleDescription(
      "The agent is still working.",
    );
    act(() => upsert(session()));
    await ready();
    expect(await titleField()).toHaveValue("Retry uploads again");
    act(() => upsert(session({ kept: true })));
    await isOver();
    expect([told(), pushSpy.mock.calls]).toEqual([[], []]);
    expect(useConfirm.getState().request).toBeNull();
  });

  it("tells of no commits to send once the remote branch is gone", async () => {
    await openPush();
    branchesAre(row(0, { upstreamGone: true }));
    await act(() => queryClient.invalidateQueries());
    await wait();
    expect(dialog()).toHaveAccessibleName("Push");
    expect(dialog()).not.toHaveTextContent("Sends");
    expect(dialog()).not.toHaveAccessibleDescription();
    expect(button("Push")).toHaveAttribute("aria-disabled", "true");
  });

  it("says why a press failed when another window then keeps it", async () => {
    const user = await openPush();
    await user.type(await titleField(), " again");
    await send(user);
    await answer(0, "reject", { kind: "command", message: "No room." });
    await screen.findByRole("alert");
    act(() => upsert(session({ kept: true })));
    await isOver();
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it("closes once there is nothing left to send", async () => {
    await openPush();
    branchesAre(row(0));
    await act(() => queryClient.invalidateQueries());
    await isOver();
  });

  it("asks before a typed title is dropped, and not for the one it gave", async () => {
    const user = await openPush();
    await user.keyboard("{Escape}");
    await isOver();
    await waitFor(() => expect(button("Push 1 commit")).toHaveFocus());
    await user.click(button("Push 1 commit"));
    await user.type(await titleField(), "!");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    expect(shown()).not.toBeNull();
  });

  it("says that nothing was pushed when the repository changes", async () => {
    await openPush();
    await act(async () => {
      useUiStore.setState({ repoPath: OTHER_REPO });
      await settle();
    });
    await isOver();
    expect(told()[0][0]).toMatch(/^Didn't push 1 commit in shop/);
  });

  it("holds an empty title, and lands on it", async () => {
    const user = await openPush();
    await user.clear(await titleField());
    button("Cancel").focus();
    expect(button("Push")).toHaveAccessibleDescription("Required");
    // A held button takes no pointer in a browser, so the press is on what is around it.
    await user.click(button("Push").parentElement as HTMLElement);
    await waitFor(async () => expect(await titleField()).toHaveFocus());
    expect(pushSpy).not.toHaveBeenCalled();
  });
});

describe("the rename", () => {
  const PENCIL = "Rename branch";

  it.each<[string, SessionSummary, string | null]>([
    ["an open session", session(), "The session goes on working on it."],
    [
      "a kept one",
      session({ kept: true }),
      "The session goes on working on it when you resume it.",
    ],
    ["the app's own name", session({ workspace: worktree("a") }), null],
    [
      "no branch",
      session({ workspace: { ...worktree("a"), mode: "none" } }),
      null,
    ],
  ])("is offered for a name of the user's: %s", async (_, one, note) => {
    const user = await draw(one);
    expect(isLive("agent-rename-branch")).toBe(note !== null);
    if (note === null) {
      noButton(PENCIL);
      return;
    }
    await user.click(button(PENCIL));
    await waitFor(() =>
      expect(renameHost.props).toMatchObject({ branch: NAMED, note }),
    );
  });

  it("opens no rename while the hook refuses", async () => {
    await draw();
    const pencil = button(PENCIL);
    let token = {};
    await act(async () => {
      token = beginHeaderDetection(REPO, NAMED);
      fireEvent.click(pencil);
      await settle();
    });
    expect(shown()).toBeNull();
    expect(told()).toHaveLength(1);
    // Drawn by now, it says so itself.
    expect(pencil).toHaveAttribute("aria-disabled", "true");
    await act(async () => endHeaderDetection(token));
    expect(pencil).not.toHaveAttribute("aria-disabled");
  });

  it("keeps the rename dialog while the list shows the new name", async () => {
    function Follow() {
      useBranchFollow(REPO);
      return null;
    }
    const user = await draw();
    render(
      <QueryClientProvider client={queryClient}>
        <Follow />
      </QueryClientProvider>,
    );
    const pencil = button(PENCIL);
    await user.click(pencil);
    await waitFor(() => expect(renameHost.props?.branch).toBe(NAMED));
    branchesAre(row(1, { name: "fix/new" }));
    await act(() => queryClient.invalidateQueries());
    await wait();
    // Its own rename, which the dialog's end asks about.
    expect(callsOf("findSessionBranch")).toEqual([]);
    act(() => upsert(under("fix/new")));
    expect(renameHost.props?.branch).toBe(NAMED);
    expect(button(PENCIL)).toBe(pencil);
    act(() => upsert(session()));
    fake.answers = {};
    await act(async () => renameHost.props?.onClose());
    expect(renameHost.props?.branch).toBeNull();
    await wait();
    expect(callsOf("findSessionBranch").map(({ args }) => args)).toEqual([
      ["a"],
    ]);
    await act(async () => {
      await callsOf("findSessionBranch")[0].resolve("fix/new");
      upsert(under("fix/new"));
      await settle();
    });
    await wait();
    expect(callsOf("sessionCommits")).not.toEqual([]);
    expect(callsOf("findSessionBranch")).toHaveLength(1);
  });

  const UNSURE =
    "GitDesktop couldn't tell which branch is this session's, so nothing was renamed.";
  const failed = () => vi.mocked(toast.error).mock.calls;
  const openings = () => {
    const seen = new Set<object>();
    const stop = useAgentDialogs.subscribe(({ dialog: one }) => {
      if (one) seen.add(one);
    });
    return { count: () => seen.size, stop };
  };

  it("isn't offered on a branch that is another session's by now, nor is its pull request", async () => {
    branchesAre(row(0, { session: "b" }));
    audits.set(NAMED, pull());
    await draw();
    noButton(PENCIL);
    noButton("#128 open");
    expect(isLive("agent-rename-branch")).toBe(false);
    expect(isLive("agent-open-pr")).toBe(false);
  });

  it.each<[string, Branch[]]>([
    ["isn't listed", []],
    ["has no mark", [row(0, { session: null })]],
    [
      "was renamed elsewhere",
      [row(0, { name: "moved" }), row(0, { session: "b" })],
    ],
  ])("stays for an open session whose branch %s", async (_, rows) => {
    branchesAre(...rows);
    await draw();
    button(PENCIL);
    expect(isLive("agent-rename-branch")).toBe(true);
  });

  it.each<[string, Branch[] | Error]>([
    ["is another session's", [row(0, { session: "b" })]],
    ["isn't there", []],
    ["can't be read", new Error("no list")],
  ])(
    "opens nothing and says so once when the branch %s at the press",
    async (_, rows) => {
      for (const how of ["button", "key"]) {
        branchesAre(row(0));
        const user = how === "button" ? await draw() : null;
        await act(() => queryClient.invalidateQueries());
        await wait();
        vi.mocked(toast.error).mockClear();
        if (rows instanceof Error)
          vi.mocked(gitBranches).mockRejectedValue(rows);
        else branchesAre(...rows);
        if (user) await user.click(button(PENCIL));
        else await key("agent-rename-branch");
        await wait();
        expect(failed()).toEqual([[UNSURE]]);
        expect(shown()).toBeNull();
      }
    },
  );

  it.each(["button", "key"])(
    "opens nothing on a name alone while the engine can't tell and another branch has its mark: %s",
    async (how) => {
      commitsAre(null);
      branchesAre(row(0, { session: null }), row(0, { name: "moved" }));
      const user = await draw();
      if (how === "button") await user.click(button(PENCIL));
      else await key("agent-rename-branch");
      await wait();
      expect(failed()).toEqual([[UNSURE]]);
      expect(shown()).toBeNull();
    },
  );

  it("opens on the branch with its mark while the engine can't tell", async () => {
    commitsAre(null);
    const user = await draw();
    await user.click(button(PENCIL));
    await waitFor(() => expect(renameHost.props?.branch).toBe(NAMED));
    expect(failed()).toEqual([]);
  });

  it("opens on a name alone where no branch has its mark", async () => {
    commitsAre(null);
    branchesAre(row(0, { session: null }));
    const user = await draw();
    await user.click(button(PENCIL));
    await waitFor(() => expect(renameHost.props?.branch).toBe(NAMED));
    expect(failed()).toEqual([]);
  });

  it("opens on the name that the engine and the list have for it now", async () => {
    const user = await draw();
    commitsAre({ branch: "moved" });
    branchesAre(row(0, { name: "moved" }), row(0, { session: "b" }));
    await user.click(button(PENCIL));
    await waitFor(() => expect(renameHost.props?.branch).toBe("moved"));
    expect(failed()).toEqual([]);
  });

  it("asks the hook about the name it found too", async () => {
    const user = await draw();
    commitsAre({ branch: "moved" });
    branchesAre(row(0, { name: "moved" }));
    let token = {};
    await act(async () => {
      token = beginHeaderDetection(REPO, "moved");
    });
    await user.click(button(PENCIL));
    await wait();
    await act(async () => endHeaderDetection(token));
    expect(told()).toHaveLength(1);
    expect(shown()).toBeNull();
  });

  /** A press whose look at the branch waits for the returned answer. */
  async function pressOnce() {
    branchesAre(row(0));
    const user = await draw();
    await wait();
    fake.answers = {};
    const asks = callsOf("sessionCommits").length;
    await user.click(button(PENCIL));
    expect(callsOf("sessionCommits")).toHaveLength(asks + 1);
    return async () => {
      commitsAre({});
      const answers = fake.answers.sessionCommits;
      await act(() => callsOf("sessionCommits")[asks].resolve(answers));
      await wait();
    };
  }

  /** More presses, while the engine still looks for the first. */
  async function pressTwice() {
    const land = await pressOnce();
    const asks = callsOf("sessionCommits").length;
    await act(async () => fireEvent.click(button(PENCIL)));
    await key("agent-rename-branch");
    expect(callsOf("sessionCommits")).toHaveLength(asks);
    return land;
  }

  it("opens one dialog for several presses", async () => {
    const seen = openings();
    const land = await pressTwice();
    await land();
    seen.stop();
    expect(seen.count()).toBe(1);
    expect(renameHost.props?.branch).toBe(NAMED);
  });

  it("says once that it can't tell, and looks again at the next press", async () => {
    const land = await pressTwice();
    branchesAre();
    await land();
    expect(failed()).toEqual([[UNSURE]]);
    branchesAre(row(0));
    await key("agent-rename-branch");
    await waitFor(() => expect(renameHost.props?.branch).toBe(NAMED));
  });

  it.each<[string, () => void]>([
    [
      "another session is on screen",
      () => useAgentStore.setState({ activeId: "b" }),
    ],
    [
      "another repository is open",
      () => useUiStore.setState({ repoPath: OTHER_REPO }),
    ],
    ["another view shows", () => useUiStore.setState({ view: "settings" })],
    [
      "the session is being kept",
      () => useAgentStore.setState({ busy: { a: "keep" } }),
    ],
    ["the session is gone", () => useAgentStore.setState({ summaries: {} })],
  ])("opens nothing once %s", async (_, move) => {
    for (const rows of [[row(0)], []]) {
      useAgentStore.setState({ activeId: "a", busy: {} });
      useUiStore.setState({ repoPath: REPO, view: "repo" });
      const seen = openings();
      upsert(session());
      const land = await pressOnce();
      act(move);
      branchesAre(...rows);
      await land();
      seen.stop();
      expect([seen.count(), failed()]).toEqual([0, []]);
      cleanup();
    }
  });

  it("leaves the focus on the screen when the pencil takes none back", async () => {
    const user = await draw();
    await user.click(button(PENCIL));
    await waitFor(() => expect(renameHost.props?.branch).toBe(NAMED));
    // As after a dialog whose opener is cut off by the longer name.
    act(() => button(PENCIL).blur());
    await act(async () => renameHost.props?.onClose());
    await waitFor(() => expect(host()).toHaveFocus(), { timeout: 2000 });
  });

  it("closes without a word when the session goes", async () => {
    const user = await draw();
    await user.click(button(PENCIL));
    await waitFor(() => expect(renameHost.props?.branch).toBe(NAMED));
    act(() => useAgentStore.setState({ summaries: {} }));
    await waitFor(() => expect(shown()).toBeNull());
    expect(told()).toEqual([]);
  });
});

describe("the chip of its pull request", () => {
  it.each<[PrAudit, string, string]>([
    [pull("open"), "#128 open", "Open pull request #128"],
    [pull("draft"), "#128 draft", "Open pull request #128"],
    [pull("merged"), "#128 merged", "Open pull request #128"],
    [pull("closed"), "#128 closed", "Open pull request #128"],
    [local("open"), "Local PR open", "Open local pull request"],
    [local("merged"), "Local PR merged", "Open local pull request"],
    [local("closed"), "Local PR closed", "Open local pull request"],
  ])("opens it: %j", async (audit, text, label) => {
    const openPr = vi.fn();
    const { openPr: own } = useUiStore.getState();
    useUiStore.setState({ openPr });
    audits.set(NAMED, audit);
    const user = await draw();
    const chip = button(text);
    expect(chip).toHaveAttribute("title", label);
    await user.click(chip);
    await key("agent-open-pr");
    expect(openPr).toHaveBeenCalledTimes(2);
    expect(openPr.mock.calls[0][0]).toMatchObject({
      kind: audit.pull?.kind,
      repoPath: REPO,
      ref: audit.pull?.kind === "local" ? "l" : "128",
    });
    useUiStore.setState({ openPr: own });
  });

  it("is GitLab's merge request there", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(status({ provider: "gitlab" }));
    audits.set(NAMED, pull("open", "!128"));
    await draw();
    expect(button("!128 open")).toHaveAttribute(
      "title",
      "Open merge request !128",
    );
  });

  it("stays plain without one to open", async () => {
    audits.set(NAMED, { state: "open", label: "#128" });
    await draw();
    screen.getByText("#128 open");
    noButton("#128 open");
    expect(isLive("agent-open-pr")).toBe(false);
  });
});

describe("the narrow menu", () => {
  const items = async (user: User) => {
    await user.click(button("More actions"));
    return (await screen.findAllByRole("menuitem")).map(
      (one) => one.textContent,
    );
  };

  it("has all of it in order, and gives the focus back to the menu", async () => {
    audits.set(NAMED, pull("closed"));
    const user = await draw(session(), { narrow: true });
    expect(await items(user)).toEqual([
      "Discard",
      "Keep",
      "Create GitHub pull request",
      "Create local pull request",
      "Push 1 commit",
      "Rename branch",
      "Open pull request #128",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Push 1 commit" }));
    await waitFor(() => expect(shown()).toMatchObject({ kind: "push" }));
    await ready();
    await user.click(button("Cancel"));
    await waitFor(() => expect(button("More actions")).toHaveFocus());
  });

  it("says in brackets that the branch has no link", async () => {
    branchesAre(row(0, NOT_THERE));
    audits.set(NAMED, pull());
    const user = await draw(session(), { narrow: true });
    expect(await items(user)).toContain(
      "Push (This branch isn't linked to a remote. Publish it from the branch menu)",
    );
  });

  it("says in brackets why one is held", async () => {
    branchesAre(row(1, { upstreamBehind: 2 }));
    audits.set(NAMED, pull());
    const user = await draw(session(), { narrow: true });
    expect(await items(user)).toEqual([
      "Discard",
      "Keep",
      "Push 1 commit (GitHub has 2 commits this session doesn't have)",
      "Rename branch",
      "Open pull request #128",
    ]);
  });
});

describe("a control that the chips row cuts off", () => {
  it.each([
    [{ left: 10, right: 20 }, true],
    [{ left: 0, right: 100 }, true],
    [{ left: -0.4, right: 100.4 }, true],
    [{ left: 90, right: 101 }, false],
    [{ left: 110, right: 120 }, false],
    [{ left: -1, right: 9 }, false],
  ])("fits only as a whole: %j", (at, whole) => {
    expect(fits({ left: 0, right: 100 }, at)).toBe(whole);
  });

  /** Lays the two controls out in a row that is 100 wide. */
  function layOut() {
    const ends = { rename: 20, pull: 40 } as Record<string, number>;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const right = ends[this.getAttribute("data-whole") ?? ""] ?? 100;
        const left = right === 100 ? 0 : right - 10;
        return { left, right } as DOMRect;
      },
    );
    const observers = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly run: () => void;
        constructor(run: () => void) {
          this.run = run;
        }
        observe = () => void observers.add(this.run);
        unobserve = () => undefined;
        disconnect = () => void observers.delete(this.run);
      },
    );
    return (to: Record<string, number>) => {
      Object.assign(ends, to);
      act(() => {
        for (const run of [...observers]) run();
      });
    };
  }
  // jsdom has the attribute alone.
  const isInert = (name: string) =>
    document.querySelector(`[data-whole="${name}"]`)?.hasAttribute("inert");

  afterEach(() => vi.unstubAllGlobals());

  it("takes a cut-off pencil out of the tab order", async () => {
    const move = layOut();
    audits.set(NAMED, pull());
    await draw();
    expect([isInert("rename"), isInert("pull")]).toEqual([false, false]);
    move({ pull: 105 });
    expect([isInert("rename"), isInert("pull")]).toEqual([false, true]);
    move({ rename: 101 });
    expect([isInert("rename"), isInert("pull")]).toEqual([true, true]);
    move({ rename: 20, pull: 40 });
    expect([isInert("rename"), isInert("pull")]).toEqual([false, false]);
  });

  it.each([
    ["pencil", "rename", "Rename branch"],
    ["chip", "pull", "#128 open"],
  ])(
    "hands the focus to the screen when the focused %s is cut off",
    async (_, at, name) => {
      const move = layOut();
      audits.set(NAMED, pull());
      await draw();
      const control = button(name);
      control.focus();
      let wasInert: boolean | undefined;
      control.addEventListener("blur", () => {
        wasInert = isInert(at);
      });
      move({ [at]: 130 });
      expect(host()).toHaveFocus();
      // Before it turned inert, when a browser would drop the focus.
      expect(wasInert).toBe(false);
      expect(isInert(at)).toBe(true);
    },
  );
});

describe("a branch that was renamed elsewhere", () => {
  function Follow() {
    useBranchFollow(REPO);
    return null;
  }
  /** Both views that follow. */
  const follow = async (...sessions: SessionSummary[]) => {
    upsert(...sessions);
    render(
      <QueryClientProvider client={queryClient}>
        <Follow />
        <Follow />
      </QueryClientProvider>,
    );
    await wait(0);
  };
  const reread = async (...rows: Branch[]) => {
    branchesAre(...rows);
    await act(() => queryClient.invalidateQueries());
    await wait();
  };
  const asked = () => callsOf("findSessionBranch").map(({ args }) => args[0]);
  const mine = (id: string, name: string) => row(0, { name, session: id });
  const there = (id: string, branch = NAMED) =>
    summary(id, { workspace: { ...worktree(id), branch } });

  it("asks the engine once for a found name, for sessions not on screen too", async () => {
    branchesAre(mine("b", "one"), mine("c", "two"), mine("gone", "three"));
    await follow(there("b"), there("c", "two"));
    expect(asked()).toEqual(["b"]);
    // It answers the name that it knew, and the list goes on.
    await act(() => callsOf("findSessionBranch")[0].resolve(NAMED));
    await reread(mine("b", "one"), mine("c", "two"));
    act(() => upsert(there("b")));
    await wait();
    expect(asked()).toEqual(["b"]);
  });

  it("asks again for a name it came back from, and after a failure once something moved", async () => {
    branchesAre(mine("d", "one"));
    await follow(there("d"));
    await act(() => callsOf("findSessionBranch")[0].resolve("one"));
    act(() => upsert(there("d", "one")));
    await reread(mine("d", "two"));
    await act(() => callsOf("findSessionBranch")[1].resolve("two"));
    act(() => upsert(there("d", "two")));
    await reread(mine("d", "one"));
    expect(asked()).toEqual(["d", "d", "d"]);
    await act(() => callsOf("findSessionBranch")[2].resolve("two"));
    fake.calls = [];
    await reread(mine("d", "three"));
    await act(() => callsOf("findSessionBranch")[0].reject(new Error("no")));
    await wait();
    expect(asked()).toEqual(["d"]);
    await reread(mine("d", "two"));
    await reread(mine("d", "three"));
    expect(asked()).toEqual(["d", "d"]);
  });

  it("asks again for a name that a rename of ours took away in between", async () => {
    branchesAre(mine("h", "one"));
    await follow(there("h"));
    await act(() => callsOf("findSessionBranch")[0].resolve("one"));
    act(() => upsert(there("h", "one")));
    act(() => useAgentStore.setState({ busy: { h: "name" } }));
    act(() => upsert(there("h", "ours")));
    await reread(mine("h", "ours"));
    act(() => useAgentStore.setState({ busy: {} }));
    await wait();
    expect(asked()).toEqual(["h"]);
    await reread(mine("h", "one"));
    expect(asked()).toEqual(["h", "h"]);
  });

  it("asks once more when one of two names goes, and not for the same list again", async () => {
    branchesAre(mine("two", "one"), mine("two", "other"));
    await follow(there("two"));
    expect(asked()).toEqual(["two"]);
    // It can't tell between the two, so it answers the name that it knew.
    await act(() => callsOf("findSessionBranch")[0].resolve(NAMED));
    await reread(mine("two", "other"), mine("two", "one"));
    expect(asked()).toEqual(["two"]);
    await reread(mine("two", "one"));
    expect(asked()).toEqual(["two", "two"]);
    await act(() => callsOf("findSessionBranch")[1].resolve(NAMED));
    await reread(mine("two", "one"));
    act(() => upsert(there("two")));
    await wait();
    expect(asked()).toEqual(["two", "two"]);
  });

  it("asks about the name that is left though the first question still runs", async () => {
    branchesAre(mine("slow", "one"), mine("slow", "other"));
    await follow(there("slow"));
    await reread(mine("slow", "one"));
    expect(asked()).toEqual(["slow"]);
    await act(() => callsOf("findSessionBranch")[0].resolve(NAMED));
    await wait();
    expect(asked()).toEqual(["slow", "slow"]);
  });

  it("doesn't ask while a write of ours is at that branch", async () => {
    useAgentStore.setState({ busy: { e: "name" } });
    branchesAre(mine("e", "one"));
    await follow(there("e"));
    expect(asked()).toEqual([]);
    act(() => useAgentStore.setState({ busy: {} }));
    await wait();
    expect(asked()).toEqual(["e"]);
  });

  it("takes a copy of the branch for no rename", async () => {
    branchesAre(mine("f", NAMED), mine("f", "copy"));
    await follow(there("f"));
    expect(asked()).toEqual([]);
  });

  it("reads the branches again once a turn has ended", async () => {
    await follow(there("g"));
    const reads = () => vi.mocked(gitBranches).mock.calls.length;
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const before = reads();
    const last = {
      outcome: "done",
      access: "edit",
      endedAt: Date.now() + 1000,
    } as const;
    act(() => upsert({ ...there("g"), phase: "committing", last }));
    await wait();
    expect(reads()).toBe(before);
    act(() => upsert({ ...there("g"), last }));
    await wait();
    expect(reads()).toBe(before + 1);
  });
});
