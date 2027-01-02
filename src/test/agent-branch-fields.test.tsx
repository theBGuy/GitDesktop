// The form parts of the Agent page's dialogs, in a dialog of the test's own that wires them the
// way a real one does.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useId, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { sessionCommits } from "@/features/agent/api";
import type {
  CommitWords,
  SessionCommits,
  SessionSummary,
} from "@/features/agent/contract";
import { AgentDialogs } from "@/features/agent/dialogs/AgentDialogs";
import {
  BranchNameField,
  GenerateName,
  landOnField,
  useBranchName,
} from "@/features/agent/dialogs/BranchNameField";
import {
  asksWords,
  BRANCH_FORM,
  type BranchForm,
  commitsPart,
  formHold,
  holdsTyping,
  joinOf,
  takesStaged,
} from "@/features/agent/dialogs/branch-form";
import {
  CommitWordsFields,
  GenerateWords,
} from "@/features/agent/dialogs/CommitWordsFields";
import { useDialogGenerate } from "@/features/agent/dialogs/use-dialog-generate";
import {
  type AgentDialog,
  closeAgentDialog,
  setDialogSubmitting,
  useAgentDialogs,
} from "@/features/agent/store/dialogs";
import {
  type CommitsRead,
  rereadCommits,
  useCommits,
} from "@/features/agent/store/use-commits";
import { GENERATE_HELD } from "@/features/agent/words/branch";
import { createAiClient } from "@/lib/ai/client";
import {
  type BranchRulesConfig,
  EMPTY_BRANCH_RULES,
} from "@/lib/branch-rules/types";
import { useAppForm } from "@/lib/form";
import {
  gitBranchAhead,
  gitBranchDiff,
  gitBranches,
  gitRecentCommits,
  gitRemoteBranches,
  readRepoInstructions,
} from "@/lib/git/api";
import { repoKeys } from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { type Feed, feedingClient } from "./ai-feed-client";
import { REPO, summary, worktree } from "./fixtures/agent/summaries";

const { settings, rules } = vi.hoisted(() => ({
  settings: { hideAi: false, provider: "ollama" },
  rules: { now: null as unknown },
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => ({
    ...structuredClone(DEFAULT_SETTINGS),
    hideAi: settings.hideAi,
    ai: { ...DEFAULT_SETTINGS.ai, provider: settings.provider },
  })),
}));
vi.mock("@/lib/settings/queries", async (original) => ({
  ...(await original<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => !settings.hideAi,
  useAiConfigured: () => settings.provider === "ollama",
}));
vi.mock("@/lib/branch-rules/queries", async (original) => ({
  ...(await original<typeof import("@/lib/branch-rules/queries")>()),
  useEffectiveBranchRules: () => rules.now,
}));
vi.mock("@/lib/ai/client", async (original) => ({
  ...(await original<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/ai/ignore", async (original) => ({
  ...(await original<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
  filterPathsByAiIgnore: vi.fn(async () => ({
    paths: [],
    excluded: 0,
    unreadable: 0,
  })),
}));
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  gitBranches: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitBranchAhead: vi.fn(),
  gitBranchDiff: vi.fn(),
  gitRecentCommits: vi.fn(),
  readRepoInstructions: vi.fn(),
}));
vi.mock("@/features/agent/api", async (original) => ({
  ...(await original<typeof import("@/features/agent/api")>()),
  sessionCommits: vi.fn(),
}));

const id40 = (char: string) => char.repeat(40);
const BASE = id40("a");
const OWN = "gd/session/a";

const commits = (change: Partial<SessionCommits> = {}): SessionCommits => ({
  branch: OWN,
  tip: id40("c"),
  from: BASE,
  count: 1,
  canJoin: true,
  whyNot: null,
  staged: null,
  words: { title: "Retry uploads", description: "Three times." },
  all: 1,
  only: { title: "Retry uploads", description: "Three times." },
  setAside: false,
  ...change,
});
/** One that only a message of the chat would name. */
const UNNAMED = commits({ words: null, only: null });
const THREE = commits({ count: 3, words: null, all: 3, only: null });
const CLEAN = summary("a", {
  title: "Retry failed uploads",
  changes: { files: 0, additions: 0, deletions: 0 },
  workspace: { ...worktree("a"), base: BASE },
});
const DIRTY: SessionSummary = { ...CLEAN, notCommitted: "It can't commit." };
const form = (change: Partial<BranchForm> = {}): BranchForm => ({
  ...BRANCH_FORM,
  ...change,
});
const read = (change: Partial<CommitsRead> = {}): CommitsRead => ({
  commits: undefined,
  isReading: false,
  isFailed: false,
  inTurns: 0,
  ...change,
});

