import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CommitBox } from "@/features/commit/CommitBox";
import { useCommitSubmit } from "@/features/commit/useCommitSubmit";
import { gitCommit } from "@/lib/git/api";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { type CommitDraft, commitDraftKey, useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { unmockedCommands } from "./setup";

// What a failed commit puts back: the store's rule, then the commit box with its
// real useCommitSubmit and useCommit over a stubbed git write.
const REPO = "C:/repo";
const REPO_B = "C:/repo-b";
const MAIN = commitDraftKey(REPO, "main");
const OTHER = commitDraftKey(REPO, "other");
const RENAMED = commitDraftKey(REPO, "renamed");
const B_MAIN = commitDraftKey(REPO_B, "main");
const rules = vi.hoisted(() => ({ settling: false }));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => ({
    data: {
      branch: { name: "main", oid: "1111111" },
      entries: [{ path: "a.txt", staged: "modified", unstaged: null }],
    },
  }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitCommit: vi.fn(),
}));
vi.mock("@/lib/branch-rules/queries", () => ({
  useEffectiveBranchRules: () => ({}),
  useEffectiveBranchRulesSettling: () => rules.settling,
}));
vi.mock("@/lib/branch-rules/match", () => ({
  requiresPullRequest: () => false,
}));
vi.mock("@/features/commit/CoAuthorPicker", () => ({
  CoAuthorPicker: () => null,
}));
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: () => undefined,
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: () => undefined,
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => false,
  useAiConfigured: () => false,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const store = () => useUiStore.getState();

beforeEach(() => {
  rules.settling = false;
  vi.mocked(toastError).mockClear();
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  useUiStore.setState(useUiStore.getInitialState(), true);
  act(() => useUiStore.setState({ repoTab: "changes", repoPath: REPO }));
});

