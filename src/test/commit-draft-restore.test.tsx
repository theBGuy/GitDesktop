import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { toast } from "sonner";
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
import { CommitDialog } from "@/features/commit/CommitDialog";
import { useCommitSubmit } from "@/features/commit/useCommitSubmit";
import { gitCommit } from "@/lib/git/api";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { type CommitDraft, commitDraftKey, useUiStore } from "@/lib/stores/ui";
import { toastError, toastErrorWithNote } from "@/lib/toast";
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
const head = vi.hoisted(() => ({ name: "main" as string | null }));

vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useRepoStatus: () => ({
    data: {
      branch: { name: head.name, oid: "1111111" },
      entries: [{ path: "a.txt", staged: "modified", unstaged: null }],
    },
  }),
  useWorkingLineStats: () => ({ data: undefined }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitCommit: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (repo: string) => `${repo}/.git`,
}));
vi.mock("@/lib/commit-options/queries", () => ({
  useCommitOptions: () => ({
    read: {
      status: "ready",
      options: { signoff: false, pushAfterCommit: false },
    },
    retry: () => undefined,
  }),
  useSaveCommitOption: () => ({ mutateAsync: vi.fn() }),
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
  toastErrorWithNote: vi.fn(),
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
  head.name = "main";
  vi.mocked(toastError).mockClear();
  vi.mocked(toastErrorWithNote).mockClear();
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
  skipHooks: false,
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
    skipHooks: s.commitSkipHooks,
  };
}

/** Writes `newer` as the user would, field by field into the live draft. */
function write(newer: Partial<CommitDraft>) {
  const s = store();
  if (newer.title !== undefined) s.setCommitTitle(newer.title);
  if (newer.body !== undefined) s.setCommitBody(newer.body);
  if (newer.coAuthors) s.setCommitCoAuthors(newer.coAuthors);
  if (newer.aiGenerated) s.setCommitAiGenerated(true);
  if (newer.skipHooks) s.setCommitSkipHooks(true);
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
  {
    name: "the failed commit's skip-hooks flag stays on over newer text",
    failed: { skipHooks: true },
    newer: { title: "Next" },
    want: { skipHooks: true, body: "Handles tabs.\n\nNext" },
  },
  {
    name: "a skip-hooks flag ticked with newer text joins the failed draft",
    newer: { title: "Next", skipHooks: true },
    want: { skipHooks: true, body: "Handles tabs.\n\nNext" },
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

  it("takes the live skip-hooks flag when the draft has no branch to key by", () => {
    write({ title: "Next", skipHooks: true });
    pressed(null)(FAILED);
    expect(live()).toEqual({
      ...FAILED,
      body: "Handles tabs.\n\nNext",
      skipHooks: true,
    });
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

  it.each([
    [
      "drops a gone branch's draft under the new name",
      () => store().loadCommitDraft(OTHER),
      {},
    ],
    [
      "keeps text typed under a new name already on screen",
      () => {
        store().loadCommitDraft(RENAMED);
        write({ title: "Typed since" });
      },
      { body: "Handles tabs.\n\nTyped since" },
    ],
  ])("%s when the renamed branch has a commit pending", (_name, move, want) => {
    store().loadCommitDraft(RENAMED);
    write({ title: "Old draft" });
    store().loadCommitDraft(MAIN);
    const fail = pressed(MAIN);
    move();
    store().migrateCommitDraft(REPO, "main", "renamed");
    fail(FAILED);
    expect(store().commitDrafts[RENAMED]).toEqual({ ...FAILED, ...want });
  });

  describe("text under the new name when a rename settles", () => {
    const OLD_DRAFT = { ...FAILED, title: "Old name's" };
    const merged = (over: Partial<CommitDraft>) => ({
      ...OLD_DRAFT,
      body: "Handles tabs.\n\nTyped since",
      ...over,
    });
    const typedAlone = {
      ...FAILED,
      title: "Typed since",
      body: "",
      coAuthors: [],
    };
    const away = () => store().loadCommitDraft(OTHER);
    const awayAndBack = () => {
      away();
      store().noteDraftMetByRename(RENAMED);
      store().loadCommitDraft(RENAMED);
    };
    const awayInB = () => {
      openRepo(REPO_B);
      store().loadCommitDraft(B_MAIN);
    };
    const stay = () => undefined;

    /** `old`: what the old name holds: a draft, a commit still pending at the settle
     *  (it fails after), one that failed before it, or nothing. */
    it.each<{
      name: string;
      old: "draft" | "amend" | "pending" | "failed" | "nothing";
      typed: boolean;
      then: () => void;
      want: CommitDraft | undefined;
      saved?: boolean;
    }>([
      {
        name: "typed text goes under the old name's draft",
        old: "draft",
        typed: true,
        then: stay,
        want: merged({}),
      },
      {
        name: "typed text goes under the old name's draft, the user elsewhere",
        old: "draft",
        typed: true,
        then: away,
        want: merged({}),
      },
      {
        name: "typed text survives a round trip before the settle",
        old: "draft",
        typed: true,
        then: awayAndBack,
        want: merged({}),
      },
      {
        name: "typed text goes under an amend, whose pin follows the rename",
        old: "amend",
        typed: true,
        then: stay,
        want: merged({ amendingHash: "1111111", amendingBranch: "renamed" }),
      },
      {
        name: "typed text goes under a message that failed before the settle",
        old: "failed",
        typed: true,
        then: stay,
        want: merged({}),
      },
      {
        name: "typed text goes under a message that failed before the settle, the user in another repository",
        old: "failed",
        typed: true,
        then: awayInB,
        want: merged({}),
      },
      {
        name: "typed text where nothing was saved goes under a failed message",
        old: "failed",
        typed: true,
        then: stay,
        saved: false,
        want: merged({}),
      },
      {
        name: "typed text goes under a message that fails after the settle, the user elsewhere",
        old: "pending",
        typed: true,
        then: away,
        want: merged({}),
      },
      {
        name: "typed text stays alone when the old name has nothing",
        old: "nothing",
        typed: true,
        then: stay,
        want: typedAlone,
      },
      {
        name: "an unchanged draft loses on screen",
        old: "draft",
        typed: false,
        then: stay,
        want: OLD_DRAFT,
      },
      {
        name: "an unchanged draft loses off screen",
        old: "draft",
        typed: false,
        then: away,
        want: OLD_DRAFT,
      },
      {
        name: "an unchanged draft loses to a pending commit on screen",
        old: "pending",
        typed: false,
        then: stay,
        want: OLD_DRAFT,
      },
    ])("$name", ({ old, typed, then, want, saved = true }) => {
      if (saved) {
        store().loadCommitDraft(RENAMED);
        write({ title: "Gone branch's" });
      }
      store().loadCommitDraft(MAIN);
      if (old === "draft" || old === "amend") write(OLD_DRAFT);
      if (old === "amend")
        store().landAmend("1111111", "main", OLD_DRAFT.title, OLD_DRAFT.body);
      const fail =
        old === "pending" || old === "failed" ? pressed(MAIN) : () => undefined;
      store().noteDraftMetByRename(RENAMED);
      store().loadCommitDraft(RENAMED);
      if (typed) write({ title: "Typed since" });
      if (old === "failed") fail(OLD_DRAFT);
      then();
      store().migrateCommitDraft(REPO, "main", "renamed");
      expect(store().draftsMetByRename).toEqual({});
      if (old === "pending") {
        // Nothing of the gone branch's is left on screen while the commit runs.
        if (then === stay) expect(live().title).toBe("");
        fail(OLD_DRAFT);
      }
      expect(store().commitDrafts[MAIN]).toBeUndefined();
      expect(store().commitDrafts[RENAMED]).toEqual(want);
      if (then === stay || then === awayAndBack) expect(live()).toEqual(want);
      else expect(live().title).toBe("");
    });
  });

  describe("only what changed under the new name is carried", () => {
    const eve = { name: "Eve", email: "eve@x.dev" };
    const GONE: CommitDraft = {
      title: "Gone title",
      body: "Gone body",
      coAuthors: [eve],
      aiGenerated: true,
      amendingHash: null,
      amendingBranch: null,
      skipHooks: false,
    };
    const BLANK: CommitDraft = {
      title: "",
      body: "",
      coAuthors: [],
      aiGenerated: false,
      amendingHash: null,
      amendingBranch: null,
      skipHooks: false,
    };
    /** Shows the gone branch's draft under the new name, `old` waiting under the old
     *  one; returns the settle. */
    const meetGone = (old?: CommitDraft, gone: Partial<CommitDraft> = {}) => {
      store().loadCommitDraft(RENAMED);
      write({ ...GONE, ...gone });
      store().loadCommitDraft(MAIN);
      if (old) write(old);
      store().noteDraftMetByRename(RENAMED);
      store().loadCommitDraft(RENAMED);
      return () => store().migrateCommitDraft(REPO, "main", "renamed");
    };

    it.each<{
      name: string;
      gone?: Partial<CommitDraft>;
      edit: () => void;
      under: Partial<CommitDraft>;
      alone: Partial<CommitDraft> | null;
    }>([
      {
        name: "a replaced title",
        edit: () => write({ title: "Mine" }),
        under: { body: "Handles tabs.\n\nMine", aiGenerated: true },
        alone: { title: "Mine", aiGenerated: true },
      },
      {
        name: "a replaced body",
        edit: () => write({ body: "Mine" }),
        under: { body: "Handles tabs.\n\nMine", aiGenerated: true },
        alone: { body: "Mine", aiGenerated: true },
      },
      {
        name: "an added co-author",
        edit: () => write({ coAuthors: [eve, bob] }),
        under: { coAuthors: [ada, bob] },
        alone: { coAuthors: [bob] },
      },
      {
        name: "a cleared title, nothing else",
        edit: () => write({ title: "" }),
        under: {},
        alone: null,
      },
      {
        name: "a cleared body beside a replaced title",
        edit: () => write({ title: "Mine", body: "" }),
        under: { body: "Handles tabs.\n\nMine", aiGenerated: true },
        alone: { title: "Mine", aiGenerated: true },
      },
      {
        name: "a ticked skip-hooks flag",
        edit: () => write({ skipHooks: true }),
        under: { skipHooks: true },
        alone: { skipHooks: true },
      },
      {
        name: "a replaced title, without the gone draft's skip-hooks flag",
        gone: { skipHooks: true },
        edit: () => write({ title: "Mine" }),
        under: { body: "Handles tabs.\n\nMine", aiGenerated: true },
        alone: { title: "Mine", aiGenerated: true },
      },
      {
        name: "no edit at all",
        edit: () => undefined,
        under: {},
        alone: null,
      },
    ])("$name", ({ gone, edit, under, alone }) => {
      const settle = meetGone(FAILED, gone);
      edit();
      settle();
      expect(live()).toEqual({ ...FAILED, ...under });
      expect(store().commitDrafts[RENAMED]).toEqual(live());

      store().clearCommitDraft();
      useUiStore.setState({ commitDrafts: {}, activeDraftKey: null });
      const settleAlone = meetGone(undefined, gone);
      edit();
      settleAlone();
      expect(live()).toEqual({ ...BLANK, ...alone });
      expect(store().commitDrafts[RENAMED]).toEqual(alone ? live() : undefined);
    });

    describe("with text typed before the new name was read", () => {
      const EARLY = { title: "Early", body: "Typed at once" };
      /** The repository opened again during the rename, `early` entered at once, and
       *  only then the status under the new name. */
      const reopen = (early: Partial<CommitDraft>) => {
        openRepo(REPO_B);
        openRepo(REPO);
        write(early);
        store().noteDraftMetByRename(RENAMED);
        store().loadCommitDraft(RENAMED);
      };
      const typeEarly = (
        gone: Partial<CommitDraft> = {},
        early: Partial<CommitDraft> = EARLY,
      ) => {
        store().loadCommitDraft(RENAMED);
        write({ ...GONE, aiGenerated: false, skipHooks: true, ...gone });
        store().loadCommitDraft(MAIN);
        write(FAILED);
        reopen(early);
      };
      const settle = () => store().migrateCommitDraft(REPO, "main", "renamed");

      describe.each<[string, Partial<CommitDraft>, Partial<CommitDraft>]>([
        [
          "title",
          { title: GONE.title },
          { body: `Handles tabs.\n\n${GONE.title}` },
        ],
        [
          "body",
          { body: `${GONE.body}\n` },
          { body: `Handles tabs.\n\n${GONE.body}` },
        ],
        [
          "co-author",
          { coAuthors: [{ name: "eve", email: "EVE@x.dev" }] },
          { coAuthors: [ada, eve] },
        ],
        ["skip-hooks flag", { skipHooks: true }, { skipHooks: true }],
      ])("the gone draft's own %s", (_name, early, want) => {
        it("stays the user's once the rename succeeds", () => {
          typeEarly({}, early);
          settle();
          expect(live()).toEqual({ ...FAILED, ...want });
          expect(store().commitDrafts).toEqual({ [RENAMED]: live() });
        });

        it("changes nothing when the rename is refused", () => {
          typeEarly({}, early);
          store().forgetDraftMetByRename(REPO, "renamed");
          expect(live()).toEqual({
            ...GONE,
            aiGenerated: false,
            skipHooks: true,
          });
          expect(store().commitDrafts[MAIN]).toEqual(FAILED);
        });
      });

      it("the gone draft's own body leads a title typed with it", () => {
        typeEarly({}, { title: "Early", body: GONE.body });
        settle();
        expect(live().body).toBe("Handles tabs.\n\nGone body\n\nEarly");
      });

      it.each<[string, Partial<CommitDraft>, () => void]>([
        ["title", { title: GONE.title }, () => store().setCommitTitle("")],
        [
          "co-author",
          { coAuthors: [eve] },
          () => store().setCommitCoAuthors([]),
        ],
        [
          "skip-hooks flag",
          { skipHooks: true },
          () => store().setCommitSkipHooks(false),
        ],
      ])(
        "the gone draft's own %s goes once taken back",
        (_name, early, undo) => {
          typeEarly({}, early);
          undo();
          settle();
          expect(live()).toEqual(FAILED);
        },
      );

      it("the gone draft's own title stays the user's under its amend, which goes", () => {
        typeEarly({ amendingHash: "2222222" }, {});
        useUiStore.setState((s) => ({
          commitDrafts: {
            ...s.commitDrafts,
            [RENAMED]: { ...GONE, ...AMEND, amendingBranch: "renamed" },
          },
          draftsMetByRename: {},
        }));
        reopen({ title: GONE.title });
        settle();
        expect(live()).toEqual({
          ...FAILED,
          body: `Handles tabs.\n\n${GONE.title}`,
          aiGenerated: true,
        });
      });

      describe("the repository opened twice during the rename", () => {
        it("keeps what each opening entered", () => {
          typeEarly({}, { title: "Early", coAuthors: [eve] });
          reopen({ title: GONE.title, skipHooks: true });
          settle();
          expect(live()).toEqual({
            ...FAILED,
            body: `Handles tabs.\n\n${GONE.title}\n\nEarly`,
            coAuthors: [ada, eve],
            skipHooks: true,
          });
        });

        it.each<[string, Partial<CommitDraft>]>([
          ["title", { title: GONE.title }],
          ["body", { body: GONE.body }],
        ])("keeps the gone %s entered after it was cleared", (field, early) => {
          typeEarly({}, {});
          if (field === "title") store().setCommitTitle("");
          else store().setCommitBody("");
          reopen(early);
          settle();
          expect(live()).toEqual({
            ...FAILED,
            body: `Handles tabs.\n\n${early.title ?? early.body}`,
          });
        });

        it("doesn't take the gone body for the user's when it is entered again under it", () => {
          typeEarly({}, { title: "Early" });
          reopen({ body: GONE.body });
          settle();
          expect(live().body).toBe("Handles tabs.\n\nEarly\n\nGone body");
        });
      });

      it.each([
        ["", {}],
        [", whose body ended in a blank line", { body: "Gone body\n\n" }],
        [", which had no body", { body: "" }],
      ])("the gone draft goes%s", (_name, gone) => {
        typeEarly(gone);
        settle();
        expect(live()).toEqual({
          ...FAILED,
          body: "Handles tabs.\n\nEarly\n\nTyped at once",
        });
        expect(store().commitDrafts).toEqual({ [RENAMED]: live() });
      });

      it("the gone draft stays above it when the rename is refused", () => {
        typeEarly();
        store().forgetDraftMetByRename(REPO, "renamed");
        expect(live()).toEqual({
          ...GONE,
          aiGenerated: false,
          skipHooks: true,
          body: "Gone body\n\nEarly\n\nTyped at once",
        });
        expect(store().commitDrafts).toEqual({
          [MAIN]: FAILED,
          [RENAMED]: live(),
        });
      });

      it.each([
        ["edited inside", "Gone nobody\n\nEarly"],
        ["continued with no blank line", "Gone body too\n\nEarly"],
        ["continued on the next line", "Gone body\nEarly"],
      ])("the gone body counts whole once %s", (_name, body) => {
        typeEarly();
        write({ body });
        settle();
        expect(live()).toEqual({ ...FAILED, body: `Handles tabs.\n\n${body}` });
      });
    });

    it("under a message that failed before the settle", () => {
      const settle = meetGone();
      const fail = pressed(MAIN);
      write({ title: "Mine" });
      fail(FAILED);
      settle();
      expect(live()).toEqual({
        ...FAILED,
        body: "Handles tabs.\n\nMine",
        aiGenerated: true,
      });
    });

    it("an amend begun there keeps its text and its target", () => {
      const settle = meetGone();
      store().landAmend("2222222", "renamed", GONE.title, "Its body");
      settle();
      expect(live()).toMatchObject({
        title: GONE.title,
        body: "Its body",
        coAuthors: [],
        amendingHash: "2222222",
        amendingBranch: "renamed",
      });
    });

    it("the gone draft itself, once committed there and failed", () => {
      const settle = meetGone(FAILED);
      store().clearCommitDraft();
      const fail = pressed(RENAMED);
      fail(GONE);
      settle();
      expect(live()).toMatchObject({
        title: "Fix parser",
        body: "Handles tabs.\n\nGone title\n\nGone body",
        coAuthors: [ada, eve],
      });
    });

    it("nothing moves when the old name is on screen again as a new branch", () => {
      const settle = meetGone(FAILED);
      write({ title: "Mine" });
      store().loadCommitDraft(MAIN);
      write({ title: "On the new main" });
      settle();
      expect(store().activeDraftKey).toBe(MAIN);
      expect(live().title).toBe("On the new main");
      expect(store().commitDrafts[MAIN]).toEqual(live());
      expect(store().commitDrafts[RENAMED]).toEqual({ ...GONE, title: "Mine" });
      expect(store().draftsMetByRename).toEqual({});
    });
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
    let land!: (result: Awaited<ReturnType<typeof gitCommit>>) => void;
    vi.mocked(gitCommit).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          land = resolve;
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
      land: (result: Parameters<typeof land>[0]) =>
        act(async () => land(result)),
      fail: async () => {
        await act(async () =>
          fail({ kind: "git", message: "hook failed", stderr: "hook failed" }),
        );
        await waitFor(() =>
          expect(
            vi.mocked(toastError).mock.calls.length +
              vi.mocked(toastErrorWithNote).mock.calls.length,
          ).toBe(1),
        );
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

  /** Opens another repository on its own main branch. */
  const goToB = () => {
    openRepo(REPO_B);
    act(() => store().loadCommitDraft(B_MAIN));
  };

  it("doesn't wait for a generation in another repository", async () => {
    const { fail } = await startCommit();
    goToB();
    act(() => store().setGenerating(true));
    await fail();
    expect(store().generating).toBe(true);
    expect(store().commitDrafts[MAIN]).toEqual({ ...FAILED, coAuthors: [] });
    expect(store().pendingCommits).toEqual({});
  });

  it("still waits for a generation on its draft the user left and came back to", async () => {
    const { fail } = await startCommit();
    act(() => store().setGenerating(true));
    goToB();
    await fail();
    expect(store().commitDrafts[MAIN]).toBeUndefined();
    openRepo(REPO);
    act(() => {
      store().loadCommitDraft(MAIN);
      store().setCommitDraft("Drafted title", "");
      store().setGenerating(false);
    });
    expect(live()).toMatchObject({
      title: "Fix parser",
      body: "Handles tabs.\n\nDrafted title",
    });
  });

  it("still waits when the draft's branch is renamed under the generation", async () => {
    const { fail } = await startCommit();
    act(() => {
      store().setGenerating(true);
      store().migrateCommitDraft(REPO, "main", "renamed");
    });
    await fail();
    expect(Object.values(store().pendingCommits)).toHaveLength(1);
    act(() => store().setGenerating(false));
    expect(store().commitDrafts[RENAMED]?.title).toBe("Fix parser");
  });

  it("doesn't wait for another repository's generation when neither has a branch", async () => {
    head.name = null;
    const { fail } = await startCommit();
    openRepo(REPO_B);
    act(() => store().setGenerating(true));
    await fail();
    expect(store().pendingCommits).toEqual({});
  });

  it("names the repository once the user left it", async () => {
    const { fail } = await startCommit();
    goToB();
    await fail();
    expect(toastErrorWithNote).toHaveBeenCalledWith(
      expect.objectContaining({ message: "hook failed" }),
      "In repo",
    );
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each([
    ["home", "Committed 2222222"],
    ["away", "Committed 2222222 in repo"],
  ])("a commit that lands with the user %s says %s", async (where, line) => {
    const success = vi.spyOn(toast, "success");
    const { land } = await startCommit();
    if (where === "away") goToB();
    await land({ hash: "2222222", unconfirmed: false, raced: null });
    expect(success.mock.calls).toEqual([[line]]);
    success.mockRestore();
  });

  it.each([
    ["home", undefined],
    ["away", "In repo"],
  ])(
    "a raced amend that lands with the user %s notes %s",
    async (where, description) => {
      const warning = vi.spyOn(toast, "warning");
      const { land } = await startCommit();
      if (where === "away") goToB();
      await land({
        hash: "2222222",
        unconfirmed: false,
        raced: { branch: "other", detached: false, rewrote: null },
      });
      expect(warning.mock.calls).toEqual([
        [expect.stringContaining("so the amend landed there"), { description }],
      ]);
      warning.mockRestore();
    },
  );

  it("names no repository when the user is back in it", async () => {
    const { fail } = await startCommit();
    goToB();
    openRepo(REPO);
    await fail();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastErrorWithNote).not.toHaveBeenCalled();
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
            resolve({
              hash: "2222222",
              unconfirmed: false,
              raced: null,
            } as unknown as Landed),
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

describe("the dialog a commit was pressed in", () => {
  /** The open dialog with a commit pressed in it and still running. */
  async function pressInDialog() {
    let land!: () => void;
    let fail!: (e: unknown) => void;
    vi.mocked(gitCommit).mockReset();
    vi.mocked(gitCommit).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          land = () =>
            resolve({ hash: "2222222", unconfirmed: false, raced: null });
          fail = reject;
        }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tree = (repo: string) => (
      <QueryClientProvider client={client}>
        <CommitDialog repoPath={repo} />
      </QueryClientProvider>
    );
    const { rerender } = render(tree(REPO));
    act(() => store().openCommitDialog());
    act(() => store().setCommitTitle("Fix parser"));
    await userEvent.click(
      await screen.findByRole("button", { name: /Commit \(1\)/ }),
    );
    await waitFor(() => expect(gitCommit).toHaveBeenCalledTimes(1));
    expect(store().commitDialogOpen).toBe(true);
    /** Settles the commit and waits until its press has handled that. */
    const settle = async (how: () => void) => {
      await act(async () => how());
      await waitFor(() => expect(store().pendingCommits).toEqual({}));
    };
    return {
      land: () => settle(land),
      fail: () => settle(() => fail({ kind: "git", message: "hook failed" })),
      switchTo: (repo: string) => {
        openRepo(repo);
        rerender(tree(repo));
      },
    };
  }

  it("closes when the commit lands", async () => {
    const { land } = await pressInDialog();
    await land();
    expect(store().commitDialogOpen).toBe(false);
  });

  it("closes when it was only asked to open again meanwhile", async () => {
    const { land } = await pressInDialog();
    act(() => store().openCommitDialog());
    await land();
    expect(store().commitDialogOpen).toBe(false);
  });

  it.each<[string, () => void]>([
    ["a title", () => store().setCommitTitle("Next")],
    ["a description", () => store().setCommitBody("More notes")],
    ["co-authors", () => store().setCommitCoAuthors([bob])],
    // Through the store: the options menu is held while a commit runs.
    ["a skip-hooks flag", () => store().setCommitSkipHooks(true)],
    ["a running generation", () => store().setGenerating(true)],
  ])("stays open over %s started since the press", async (_name, start) => {
    const { land } = await pressInDialog();
    act(start);
    await land();
    expect(store().commitDialogOpen).toBe(true);
  });

  it("stays open when it was closed and reopened, still empty", async () => {
    const { land } = await pressInDialog();
    act(() => store().closeCommitDialog());
    act(() => store().openCommitDialog());
    await land();
    expect(store().commitDialogOpen).toBe(true);
  });

  it("stays open in the repository opened meanwhile", async () => {
    const { land, switchTo } = await pressInDialog();
    switchTo(REPO_B);
    expect(store().commitDialogOpen).toBe(false);
    act(() => store().openCommitDialog());
    await land();
    expect(store().commitDialogOpen).toBe(true);
  });

  it("stays open when the commit fails", async () => {
    const { fail } = await pressInDialog();
    await fail();
    expect(store().commitDialogOpen).toBe(true);
    expect(live().title).toBe("Fix parser");
  });
});