const row = (name: string, lastCommitDate = "2026-03-11T10:00:00Z") =>
  ({ name, lastCommitDate }) as Branch;
const locals = (...names: string[]) =>
  vi
    .mocked(gitBranches)
    .mockResolvedValue([row(OWN), ...names.map((n) => row(n))]);

let client: QueryClient;
let feeds: Feed[] = [];
let signals: AbortSignal[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  feeds = [];
  signals = [];
  settings.hideAi = false;
  settings.provider = "ollama";
  rules.now = EMPTY_BRANCH_RULES;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useUiStore.setState({ repoPath: REPO });
  useAgentDialogs.setState({ dialog: null, isSubmitting: false, closes: 0 });
  locals("main");
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitBranchAhead).mockResolvedValue([
    { subject: "Retry uploads" },
  ] as never);
  vi.mocked(gitRecentCommits).mockResolvedValue([]);
  vi.mocked(readRepoInstructions).mockResolvedValue(null as never);
  vi.mocked(gitBranchDiff).mockResolvedValue({
    text: "diff --git a/a.ts b/a.ts\n+x\n",
    truncated: false,
    files: [{ path: "a.ts", additions: 1, deletions: 0 }],
    excludedFiles: 0,
    unreadableFiles: 0,
  } as never);
  vi.mocked(createAiClient).mockImplementation(async () =>
    feedingClient(
      (signal) => void signals.push(signal),
      (feed) => void feeds.push(feed),
    ),
  );
  vi.mocked(sessionCommits).mockResolvedValue(commits());
});