afterEach(() => {
  act(() => useUiStore.setState(useUiStore.getInitialState(), true));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const ada = { name: "Ada", email: "ada@x.dev" };
const bob = { name: "Bob", email: "bob@x.dev" };
const FAILED: CommitDraft = {
  title: "Fix parser",
  body: "Handles tabs.",
  coAuthors: [ada],
  aiGenerated: false,
  amendingHash: null,
  amendingBranch: null,
};

/** The live fields in a draft's shape. */
function live(): CommitDraft {
  const s = store();
  return {
    title: s.commitTitle,
    body: s.commitBody,
    coAuthors: s.commitCoAuthors,
    aiGenerated: s.commitAiGenerated,
    amendingHash: s.amendingHash,
    amendingBranch: s.amendingBranch,
  };
}

/** Writes `newer` as the user would, field by field into the live draft. */
function write(newer: Partial<CommitDraft>) {
  const s = store();
  if (newer.title !== undefined) s.setCommitTitle(newer.title);
  if (newer.body !== undefined) s.setCommitBody(newer.body);
  if (newer.coAuthors) s.setCommitCoAuthors(newer.coAuthors);
  if (newer.aiGenerated) s.setCommitAiGenerated(true);
}

/** A commit pressed under `key` in `repo`; call the result to let it fail. */
function pressed(key: string | null, repo = REPO) {
  const id = store().filePendingCommit(repo, key);
  return (draft: CommitDraft) => store().restoreCommitDraft(draft, id);
}

/** The real repository change, so what it resets is what the app resets. */
const openRepo = (root: string) =>
  act(() => store().openRepo({ root, name: root }));

const AMEND = { amendingHash: "1111111", amendingBranch: "main" };
const RULE: {
  name: string;
  failed?: Partial<CommitDraft>;
  newer: Partial<CommitDraft>;
  want: Partial<CommitDraft>;
}[] = [
  {
    name: "an empty target takes the draft back as it was",
    newer: {},
    want: {},
  },
  {
    name: "a typed title goes under the failed body",
    newer: { title: "Next" },
    want: { body: "Handles tabs.\n\nNext" },
  },
  {
    name: "a typed body goes under the failed body",
    newer: { body: "More notes" },
    want: { body: "Handles tabs.\n\nMore notes" },
  },
  {
    name: "a typed title and body both go under the failed body",
    newer: { title: "Next", body: "More notes" },
    want: { body: "Handles tabs.\n\nNext\n\nMore notes" },
  },
  {
    name: "a failed message without a body leaves no blank lead",
    failed: { body: "" },
    newer: { title: "Next" },
    want: { body: "Next" },
  },
  {
    name: "a blank failed title takes the newer one, once",
    failed: { title: "" },
    newer: { title: "Next", body: "More notes" },
    want: { title: "Next", body: "Handles tabs.\n\nMore notes" },
  },
  {
    name: "co-authors join without duplicates, the failed commit's first",
    newer: { coAuthors: [bob, { name: "ada", email: "ADA@x.dev" }] },
    want: { coAuthors: [ada, bob] },
  },
  {
    name: "an amend keeps its target",
    failed: AMEND,
    newer: { title: "Next" },
    want: { ...AMEND, body: "Handles tabs.\n\nNext" },
  },
  {
    name: "identical text is not doubled",
    newer: { title: FAILED.title, body: FAILED.body, coAuthors: [bob] },
    want: { coAuthors: [ada, bob] },
  },
  {
    name: "AI text above hand-written text still counts as AI",
    failed: { aiGenerated: true },
    newer: { title: "Next" },
    want: { aiGenerated: true, body: "Handles tabs.\n\nNext" },
  },
  {
    name: "AI text under hand-written text still counts as AI",
    newer: { title: "Next", aiGenerated: true },
    want: { aiGenerated: true, body: "Handles tabs.\n\nNext" },
  },
  {
    name: "an AI mark left on an emptied draft doesn't count",
    newer: { title: "", aiGenerated: true, coAuthors: [bob] },
    want: { coAuthors: [ada, bob] },
  },
];

describe("restoreCommitDraft", () => {
  it.each(RULE)("$name", ({ failed, newer, want }) => {
    store().loadCommitDraft(MAIN);
    write(newer);
    const draft = { ...FAILED, ...failed };
    pressed(MAIN)(draft);
    expect(live()).toEqual({ ...draft, ...want });
    expect(store().commitDrafts[MAIN]).toEqual(live());
  });

  it("merges in the failed commit's own draft while another branch is active", () => {
    store().loadCommitDraft(MAIN);
    write({ title: "Next" });
    store().loadCommitDraft(OTHER);
    write({ title: "Other work" });
    pressed(MAIN)(FAILED);
    expect(store().commitDrafts[MAIN]).toEqual({
      ...FAILED,
      body: "Handles tabs.\n\nNext",
    });
    expect(live().title).toBe("Other work");
    expect(live().body).toBe("");
    expect(store().commitDrafts[OTHER]).toEqual(live());
  });

  it("follows a branch renamed meanwhile, the amend's branch with it", () => {
    store().loadCommitDraft(MAIN);
    write({ title: "Next" });
    const fail = pressed(MAIN);
    store().migrateCommitDraft(REPO, "main", "renamed");
    fail({ ...FAILED, ...AMEND });
    expect(store().commitDrafts[MAIN]).toBeUndefined();
    expect(store().commitDrafts[RENAMED]).toEqual({
      ...FAILED,
      body: "Handles tabs.\n\nNext",
      amendingHash: "1111111",
      amendingBranch: "renamed",
    });
    expect(live()).toEqual(store().commitDrafts[RENAMED]);
  });

  it("merges in the live fields when the draft has no branch to key by", () => {
    write({ title: "Next" });
    pressed(null)(FAILED);
    expect(live()).toEqual({ ...FAILED, body: "Handles tabs.\n\nNext" });
    expect(store().commitDrafts).toEqual({});
  });

  it("leaves another repository's detached draft alone", () => {
    const fail = pressed(null);
    openRepo(REPO_B);
    write({ title: "Other work" });
    fail(FAILED);
    expect(live()).toMatchObject({ title: "Other work", body: "" });
    expect(store().commitDrafts).toEqual({});
  });

  it.each([
    ["branch", () => store().loadCommitDraft(OTHER)],
    [
      "repository",
      () => {
        openRepo(REPO_B);
        store().loadCommitDraft(B_MAIN);
      },
    ],
  ])("follows a rename through a %s switch after it", (_name, leave) => {
    store().loadCommitDraft(MAIN);
    const fail = pressed(MAIN);
    store().migrateCommitDraft(REPO, "main", "renamed");
    leave();
    write({ title: "Other work" });
    fail({ ...FAILED, ...AMEND });
    expect(live()).toMatchObject({ title: "Other work", body: "" });
    expect(store().commitDrafts[MAIN]).toBeUndefined();
    expect(store().commitDrafts[RENAMED]).toEqual({
      ...FAILED,
      amendingHash: "1111111",
      amendingBranch: "renamed",
    });
  });

  it("follows a rename made after the switch", () => {
    store().loadCommitDraft(MAIN);
    const fail = pressed(MAIN);
    store().loadCommitDraft(OTHER);
    store().migrateCommitDraft(REPO, "main", "step");
    store().migrateCommitDraft(REPO, "step", "renamed");
    fail(FAILED);
    expect(Object.keys(store().commitDrafts)).toEqual([RENAMED]);
  });

  it("keeps a new branch under the old name apart from the renamed one", () => {
    store().loadCommitDraft(MAIN);
    const fail = pressed(MAIN);
    store().migrateCommitDraft(REPO, "main", "renamed");
    store().loadCommitDraft(MAIN);
    write({ title: "New main" });
    const failNew = pressed(MAIN);
    fail(FAILED);
    expect(live().title).toBe("New main");
    expect(store().commitDrafts[RENAMED]).toEqual(FAILED);
    failNew({ ...FAILED, title: "On the new main" });
    expect(live()).toMatchObject({
      title: "On the new main",
      body: "Handles tabs.\n\nNew main",
    });
  });

  it("keeps commits pending in two repositories apart", () => {
    store().loadCommitDraft(MAIN);
    const failA = pressed(MAIN);
    openRepo(REPO_B);
    store().loadCommitDraft(B_MAIN);
    const failB = pressed(B_MAIN, REPO_B);
    store().migrateCommitDraft(REPO, "main", "renamed");
    failB({ ...FAILED, title: "In B" });
    failA({ ...FAILED, title: "In A" });
    expect(live().title).toBe("In B");
    expect(store().commitDrafts[B_MAIN]?.title).toBe("In B");
    expect(store().commitDrafts[RENAMED]?.title).toBe("In A");
    expect(store().commitDrafts[MAIN]).toBeUndefined();
    expect(store().pendingCommits).toEqual({});
  });
});

describe("a commit that fails after the user typed on", () => {
  /** Commits "Fix parser" / "Handles tabs." and leaves it running. */
  async function startCommit() {
    let fail!: (e: unknown) => void;
    vi.mocked(gitCommit).mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const box = () => (
      <QueryClientProvider client={client}>
        <CommitBox repoPath={REPO} />
      </QueryClientProvider>
    );
    const { rerender } = render(box());
    const user = userEvent.setup();
    const title = screen.getByPlaceholderText("Commit title");
    const body = screen.getByPlaceholderText("Description (optional)");
    await user.type(title, "Fix parser");
    await user.type(body, "Handles tabs.");
    await user.click(screen.getByRole("button", { name: /Commit \(1\)/ }));
    await waitFor(() => expect(gitCommit).toHaveBeenCalled());
    expect(title).toHaveValue("");
    return {
      user,
      title,
      body,
      rerender: () => rerender(box()),
      fail: async () => {
        await act(async () =>
          fail({ kind: "git", message: "hook failed", stderr: "hook failed" }),
        );
        await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      },
    };
  }

  it("puts the failed message back above what was typed", async () => {
    const { user, title, body, fail } = await startCommit();
    await user.type(title, "Next");
    await user.type(body, "More notes");
    await fail();
    expect(title).toHaveValue("Fix parser");
    expect(body).toHaveValue("Handles tabs.\n\nNext\n\nMore notes");
  });

  it("waits for a running generation, whose chunks replace the whole message", async () => {
    const { title, body, fail } = await startCommit();
    act(() => {
      store().setGenerating(true);
      store().setCommitDraft("Dra", "");
    });
    await fail();
    act(() => store().setCommitDraft("Drafted title", "Drafted body"));
    act(() => {
      store().setCommitAiGenerated(true);
      store().setGenerating(false);
    });
    expect(title).toHaveValue("Fix parser");
    expect(body).toHaveValue("Handles tabs.\n\nDrafted title\n\nDrafted body");
    // Restored once: a later run's end leaves the draft alone.
    act(() => store().setGenerating(true));
    act(() => store().setGenerating(false));
    expect(body).toHaveValue("Handles tabs.\n\nDrafted title\n\nDrafted body");
  });

  it("says a commit is running, ahead of every other reason", async () => {
    const { user, title, rerender, fail } = await startCommit();
    const reasonOf = () => {
      const button = screen.getByRole("button", { name: /Commit \(1\)/ });
      expect(button).toHaveAttribute("aria-disabled", "true");
      return button;
    };
    // No title typed yet.
    expect(reasonOf()).toHaveAccessibleDescription("A commit is running");
    await user.type(title, "Next");
    expect(reasonOf()).toHaveAccessibleDescription("A commit is running");
    rules.settling = true;
    rerender();
    expect(reasonOf()).toHaveAccessibleDescription("A commit is running");
    await fail();
    await waitFor(() =>
      expect(reasonOf()).toHaveAccessibleDescription(
        "Checking branch protection rules…",
      ),
    );
  });

  it("files the running commit until its message is back", async () => {
    const { fail } = await startCommit();
    expect(Object.values(store().pendingCommits)).toEqual([
      { repoPath: REPO, pressedKey: MAIN, key: MAIN },
    ]);
    act(() => store().setGenerating(true));
    await fail();
    expect(Object.values(store().pendingCommits)).toHaveLength(1);
    act(() => store().setGenerating(false));
    expect(store().pendingCommits).toEqual({});
    expect(live().title).toBe("Fix parser");
  });
});

describe("the hold while a commit runs", () => {
  type Submit = ReturnType<typeof useCommitSubmit>;
  type Landed = Awaited<ReturnType<typeof gitCommit>>;

  /** The commit box over the dialog's own instance of the hook. */
  function renderSurfaces() {
    const landings: (() => void)[] = [];
    vi.mocked(gitCommit).mockReset();
    vi.mocked(gitCommit).mockImplementation(
      () =>
        new Promise((resolve) => {
          landings.push(() =>
            resolve({ hash: "2222222", raced: null } as unknown as Landed),
          );
        }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const dialog: { current: Submit | null } = { current: null };
    function Dialog({ repo }: { repo: string }) {
      const submit = useCommitSubmit(repo, { inDialog: true });
      useEffect(() => {
        dialog.current = submit;
      });
      return null;
    }
    const tree = (repo: string) => (
      <QueryClientProvider client={client}>
        <CommitBox repoPath={repo} />
        <Dialog repo={repo} />
      </QueryClientProvider>
    );
    const { rerender } = render(tree(REPO));
    return {
      dialog: () => {
        if (!dialog.current) throw new Error("the dialog never rendered");
        return dialog.current;
      },
      land: () => act(async () => landings.shift()?.()),
      switchTo: (repo: string) => {
        openRepo(repo);
        rerender(tree(repo));
      },
      type: (title: string) => act(() => store().setCommitTitle(title)),
    };
  }
  const button = () => screen.getByRole("button", { name: /Commit \(1\)/ });

  it.each(["the box", "the dialog"])(
    "a press in %s holds both",
    async (from) => {
      const { dialog, type, land } = renderSurfaces();
      type("Fix parser");
      expect(dialog().canCommit).toBe(true);
      if (from === "the box") await userEvent.click(button());
      else await act(async () => void dialog().doCommit());
      type("Next");
      await waitFor(() =>
        expect(dialog()).toMatchObject({
          committing: true,
          canCommit: false,
          commitDisabledReason: "A commit is running",
        }),
      );
      expect(button()).toHaveAttribute("aria-disabled", "true");
      expect(button()).toHaveAccessibleDescription("A commit is running");
      await land();
      await waitFor(() => expect(dialog().canCommit).toBe(true));
      expect(button()).not.toHaveAttribute("aria-disabled", "true");
      expect(gitCommit).toHaveBeenCalledTimes(1);
      expect(store().pendingCommits).toEqual({});
    },
  );

  it("refuses a second press made from the render before the first", async () => {
    const { dialog, type, land } = renderSurfaces();
    type("Fix parser");
    const stale = dialog().doCommit;
    await act(async () => {
      void dialog().doCommit();
      void stale();
    });
    expect(gitCommit).toHaveBeenCalledTimes(1);
    type("Next");
    await act(async () => void stale());
    expect(gitCommit).toHaveBeenCalledTimes(1);
    expect(live().title).toBe("Next");
    await land();
  });

  it("holds only the repository it runs in, there and back", async () => {
    const { dialog, type, land, switchTo } = renderSurfaces();
    type("Fix parser");
    await act(async () => void dialog().doCommit());
    switchTo(REPO_B);
    type("In B");
    expect(dialog()).toMatchObject({
      committing: false,
      canCommit: true,
      commitDisabledReason: null,
    });
    expect(button()).not.toHaveAttribute("aria-disabled", "true");
    await act(async () => void dialog().doCommit());
    expect(gitCommit).toHaveBeenCalledTimes(2);
    expect(dialog().committing).toBe(true);
    switchTo(REPO);
    type("Next");
    expect(dialog().commitDisabledReason).toBe("A commit is running");
    expect(button()).toHaveAccessibleDescription("A commit is running");
    await land();
    await waitFor(() => expect(dialog().canCommit).toBe(true));
    switchTo(REPO_B);
    expect(dialog().committing).toBe(true);
    await land();
    await waitFor(() => expect(dialog().committing).toBe(false));
  });
});
