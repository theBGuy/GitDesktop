import { beforeEach, describe, expect, it } from "vitest";
import { type CommitDraft, commitDraftKey, useUiStore } from "@/lib/stores/ui";

const REPO = "C:/repos/demo";
const MAIN = commitDraftKey(REPO, "main");
const FEAT = commitDraftKey(REPO, "feat");
const FEAT2 = commitDraftKey(REPO, "feat2");
const ui = () => useUiStore.getState();
const draft = (skipHooks: boolean): CommitDraft => ({
  title: "Title",
  body: "",
  coAuthors: [],
  aiGenerated: false,
  amendingHash: null,
  amendingBranch: null,
  skipHooks,
});

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  ui().loadCommitDraft(FEAT);
});

describe("the commit draft's skip-hooks flag", () => {
  it("starts off and is saved with the message", () => {
    expect(ui().commitSkipHooks).toBe(false);
    ui().setCommitTitle("Title");
    ui().setCommitSkipHooks(true);
    expect(ui().commitDrafts[FEAT]).toEqual(draft(true));
    // A later edit of another field carries it.
    ui().setCommitTitle("Title 2");
    expect(ui().commitDrafts[FEAT]?.skipHooks).toBe(true);
  });

  it("keeps a draft that holds only the flag across a branch switch, and never leaks it", () => {
    ui().setCommitSkipHooks(true);
    ui().loadCommitDraft(MAIN);
    expect(ui().commitSkipHooks).toBe(false);
    ui().loadCommitDraft(FEAT);
    expect(ui().commitSkipHooks).toBe(true);
    ui().setCommitSkipHooks(false);
    expect(ui().commitDrafts).toEqual({});
  });

  it("turns off with the cleared draft and comes back with a restored one", () => {
    ui().setCommitSkipHooks(true);
    ui().clearCommitDraft();
    const pending = ui().filePendingCommit(REPO, FEAT);
    expect(ui().commitSkipHooks).toBe(false);
    expect(ui().commitDrafts).toEqual({});
    ui().restoreCommitDraft(draft(true), pending);
    expect(ui().commitSkipHooks).toBe(true);
    expect(ui().commitDrafts[FEAT]).toEqual(draft(true));
  });

  it("restores to its own branch after a switch, leaving the shown draft alone", () => {
    const pending = ui().filePendingCommit(REPO, FEAT);
    ui().loadCommitDraft(MAIN);
    ui().restoreCommitDraft(draft(true), pending);
    expect(ui().commitSkipHooks).toBe(false);
    ui().loadCommitDraft(FEAT);
    expect(ui().commitSkipHooks).toBe(true);
  });

  it("follows a rename that settles before the new name is shown", () => {
    ui().setCommitSkipHooks(true);
    ui().migrateCommitDraft(REPO, "feat", "feat2");
    expect(ui().activeDraftKey).toBe(FEAT2);
    expect(ui().commitSkipHooks).toBe(true);
    expect(ui().commitDrafts[FEAT2]?.skipHooks).toBe(true);
    expect(ui().commitDrafts[FEAT]).toBeUndefined();
  });

  it("follows a rename that settles after the new name is shown", () => {
    ui().setCommitSkipHooks(true);
    ui().loadCommitDraft(FEAT2);
    expect(ui().commitSkipHooks).toBe(false);
    ui().migrateCommitDraft(REPO, "feat", "feat2");
    expect(ui().commitSkipHooks).toBe(true);
    expect(ui().commitDrafts[FEAT2]?.skipHooks).toBe(true);
  });
});