afterEach(() => {
  act(() => useAgentDialogs.setState({ dialog: null }));
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

const sent = vi.fn();

/** What Keep, Name and Push have in common. */
function TestDialog({
  opening,
  session,
  asksName,
}: {
  opening: AgentDialog;
  session: SessionSummary;
  asksName: boolean;
}) {
  const open = useAgentDialogs((s) => s.dialog === opening);
  const isSubmitting = useAgentDialogs((s) => s.isSubmitting);
  const titleId = useId();
  const [wasPressed, setWasPressed] = useState(false);
  const branchForm = useAppForm({
    defaultValues: BRANCH_FORM,
    onSubmit: ({ value }) => {
      if (hold) {
        setWasPressed(true);
        if (hold.field) landOnField(hold.field === "name" ? name.id : titleId);
        return;
      }
      setDialogSubmitting(opening, true);
      sent({
        branch: name.value,
        join: joinOf(value, commitsRead.commits, session),
        refuse: name.refuse,
      });
    },
  });
  const values = useSelector(branchForm.store, (s) => s.values);
  const commitsRead = useCommits(session, { anew: true });
  const part = commitsPart(commitsRead);
  const name = useBranchName({
    repoPath: opening.repoPath,
    branch: session.workspace.branch,
    title: session.title,
    typed: values.name,
    isShown: asksName,
  });
  const change = (to: Partial<BranchForm>) => {
    for (const [key, value] of Object.entries(to))
      branchForm.setFieldValue(key as keyof BranchForm, value as never);
  };
  const generate = useDialogGenerate({
    opening,
    open,
    workspace: session.workspace,
    asksName,
    commits: asksWords(values.pick, part) ? part.commits : undefined,
    onName: (to) => change({ name: to }),
    onWords: change,
  });
  const hold = formHold(values, {
    nameProblem: name.problem,
    read: commitsRead,
    isGenerating: generate.isGenerating,
  });
  const chord = useGenerateChord({
    enabled: () => generate.canRun() && !isSubmitting,
    run: generate.run,
  });
  const look = {
    generate,
    hint: chord.hint,
    heldReason: isSubmitting ? GENERATE_HELD.keep : null,
    requestClose: () => closeAgentDialog(opening),
  };
  return (
    <Dialog open={open} onOpenChange={() => closeAgentDialog(opening)}>
      <DialogContent onKeyDown={chord.onKeyDown}>
        <form
          ref={generate.hostRef}
          onSubmit={(e) => {
            e.preventDefault();
            void branchForm.handleSubmit();
          }}
        >
          <DialogTitle>Test</DialogTitle>
          <DialogDescription>{hold?.reason ?? "ready"}</DialogDescription>
          {asksName && (
            <BranchNameField
              name={name}
              onType={(to) => change({ name: to })}
              wasPressed={wasPressed}
              readOnly={isSubmitting}
            >
              <GenerateName {...look} />
            </BranchNameField>
          )}
          <CommitWordsFields
            titleId={titleId}
            part={part}
            form={values}
            onChange={change}
            takesStaged={takesStaged(values, commitsRead.commits, session)}
            wasPressed={wasPressed}
            readOnly={isSubmitting}
          >
            <GenerateWords {...look} />
          </CommitWordsFields>
          <button type="submit">Go</button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function show(session = CLEAN, asksName = true) {
  const opening: AgentDialog = { kind: "keep", id: "a", repoPath: REPO };
  useAgentDialogs.setState({ dialog: opening });
  const view = (now: SessionSummary) => (
    <TestDialog opening={opening} session={now} asksName={asksName} />
  );
  const { rerender } = render(view(session), { wrapper });
  return { opening, rerender: (now: SessionSummary) => rerender(view(now)) };
}

const nameField = () => screen.findByLabelText("Branch name");
const titleField = () => screen.findByLabelText("Commit title");
const radio = (name: string) => screen.getByRole("radio", { name });
const isReady = () => screen.findByText("ready");
const go = () => userEvent.click(screen.getByRole("button", { name: "Go" }));

describe("the join rule", () => {
  it.each<
    [
      string,
      Partial<BranchForm>,
      SessionCommits | undefined,
      SessionSummary,
      CommitWords | undefined,
    ]
  >([
    [
      "one of several with a file staged",
      { title: "T" },
      { ...THREE, staged: "s1" },
      CLEAN,
      { title: "T", description: "" },
    ],
    [
      "one commit that nobody gave words",
      { title: "T" },
      UNNAMED,
      CLEAN,
      { title: "T", description: "" },
    ],
    [
      "one of several, typed",
      { title: " T ", description: "D\n" },
      THREE,
      CLEAN,
      { title: "T", description: "D" },
    ],
    ["all of several", { pick: "all", title: "T" }, THREE, CLEAN, undefined],
    ["one commit, untouched", {}, commits(), CLEAN, undefined],
    [
      "one commit, the same words typed",
      { title: "Retry uploads " },
      commits(),
      CLEAN,
      undefined,
    ],
    [
      "one commit, other words",
      { title: "Other" },
      commits(),
      CLEAN,
      { title: "Other", description: "Three times." },
    ],
    [
      "one commit beside uncommitted work",
      {},
      commits(),
      DIRTY,
      { title: "Retry uploads", description: "Three times." },
    ],
    [
      "one commit with words after All was picked for several",
      { pick: "all", title: "Other" },
      commits(),
      DIRTY,
      undefined,
    ],
    [
      "one commit that nobody gave words, as it is",
      { pick: "all", title: "T" },
      UNNAMED,
      CLEAN,
      undefined,
    ],
    [
      "that one beside uncommitted work",
      { pick: "all" },
      UNNAMED,
      DIRTY,
      undefined,
    ],
    [
      "commits that can't be joined",
      { title: "T" },
      commits({ count: 3, canJoin: false, whyNot: "shared" }),
      DIRTY,
      undefined,
    ],
    ["nothing said of commits", { title: "T" }, undefined, DIRTY, undefined],
  ])("%s", (_, typed, given, session, join) => {
    const of = given && {
      tip: given.tip,
      from: given.from,
      staged: given.staged,
    };
    expect(joinOf(form(typed), given, session)).toEqual(
      join && { ...join, of },
    );
  });
});

describe("whether the press takes staged files along", () => {
  const ONE = commits({ staged: "s1" });
  const SEVERAL = { ...THREE, staged: "s1" };
  it.each<
    [
      string,
      Partial<BranchForm>,
      SessionCommits | undefined,
      SessionSummary,
      boolean,
    ]
  >([
    ["one of several", {}, SEVERAL, CLEAN, true],
    ["one of several with nothing staged", {}, THREE, CLEAN, false],
    ["all of several", { pick: "all" }, SEVERAL, CLEAN, false],
    [
      "one commit that nobody gave words",
      { title: "T" },
      { ...UNNAMED, staged: "s1" },
      CLEAN,
      true,
    ],
    [
      "that one as it is",
      { pick: "all" },
      { ...UNNAMED, staged: "s1" },
      CLEAN,
      false,
    ],
    ["one commit, untouched", {}, ONE, CLEAN, false],
    ["one commit, other words", { title: "Other" }, ONE, CLEAN, true],
    ["one commit beside uncommitted work", {}, ONE, DIRTY, true],
    ["nothing said of commits", { title: "T" }, undefined, DIRTY, false],
  ])("%s", (_, typed, given, session, takes) => {
    expect(takesStaged(form(typed), given, session)).toBe(takes);
  });
});

describe("what stands for the commits", () => {
  const line = (text: string) => ({ type: "line", text });
  const NONE = { type: "none" };
  const UNKNOWN = line(
    "GitDesktop couldn't read this session's commits, so they stay as they are.",
  );
  const SHARED = line(
    "These commits stay as they are, since some of them are on a remote already or came from another branch.",
  );
  it.each<[string, Partial<CommitsRead>, unknown]>([
    ["still read", { isReading: true, commits: THREE }, NONE],
    ["a failed read", { isFailed: true }, UNKNOWN],
    [
      "unknown",
      { commits: commits({ canJoin: false, whyNot: "unknown" }) },
      UNKNOWN,
    ],
    [
      "none",
      { commits: commits({ count: 0, canJoin: false, whyNot: "nothing" }) },
      NONE,
    ],
    ["one", { commits: commits() }, { type: "words", commits: commits() }],
    [
      "one that is shared",
      { commits: commits({ canJoin: false, whyNot: "shared" }) },
      line(
        "This commit stays as it is, since it is on a remote already or came from another branch.",
      ),
    ],
    [
      "several that are shared",
      { commits: { ...THREE, canJoin: false, whyNot: "shared" } },
      SHARED,
    ],
    [
      "several that change nothing",
      { commits: { ...THREE, canJoin: false, whyNot: "nothing" } },
      NONE,
    ],
    ["not asked", {}, NONE],
  ])("%s", (_, given, part) => {
    expect(commitsPart(read(given))).toEqual(part);
  });

  it("waits for the read, and for a title only where its field shows", () => {
    const rest = { nameProblem: null, isGenerating: false };
    expect(
      formHold(form(), { ...rest, read: read({ isReading: true }) })?.reason,
    ).toBe("Counting the session's commits.");
    const three = { ...rest, read: read({ commits: THREE }) };
    const one = { ...rest, read: read({ commits: UNNAMED }) };
    for (const given of [three, one]) {
      expect(formHold(form({ title: "T" }), given)).toBeNull();
      for (const title of [null, " "])
        expect(formHold(form({ title }), given)).toEqual({
          reason: "Required",
          field: "title",
        });
    }
    for (const given of [three, one])
      expect(formHold(form({ pick: "all" }), given)).toBeNull();
    const worded = { ...rest, read: read({ commits: commits() }) };
    expect(formHold(form(), worded)).toBeNull();
  });

  it("holds a text only when it differs from what was given", () => {
    const isHeld = (typed: Partial<BranchForm>) =>
      holdsTyping(form(typed), "retry-uploads", commits());
    expect(isHeld({})).toBe(false);
    expect(isHeld({ pick: "all" })).toBe(false);
    expect(isHeld({ name: "retry-uploads ", title: "Retry uploads" })).toBe(
      false,
    );
    expect(isHeld({ name: "other" })).toBe(true);
    expect(isHeld({ title: "" })).toBe(true);
    expect(isHeld({ description: "More" })).toBe(true);
    const isHeldOver = (typed: Partial<BranchForm>) =>
      holdsTyping(form(typed), "retry-uploads", UNNAMED);
    expect(isHeldOver({})).toBe(false);
    expect(isHeldOver({ title: " ", description: "" })).toBe(false);
    expect(isHeldOver({ title: "T" })).toBe(true);
  });
});

describe("the name field", () => {
  it("starts with the title, past the names that are taken in any way", async () => {
    locals("Retry-Failed-Uploads", "retry-failed-uploads-2/x");
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { name: "retry-failed-uploads-3", remote: "origin" },
      { name: "retry-failed-uploads-4", remote: "fork" },
    ] as never);
    show();
    await waitFor(async () =>
      expect(await nameField()).toHaveValue("retry-failed-uploads-4"),
    );
    expect(screen.queryByText(/already/)).toBeNull();
  });

  it.each([
    ["", "Required"],
    [
      "GD/Session/x",
      "Names under gd/session/ are reserved for agent sessions.",
    ],
    ["fix/upload", "A branch named Fix/Upload already exists."],
    ["fix", "fix can't be used while a branch named Fix/Upload exists."],
    [
      "fix/upload/x",
      "fix/upload/x can't be used while a branch named Fix/Upload exists.",
    ],
    ["gd", "gd can't be used while a branch named gd/session/a exists."],
    ["release", "origin already has a branch named release."],
  ])("says why %j can't be used", async (typed, problem) => {
    locals("Fix/Upload", "gd/session/b");
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { name: "release", remote: "origin" },
    ] as never);
    show();
    await isReady();
    await userEvent.clear(await nameField());
    if (typed) await userEvent.type(await nameField(), typed);
    expect(await nameField()).toHaveAccessibleDescription(problem);
    expect(await nameField()).toBeInvalid();
    await go();
    expect(sent).not.toHaveBeenCalled();
    expect(await nameField()).toHaveFocus();
  });

  it.each(["gd", "gd/session"])(
    "can't be %s for the only session of a repository either, since the next one's goes there",
    async (typed) => {
      locals("main");
      show();
      await isReady();
      await userEvent.clear(await nameField());
      await userEvent.type(await nameField(), typed);
      expect(await nameField()).toHaveAccessibleDescription(
        `${typed} can't be used while a branch named ${OWN} exists.`,
      );
      expect(await nameField()).toBeInvalid();
    },
  );

  it("can be a folder of the name that the branch has from the user", async () => {
    vi.mocked(gitBranches).mockResolvedValue([row("main"), row("gd/foo")]);
    show({
      ...CLEAN,
      workspace: { ...CLEAN.workspace, branch: "gd/foo" },
    });
    await isReady();
    await userEvent.clear(await nameField());
    await userEvent.type(await nameField(), "gd");
    expect(await nameField()).toBeValid();
    await isReady();
  });

  it("holds to the repository's rules, which the started name may break", async () => {
    rules.now = {
      ...EMPTY_BRANCH_RULES,
      naming: { enabled: true, pattern: "feat/*", hint: "" },
    } satisfies BranchRulesConfig;
    show();
    await waitFor(async () =>
      expect(await nameField()).toHaveAccessibleDescription(
        'Branch names must match "feat/*"',
      ),
    );
    expect(await nameField()).toHaveValue("retry-failed-uploads");
  });

  it("says nothing of origin while its branches can't be read", async () => {
    vi.mocked(gitRemoteBranches).mockRejectedValue(new Error("no"));
    show();
    await userEvent.clear(await nameField());
    await userEvent.type(await nameField(), "my fix");
    expect(await nameField()).toHaveAccessibleDescription(
      "Will be created as my-fix",
    );
    expect(await nameField()).toBeValid();
    await isReady();
  });

  it("shows what the engine said of the name, until it is another one", async () => {
    show();
    await isReady();
    await go();
    const { branch, refuse } = sent.mock.calls[0][0];
    expect(branch).toBe("retry-failed-uploads");
    act(() => {
      useAgentDialogs.setState({ isSubmitting: false });
      refuse({
        kind: "agentSession",
        code: "branchName",
        message: "A branch named x exists in another folder.",
      });
    });
    expect(await nameField()).toHaveFocus();
    expect(await nameField()).toHaveAccessibleDescription(
      "A branch named x exists in another folder.",
    );
    await userEvent.type(await nameField(), "-b");
    expect(await nameField()).toBeValid();
  });
});

