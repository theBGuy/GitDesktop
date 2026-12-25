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
