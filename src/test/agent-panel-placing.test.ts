import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addComment,
  commentId,
  draftComments,
  removeComment,
  replaceComment,
  standsOn,
  versionOf,
} from "@/features/agent/panel/comments";
import {
  anchorsOf,
  isSameList,
  notesOn,
  oldPathOf,
} from "@/features/agent/panel/notes";
import {
  closeEditor,
  editComment,
  freezeView,
  openEditor,
  panelSession,
  patchEditor,
  pickFile,
  setEditorsAside,
  usePanelStore,
} from "@/features/agent/panel/store";
import { useAgentStore } from "@/features/agent/store";
import { promptOf, takeContent } from "@/features/agent/store/drafts";
import type { RangeFile } from "@/lib/git/types";
import { file, lineComment, patch } from "./fixtures/agent/panel-sessions";
import { summary } from "./fixtures/agent/summaries";

const PATH = "src/a.ts";
const TEXT = patch(PATH, [" first", "-old second", "+new second", " }"]);
/** As git prints it, over a file whose two sides have these ids. */
const withIds = (text: string, old: string, now: string, mode = " 100644") =>
  text.replace("\n---", `\nindex ${old}..${now}${mode}\n---`);

beforeEach(() => {
  usePanelStore.setState({ sessions: {} });
  useAgentStore.setState({ drafts: {}, summaries: { s: summary("s") } });
});

describe("the text a comment stands on", () => {
  const written = (text: string, side: "old" | "new" = "new") => ({
    version: versionOf(text, side),
  });

  it("is the file's own, whatever the diff around it", () => {
    const text = withIds(TEXT, "94ebaf9", "f6e3bf4");
    const onNew = written(text);
    const onOld = written(text, "old");
    const other = patch(PATH, ["+new second"], { newStart: 2 });
    // Another scope starts at another text of the file and ends at the same one.
    const elsewhere = withIds(other, "1111111", "f6e3bf4");
    expect(standsOn(onNew, "new", elsewhere)).toBe(true);
    expect(standsOn(onOld, "old", elsewhere)).toBe(false);
    // A bigger repository spells the same id longer.
    const longer = withIds(TEXT, "94ebaf9aa", "f6e3bf4bb");
    expect(standsOn(onNew, "new", longer)).toBe(true);
    // The same hunks over another file.
    const changed = withIds(TEXT, "94ebaf9", "0000001");
    expect(standsOn(onNew, "new", changed)).toBe(false);
    expect(standsOn(onOld, "old", changed)).toBe(true);
  });
  it("is told by the hunks where a diff has no ids", () => {
    const note = written(TEXT);
    const renamed = patch("src/b.ts", TEXT.split("\n").slice(4, -1));
    expect(standsOn(note, "new", renamed)).toBe(true);
    const moved = patch(PATH, ["+top", ...TEXT.split("\n").slice(4, -1)]);
    expect(standsOn(note, "new", moved)).toBe(false);
    expect(standsOn({}, "new", TEXT)).toBe(false);
  });
  it("takes both halves of a file that changed its type", () => {
    const halves = (now: string) =>
      `${withIds(TEXT, "94ebaf9", "0000000", "")}${withIds(TEXT, "0000000", now, "")}`;
    const note = written(halves("aaaaaaa"));
    expect(standsOn(note, "new", halves("bbbbbbb"))).toBe(false);
  });
});

describe("comments in the draft", () => {
  it("keep their id through an edit", () => {
    const first = lineComment(PATH, 2, "new second");
    addComment("s", first);
    const id = commentId(first);
    expect(replaceComment("s", first, { ...first, text: "x" })).toBe(true);
    expect(commentId(draftComments("s")[0])).toBe(id);
  });
  it("aren't replaced once they were sent", () => {
    const sent = lineComment(PATH, 2, "new second");
    expect(replaceComment("s", sent, { ...sent, text: "x" })).toBe(false);
    expect(draftComments("s")).toEqual([]);
  });
  it("go back where they were", () => {
    const [a, b] = [lineComment(PATH, 1, "a"), lineComment(PATH, 2, "b")];
    addComment("s", a);
    addComment("s", b);
    const at = removeComment("s", a);
    addComment("s", a, at);
    expect(draftComments("s")).toEqual([a, b]);
  });
});