describe("the commit words", () => {
  const STAGED =
    "Files that are staged in this session's folder go into this commit too.";

  it.each([
    ["one", UNNAMED],
    ["several", THREE],
  ])(
    "start empty and call nothing missing before a press, where nobody wrote them: %s",
    async (_, given) => {
      vi.mocked(sessionCommits).mockResolvedValue(given);
      show();
      expect(await titleField()).toHaveValue("");
      expect(screen.getByLabelText("Description (optional)")).toHaveValue("");
      await screen.findByText("Required");
      expect(await titleField()).toBeValid();
      expect(await titleField()).not.toHaveAccessibleDescription();
      await go();
      expect(sent).not.toHaveBeenCalled();
      expect(await titleField()).toHaveFocus();
      expect(await titleField()).toBeInvalid();
      expect(await titleField()).toHaveAccessibleDescription("Required");
      await userEvent.type(await titleField(), "T");
      await isReady();
      await go();
      expect(sent.mock.calls[0][0].join).toMatchObject({
        title: "T",
        description: "",
      });
    },
  );

  const group = () => screen.queryByRole("radiogroup");
  /** The commits are read again, as after a turn. */
  const endTurn = (rerender: (now: SessionSummary) => void, endedAt: number) =>
    rerender({ ...CLEAN, last: { outcome: "done", endedAt, access: "edit" } });

  it("offers to leave a commit that nobody gave words as it is, which needs no title", async () => {
    vi.mocked(sessionCommits).mockResolvedValue({ ...UNNAMED, staged: "s1" });
    show();
    await titleField();
    expect(group()).toHaveAccessibleName("Commit");
    expect(group()).toHaveTextContent("With a new titleAs it is");
    expect(radio("With a new title")).toBeChecked();
    await userEvent.click(radio("As it is"));
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    expect(screen.queryByText(STAGED)).toBeNull();
    expect(screen.queryByRole("button", { name: /for the commit/ })).toBeNull();
    await isReady();
    await go();
    expect(sent.mock.calls[0][0].join).toBeUndefined();
  });

  it("offers no choice for a commit with words", async () => {
    show();
    await titleField();
    expect(group()).toBeNull();
  });

  it("keeps the pick of leaving them, in sight, whatever the commits become", async () => {
    vi.mocked(sessionCommits).mockResolvedValue(UNNAMED);
    const { rerender } = show();
    await titleField();
    await userEvent.click(radio("As it is"));
    vi.mocked(sessionCommits).mockResolvedValue(THREE);
    endTurn(rerender, 5);
    await waitFor(() => expect(radio("All 3 commits")).toBeChecked());
    expect(group()).toHaveAccessibleName("Commits");
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    vi.mocked(sessionCommits).mockResolvedValue(commits());
    endTurn(rerender, 6);
    await waitFor(() => expect(radio("As it is")).toBeChecked());
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    await userEvent.click(radio("With a new title"));
    expect(await titleField()).toHaveValue("Retry uploads");
    // The choice doesn't go from under the focus.
    expect(radio("With a new title")).toHaveFocus();
    await userEvent.click(radio("As it is"));
    await isReady();
    await go();
    expect(sent.mock.calls[0][0].join).toBeUndefined();
  });

  it("offers one commit or all of several, which need no title", async () => {
    vi.mocked(sessionCommits).mockResolvedValue(THREE);
    show();
    expect(await titleField()).toHaveValue("");
    const group = screen.getByRole("radiogroup", { name: "Commits" });
    expect(group).toHaveTextContent("One commitAll 3 commits");
    await userEvent.click(radio("All 3 commits"));
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    await go();
    expect(sent.mock.calls[0][0].join).toBeUndefined();
  });

  it("keeps what was typed, and follows the session where nothing was", async () => {
    const { rerender } = show();
    expect(await titleField()).toHaveValue("Retry uploads");
    const description = screen.getByLabelText("Description (optional)");
    expect(description).toHaveValue("Three times.");
    await userEvent.type(await titleField(), " again");
    vi.mocked(sessionCommits).mockResolvedValue(THREE);
    rerender({
      ...CLEAN,
      last: { outcome: "done", endedAt: 5, access: "edit" },
    });
    await screen.findByRole("radio", { name: "One commit" });
    expect(await titleField()).toHaveValue("Retry uploads again");
    expect(screen.getByLabelText("Description (optional)")).toHaveValue("");
  });

  it("asks for a title, and lands on it", async () => {
    show();
    expect(await titleField()).toBeRequired();
    await userEvent.clear(await titleField());
    expect(await titleField()).toHaveAccessibleDescription("Required");
    await go();
    expect(sent).not.toHaveBeenCalled();
    expect(await titleField()).toHaveFocus();
  });

  it("says under the one commit's words that staged files go along", async () => {
    vi.mocked(sessionCommits).mockResolvedValue({ ...THREE, staged: "s1" });
    show();
    expect(await titleField()).toHaveAccessibleDescription(STAGED);
    expect(screen.getByText(STAGED)).toBeVisible();
    await userEvent.type(await titleField(), "T");
    await userEvent.clear(await titleField());
    expect(await titleField()).toHaveAccessibleDescription(
      `Required ${STAGED}`,
    );
    await userEvent.click(radio("All 3 commits"));
    expect(screen.queryByText(STAGED)).toBeNull();
    await userEvent.click(radio("One commit"));
    expect(screen.getByText(STAGED)).toBeVisible();
  });

  it("says it of one commit only while that gets other words", async () => {
    vi.mocked(sessionCommits).mockResolvedValue(commits({ staged: "s1" }));
    show();
    await userEvent.type(await titleField(), "!");
    expect(await titleField()).toHaveAccessibleDescription(STAGED);
    await userEvent.type(await titleField(), "{Backspace}");
    expect(await titleField()).not.toHaveAccessibleDescription();
    expect(screen.queryByText(STAGED)).toBeNull();
  });

  it("keeps the fields as they were sent", async () => {
    show();
    await isReady();
    await go();
    expect(await nameField()).toHaveAttribute("readonly");
    expect(await titleField()).toHaveAttribute("readonly");
    for (const button of screen.getAllByRole("button", {
      name: /Generate from changes/,
    }))
      expect(button).toHaveAccessibleDescription("The session is being kept.");
    await userEvent.keyboard("{Control>}g{/Control}");
    expect(createAiClient).not.toHaveBeenCalled();
  });
});