describe("text written before the repository's branch is known", () => {
  const OTHER = "C:/repos/other";
  const KIM = { name: "Kim", email: "kim@example.com" };
  const shown = () => ({
    title: ui().commitTitle,
    body: ui().commitBody,
    coAuthors: ui().commitCoAuthors,
    skipHooks: ui().commitSkipHooks,
  });

  beforeEach(() => {
    useUiStore.setState(useUiStore.getInitialState(), true);
    ui().openRepo({ root: REPO, name: "demo" });
    expect(ui().activeDraftKey).toBeNull();
  });

  const write = () => {
    ui().setCommitTitle("Early");
    ui().setCommitBody("Typed while it loaded");
    ui().setCommitCoAuthors([KIM]);
    ui().setCommitSkipHooks(true);
  };
  const WRITTEN = {
    title: "Early",
    body: "Typed while it loaded",
    coAuthors: [KIM],
    skipHooks: true,
  };

  it("becomes that branch's draft", () => {
    write();
    ui().loadCommitDraft(MAIN);
    expect(shown()).toEqual(WRITTEN);
    expect(ui().commitDrafts).toEqual({
      [MAIN]: { ...draft(true), ...WRITTEN },
    });
    // The other commit surface asks for the same draft.
    ui().loadCommitDraft(MAIN);
    ui().loadCommitDraft(FEAT);
    expect(shown().title).toBe("");
    ui().loadCommitDraft(MAIN);
    expect(shown()).toEqual(WRITTEN);
  });

  it.each([
    ["title", () => ui().setCommitTitle("Early")],
    ["description", () => ui().setCommitBody("Early")],
    ["co-author", () => ui().setCommitCoAuthors([KIM])],
    ["skip-hooks option", () => ui().setCommitSkipHooks(true)],
  ])("is kept when it is only a %s", (_name, act) => {
    act();
    const before = shown();
    ui().loadCommitDraft(MAIN);
    expect(shown()).toEqual(before);
    expect(ui().commitDrafts[MAIN]).toMatchObject(before);
  });

  it("goes under the message the branch already had", () => {
    useUiStore.setState({
      commitDrafts: {
        [MAIN]: { ...draft(false), title: "Saved", body: "Why" },
      },
    });
    write();
    ui().loadCommitDraft(MAIN);
    const merged = {
      title: "Saved",
      body: "Why\n\nEarly\n\nTyped while it loaded",
      coAuthors: [KIM],
      skipHooks: true,
    };
    expect(shown()).toEqual(merged);
    expect(ui().commitDrafts[MAIN]).toMatchObject(merged);
  });

  describe("on a HEAD confirmed detached", () => {
    const saved = (skipHooks: boolean) => ({
      [MAIN]: { ...draft(skipHooks), title: "Saved", body: "Why" },
    });

    it.each([
      ["off", false],
      ["on", true],
    ])(
      "keeps its text, while the flag stays as the branch's draft had it: %s",
      (_name, flag) => {
        useUiStore.setState({ commitDrafts: saved(flag) });
        write();
        ui().noteDetachedHead(REPO);
        ui().loadCommitDraft(MAIN);
        const merged = {
          title: "Saved",
          body: "Why\n\nEarly\n\nTyped while it loaded",
          coAuthors: [KIM],
          skipHooks: flag,
        };
        expect(shown()).toEqual(merged);
        expect(ui().commitDrafts[MAIN]).toMatchObject(merged);
      },
    );

    it("carries nothing when only the flag was set", () => {
      const drafts = saved(false);
      useUiStore.setState({ commitDrafts: drafts });
      ui().noteDetachedHead(REPO);
      ui().setCommitSkipHooks(true);
      ui().loadCommitDraft(MAIN);
      expect(shown()).toMatchObject({ title: "Saved", skipHooks: false });
      expect(ui().commitDrafts).toBe(drafts);
    });

    it("counts for that repository's opening alone", () => {
      ui().noteDetachedHead(REPO);
      ui().openRepo({ root: OTHER, name: "other" });
      // A late answer for the repository that was left.
      ui().noteDetachedHead(REPO);
      ui().setCommitSkipHooks(true);
      ui().loadCommitDraft(commitDraftKey(OTHER, "main"));
      expect(ui().commitSkipHooks).toBe(true);
    });

    it("changes nothing for a HEAD that detaches from a branch", () => {
      ui().loadCommitDraft(FEAT);
      ui().setCommitSkipHooks(true);
      ui().noteDetachedHead(REPO);
      expect(ui().draftOnDetachedHead).toBe(false);
      ui().loadCommitDraft(MAIN);
      expect(ui().commitSkipHooks).toBe(false);
      ui().loadCommitDraft(FEAT);
      expect(ui().commitSkipHooks).toBe(true);
    });
  });

  it("goes under a saved amend's message, which keeps its title and target", () => {
    const amend = {
      ...draft(false),
      title: "Old commit",
      body: "Its body",
      amendingHash: "a".repeat(40),
      amendingBranch: "main",
    };
    useUiStore.setState({ commitDrafts: { [MAIN]: amend } });
    write();
    ui().loadCommitDraft(MAIN);
    expect(ui().commitDrafts[MAIN]).toEqual({
      ...amend,
      body: "Its body\n\nEarly\n\nTyped while it loaded",
      coAuthors: [KIM],
      skipHooks: true,
    });
    expect(ui()).toMatchObject({
      commitTitle: "Old commit",
      amendingHash: amend.amendingHash,
      amendingBranch: "main",
    });
  });

  it("leaves a saved draft alone when nothing was written", () => {
    const saved = { [MAIN]: { ...draft(false), title: "Saved" } };
    useUiStore.setState({ commitDrafts: saved });
    ui().loadCommitDraft(MAIN);
    expect(shown().title).toBe("Saved");
    expect(ui().commitDrafts).toBe(saved);
  });

  it("stays out of an amend's way", () => {
    ui().landAmend("a".repeat(40), null, "Old commit", "");
    ui().loadCommitDraft(MAIN);
    expect(shown().title).toBe("");
    expect(ui().amendingHash).toBeNull();
    expect(ui().commitDrafts).toEqual({});
  });

  it("never reaches another repository", () => {
    const theirs = commitDraftKey(OTHER, "main");
    useUiStore.setState({
      commitDrafts: { [theirs]: { ...draft(false), title: "Theirs" } },
    });
    write();
    ui().openRepo({ root: OTHER, name: "other" });
    ui().loadCommitDraft(theirs);
    expect(shown()).toMatchObject({ title: "Theirs", body: "", coAuthors: [] });
    ui().openRepo({ root: REPO, name: "demo" });
    ui().loadCommitDraft(MAIN);
    expect(shown().title).toBe("");
    // Nor does a late read of the repository that was left take what is typed now.
    ui().openRepo({ root: OTHER, name: "other" });
    write();
    ui().loadCommitDraft(MAIN);
    expect(shown().title).toBe("");
    expect(ui().commitDrafts[MAIN]).toBeUndefined();
  });
});