describe("open editors", () => {
  const at = (line: number, version = "v1") =>
    ({ path: PATH, side: "new", line, excerpt: "a", version }) as const;
  it("are one for the same lines of the same text", () => {
    const first = openEditor("s", at(1), "mouse");
    patchEditor("s", first, { text: "kept" });
    expect(openEditor("s", at(1), "mouse")).toBe(first);
    expect(openEditor("s", at(1, "v2"), "mouse")).not.toBe(first);
    expect(panelSession("s").editors).toHaveLength(2);
  });
  it("go when another opens, unless they hold text", () => {
    openEditor("s", at(1), "mouse");
    const second = openEditor("s", at(2), "mouse");
    patchEditor("s", second, { text: "kept" });
    openEditor("s", at(3), "mouse");
    const open = panelSession("s").editors.map((one) => one.lines.line);
    expect(open).toEqual([2, 3]);
  });
  it("are two when one of them edits a comment on those lines", () => {
    const comment = lineComment(PATH, 1, "a", { version: "v1" });
    addComment("s", comment);
    const edit = editComment("s", comment);
    expect(openEditor("s", at(1), "mouse")).not.toBe(edit);
    expect(panelSession("s").editors.map(({ target }) => target)).toEqual([
      comment,
      null,
    ]);
  });
  it("go with a pick of another file while nothing is typed", () => {
    const view = { kind: "range", dir: "d", from: "a", to: null } as const;
    openEditor("s", at(1), "mouse");
    freezeView("s", { scope: "turn", latest: "t1", view, files: [] });
    pickFile("s", "turn", PATH);
    expect(panelSession("s").editors).toHaveLength(1);
    pickFile("s", "turn", "src/b.ts");
    expect(panelSession("s")).toMatchObject({
      files: { turn: "src/b.ts" },
      editors: [],
      frozen: undefined,
    });
    const typed = openEditor("s", at(1), "mouse");
    patchEditor("s", typed, { text: "words" });
    pickFile("s", "turn", "src/c.ts");
    expect(panelSession("s").editors).toMatchObject([
      { id: typed, open: true },
    ]);
  });
  it("leave with their session", () => {
    openEditor("s", at(1), "keys");
    useAgentStore.setState({ listState: "ready", summaries: {} });
    expect(usePanelStore.getState().sessions).toEqual({});
  });
  it("hold the view until the last one closes", () => {
    const view = { kind: "range", dir: "d", from: "a", to: null } as const;
    const first = openEditor("s", at(1), "mouse");
    patchEditor("s", first, { text: "one" });
    freezeView("s", { scope: "turn", latest: "t1", view, files: [] });
    const second = openEditor("s", at(2), "mouse");
    closeEditor("s", first);
    expect(panelSession("s").frozen).toBeDefined();
    closeEditor("s", second);
    expect(panelSession("s").frozen).toBeUndefined();
  });
  it("leave only their words when the view goes on", () => {
    const kept = openEditor("s", at(1), "mouse");
    patchEditor("s", kept, { text: "words" });
    openEditor("s", at(2), "mouse");
    setEditorsAside("s");
    expect(panelSession("s").editors).toMatchObject([
      { id: kept, open: false, text: "words" },
    ]);
  });
});

describe("unfinished comments", () => {
  it("come back after a restart, closed, and know what they change", async () => {
    const comment = lineComment(PATH, 2, "new second", { version: "v1" });
    addComment("s", comment);
    const edit = editComment("s", comment);
    patchEditor("s", edit, { text: "Changed" });
    const lines = {
      path: PATH,
      side: "old",
      line: 2,
      excerpt: "old second",
      version: "v0",
    } as const;
    patchEditor("s", openEditor("s", lines, "mouse"), { text: "half a sent" });
    // Nothing typed is nothing kept.
    openEditor("s", { ...lines, line: 9 }, "mouse");
    window.dispatchEvent(new Event("pagehide"));

    vi.resetModules();
    const { usePanelStore: panel } = await import(
      "@/features/agent/panel/store"
    );
    const { useAgentStore: agent } = await import("@/features/agent/store");
    const [stored] = agent.getState().drafts.s.comments;
    const { editors, frozen } = panel.getState().sessions.s;
    expect(frozen).toBeUndefined();
    expect(editors).toMatchObject([
      { text: "Changed", open: false },
      { text: "half a sent", open: false, target: null, lines },
    ]);
    expect(editors[0].target).toBe(stored);
  });
  it("that change a comment aren't taken for one on another text", async () => {
    const lines = { path: PATH, side: "new", line: 2, excerpt: "a" } as const;
    const comment = { ...lines, text: "Same words", version: "v2" };
    useAgentStore.getState().setDraft("s", {
      comments: [comment],
      unfinished: [
        { ...lines, version: "v1", text: "Half", edits: "Same words" },
        { ...lines, version: "v2", text: "Half", edits: "Same words" },
      ],
    });
    window.dispatchEvent(new Event("pagehide"));
    vi.resetModules();
    const { panelSession: panel } = await import(
      "@/features/agent/panel/store"
    );
    expect(panel("s").editors.map(({ target }) => target)).toEqual([
      null,
      comment,
    ]);
  });
  it("wait for a session the first list doesn't hold", () => {
    useAgentStore.setState({ summaries: {} });
    const lines = { path: PATH, side: "new", line: 1, excerpt: "a" } as const;
    patchEditor("s", openEditor("s", lines, "mouse"), { text: "half" });
    useAgentStore.setState({ summaries: { other: summary("other") } });
    useAgentStore.setState({
      summaries: { other: summary("other"), s: summary("s") },
    });
    expect(panelSession("s").editors).toMatchObject([{ text: "half" }]);
    openEditor("s", { ...lines, line: 5 }, "mouse");
    expect(useAgentStore.getState().drafts.s.unfinished).toHaveLength(1);
  });
  it("stay when the draft is sent, and aren't sent", () => {
    const lines = { path: PATH, side: "new", line: 1, excerpt: "a" } as const;
    const id = openEditor("s", lines, "mouse");
    patchEditor("s", id, { text: "half" });
    const draft = useAgentStore.getState().drafts.s;
    expect(draft.unfinished).toEqual([{ ...lines, text: "half" }]);
    expect(promptOf(draft).comments).toEqual([]);
    const { taken, rest } = takeContent({ ...draft, text: "Go" });
    expect(taken).not.toHaveProperty("unfinished");
    expect(rest?.unfinished).toEqual(draft.unfinished);
    closeEditor("s", id);
    expect(useAgentStore.getState().drafts.s).toBeUndefined();
  });
});