describe("the two generators", () => {
  const press = () => userEvent.keyboard("{Control>}g{/Control}");
  const running = () => screen.findByRole("button", { name: /Generating…/ });

  it.each([
    ["in the name field", nameField, "feat/retry", "name"],
    ["in the title field", titleField, "feat: retry\n\nWhy.", "words"],
    [
      "on a button",
      async () => screen.getByText("Go"),
      "feat: retry\n\nWhy.",
      "words",
    ],
  ] as const)("the shortcut %s", async (_, at, answer, writes) => {
    show();
    await isReady();
    await waitFor(() => expect(gitBranchAhead).toHaveBeenCalled());
    act(() => undefined);
    const field = await at();
    act(() => field.focus());
    await press();
    await running();
    await waitFor(() => expect(feeds).toHaveLength(1));
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
      "Wait for the suggestion, or cancel it.",
    );
    // Enter gets past a held button.
    await userEvent.keyboard("{Enter}");
    expect(sent).not.toHaveBeenCalled();
    await act(async () => {
      feeds[0].push(answer);
      feeds[0].end();
    });
    await isReady();
    expect(await nameField()).toHaveValue(
      writes === "name" ? "feat/retry" : "retry-failed-uploads",
    );
    expect(await titleField()).toHaveValue(
      writes === "name" ? "Retry uploads" : "feat: retry",
    );
    const range = vi.mocked(gitBranchDiff).mock.calls[0].slice(1, 3);
    expect(range).toEqual([
      `${BASE}^{commit}`,
      writes === "name" ? `refs/heads/${OWN}` : `${id40("c")}^{commit}`,
    ]);
  });

  it("names from the name field's own button where no words show", async () => {
    vi.mocked(sessionCommits).mockResolvedValue(
      commits({ count: 0, all: 0, canJoin: false, whyNot: "nothing" }),
    );
    vi.mocked(gitBranchAhead).mockResolvedValue([]);
    show();
    await isReady();
    const button = screen.getByRole("button", { name: /Generate from/ });
    await waitFor(() =>
      expect(button).toHaveAccessibleDescription(
        "This session has no commits yet to name the branch after.",
      ),
    );
  });

  it.each([
    ["the dialog closes", (opening: AgentDialog) => closeAgentDialog(opening)],
    [
      "the repository changes",
      () => useUiStore.setState({ repoPath: "C:/repos/docs" }),
    ],
  ])("stops when %s", async (_, close) => {
    const { opening } = show();
    await act(async () => (await titleField()).focus());
    await press();
    await waitFor(() => expect(signals).toHaveLength(1));
    act(() => close(opening));
    await waitFor(() => expect(signals[0].aborted).toBe(true));
  });

  it("stops when its fields go", async () => {
    vi.mocked(sessionCommits).mockResolvedValue(THREE);
    show();
    await act(async () => (await titleField()).focus());
    await press();
    await waitFor(() => expect(signals).toHaveLength(1));
    await userEvent.click(radio("All 3 commits"));
    await waitFor(() => expect(signals[0].aborted).toBe(true));
    await isReady();
  });

  it("drops what lands under a press", async () => {
    show();
    await act(async () => (await titleField()).focus());
    await press();
    await waitFor(() => expect(feeds).toHaveLength(1));
    act(() => useAgentDialogs.setState({ isSubmitting: true }));
    await act(async () => {
      feeds[0].push("feat: late");
      feeds[0].end();
    });
    expect(await titleField()).toHaveValue("Retry uploads");
  });

  it("are gone with the AI features", async () => {
    settings.hideAi = true;
    show();
    await isReady();
    expect(
      screen.queryByRole("button", { name: /Generate|Set up/ }),
    ).toBeNull();
  });

  it("lead to Settings without a provider", async () => {
    settings.provider = "anthropic";
    show();
    await titleField();
    expect(
      screen.getByRole("button", { name: "Set up AI to name branches" }),
    ).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", {
        name: "Set up AI to write commit messages",
      }),
    );
    expect(useAgentDialogs.getState().dialog).toBeNull();
    await waitFor(() => expect(useUiStore.getState().view).toBe("settings"));
  });
});