it("draws comments on one line in one row, with the editor it can host", () => {
  const version = versionOf(TEXT, "new");
  const a = lineComment(PATH, 3, "}", { version });
  const b = lineComment(PATH, 2, "new second\n}", { endLine: 3, version });
  const c = lineComment(PATH, 3, "}", { version: "another" });
  for (const one of [a, b, c]) addComment("s", one);
  const editor = editComment("s", b);
  const { editors } = panelSession("s");
  expect(anchorsOf(notesOn(PATH, [a, b, c], editors), TEXT)).toEqual([
    {
      side: "new",
      line: 3,
      items: [commentId(a), editor],
      ids: [editor],
    },
  ]);
});

describe("a renamed file", () => {
  const NEW = "src/b.ts";
  const renamed = file(NEW, { kind: "renamed", origPath: PATH });
  it("answers to its old name", () => {
    const comment = lineComment(PATH, 3, "}", { version: "v1" });
    expect(notesOn(NEW, [comment], [], oldPathOf([renamed], NEW))).toHaveLength(
      1,
    );
  });
  it.each([
    ["another file has that name now", [renamed, file(PATH)]],
    ["it is a copy", [{ ...renamed, kind: "copied" as const }]],
    ["the list no longer shows it", [file(PATH)]],
  ])("doesn't when %s", (_, files) => {
    expect(oldPathOf(files, NEW)).toBeUndefined();
  });
});

describe("two lists of one state of the files", () => {
  const NEW = "src/b.ts";
  const made = (kind: RangeFile["kind"], added = 4) =>
    file("src/new.ts", { kind, added, deleted: 0 });
  const gone = file(PATH, { kind: "deleted", added: 0, deleted: 10 });
  const moved = file(NEW, { kind: "untracked", added: 12, deleted: 0 });
  const renamed = file(NEW, {
    kind: "renamed",
    origPath: PATH,
    added: 3,
    deleted: 1,
  });
  const other = file("src/z.ts");
  it.each<[string, RangeFile[], RangeFile[], boolean]>([
    ["a new file", [other, made("untracked")], [made("added"), other], true],
    ["one that grew", [made("untracked")], [made("added", 5)], false],
    ["one not counted", [made("untracked", 0)], [made("added")], true],
    ["one that got lines", [made("untracked", 0)], [made("untracked")], false],
    ["a deletion", [gone, other], [other, gone], true],
    ["a rename", [gone, other, moved], [renamed, other], true],
    [
      "one that changed meanwhile",
      [gone, moved],
      [{ ...renamed, added: 4 }],
      false,
    ],
    ["the same rename", [renamed], [{ ...renamed }], true],
    ["a rename that changed", [renamed], [{ ...renamed, added: 4 }], false],
    ["a file that is back", [gone], [file(PATH)], false],
    ["a changed file", [other], [{ ...other, deleted: 2 }], false],
    ["one more", [other], [other, gone], false],
    ["another", [other], [file("src/y.ts")], false],
    ["another kind", [other], [{ ...other, kind: "conflicted" }], false],
    ["nothing", [], [], true],
  ])("%s", (_, one, two, same) => {
    expect(isSameList(one, two)).toBe(same);
    expect(isSameList(two, one)).toBe(same);
  });
});