describe("the commits read", () => {
  const later = () => {
    let answer: (now: SessionCommits) => void = () => undefined;
    vi.mocked(sessionCommits).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    return async (now: SessionCommits) => act(async () => answer(now));
  };
  const use = (session = CLEAN, anew = false) =>
    renderHook(({ now }) => useCommits(now, { anew }), {
      wrapper,
      initialProps: { now: session },
    });

  it("counts the commits again when the dialog opens", async () => {
    const header = use();
    await waitFor(() => expect(header.result.current.commits?.count).toBe(1));
    const answer = later();
    const dialog = use(CLEAN, true);
    expect(dialog.result.current).toMatchObject({
      commits: undefined,
      isReading: true,
    });
    expect(header.result.current).toMatchObject({
      commits: { count: 1 },
      isReading: false,
    });
    await answer(THREE);
    await waitFor(() =>
      expect(dialog.result.current).toMatchObject({
        commits: { count: 3 },
        isReading: false,
      }),
    );
    expect(header.result.current.commits?.count).toBe(3);
  });

  it("reads the commits again when the branch has a newer commit", async () => {
    const header = use();
    await waitFor(() => expect(header.result.current.isReading).toBe(false));
    vi.mocked(sessionCommits).mockClear();
    const answer = later();
    const list = (date: string) =>
      act(async () => {
        client.setQueryData(repoKeys.branches(REPO), [row(OWN, date)]);
      });
    await list("2026-03-11T11:00:00Z");
    await waitFor(() => expect(sessionCommits).toHaveBeenCalledTimes(1));
    // The header keeps what it has meanwhile.
    expect(header.result.current).toMatchObject({
      commits: { count: 1 },
      isReading: true,
    });
    await answer(THREE);
    await waitFor(() =>
      expect(header.result.current).toMatchObject({
        commits: { count: 3 },
        isReading: false,
      }),
    );
  });

  it("reads anew for a dialog when a branch is back where it was", async () => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const dialog = use(CLEAN, true);
    await waitFor(() => expect(dialog.result.current.isReading).toBe(false));
    for (const date of ["2026-03-11T11:00:00Z", "2026-03-11T10:00:00Z"]) {
      vi.mocked(sessionCommits).mockClear();
      await act(async () => {
        client.setQueryData(repoKeys.branches(REPO), [row(OWN, date)]);
      });
      await waitFor(() => expect(sessionCommits).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(dialog.result.current.commits?.count).toBe(1));
    }
  });

  it.each<[string, Partial<SessionSummary>, boolean]>([
    ["is kept", { kept: true }, true],
    [
      "has something running that the agent started",
      { background: true },
      true,
    ],
    ["works", { phase: "running" }, false],
    [
      "has no branch",
      { workspace: { ...CLEAN.workspace, mode: "checkout" } },
      false,
    ],
    ["has no base", { workspace: { ...CLEAN.workspace, base: "" } }, false],
  ])("a session that %s", async (_, change, isRead) => {
    // As the app has it before the tab shows.
    client.setQueryData(repoKeys.branches(REPO), [row(OWN)]);
    const { result } = use({ ...CLEAN, ...change });
    await waitFor(() => expect(result.current.isReading).toBe(false));
    expect(sessionCommits).toHaveBeenCalledTimes(isRead ? 1 : 0);
  });

  it("is no count for a dialog once it fails, and is read again on demand", async () => {
    const dialog = use(CLEAN, true);
    const header = use();
    await waitFor(() => expect(dialog.result.current.commits?.count).toBe(1));
    vi.mocked(sessionCommits).mockRejectedValueOnce(new Error("no"));
    await act(() => rereadCommits(client));
    await waitFor(() =>
      expect(dialog.result.current).toMatchObject({
        commits: undefined,
        isReading: false,
        isFailed: true,
      }),
    );
    expect(header.result.current.commits?.count).toBe(1);
  });
});

describe("the lazy body", () => {
  it("has the branch list read again at every opening", async () => {
    const reread = vi.spyOn(client, "invalidateQueries");
    const dialog: AgentDialog = { kind: "push", id: "a", repoPath: REPO };
    const { container } = render(
      <AgentDialogs dialog={dialog} open onClosed={() => undefined} />,
      { wrapper },
    );
    expect(container).toBeEmptyDOMElement();
    expect(reread.mock.calls).toEqual([
      [{ queryKey: repoKeys.branches(REPO) }],
    ]);
  });
});
