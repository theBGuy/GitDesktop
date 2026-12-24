import type { DraftComment } from "@/features/agent/store/types";
import type { RangeFile } from "@/lib/git/types";
import { commentId, type Side, sideOf, standsOn } from "./comments";
import type { OpenEditor, PickedLines } from "./store";

/** What one file's diff can show on a line: a comment, an open editor, or a comment being
 *  edited. */
export interface Note {
  /** The editor's id while one is open, so it stays through its comment's sending; else
   *  the comment's. */
  id: string;
  side: Side;
  at: Pick<PickedLines, "line" | "endLine" | "excerpt" | "version">;
  comment?: DraftComment;
  editor?: OpenEditor;
}

/** What a note's card and editor can do; the same on a line and in the block. */
export interface NoteActions {
  sessionId: string;
  /** Why the session takes no comments now, or null. */
  off: string | null;
  onEdit: (comment: DraftComment) => void;
  onRemove: (comment: DraftComment, card: HTMLElement | null) => void;
  onSave: (editor: OpenEditor) => void;
  onDrop: (editor: OpenEditor) => void;
}

/** The row a path names. A renamed file answers to its old name too, unless another file
 *  has that name now. */
export const rowOf = (
  files: readonly RangeFile[],
  path: string,
): RangeFile | undefined =>
  files.find((file) => file.path === path) ??
  files.find((file) => file.kind === "renamed" && file.origPath === path);

/** The old name a listed file still answers to. */
export function oldPathOf(
  files: readonly RangeFile[],
  path: string,
): string | undefined {
  const old = files.find((file) => file.path === path)?.origPath;
  return old !== undefined && rowOf(files, old)?.path === path
    ? old
    : undefined;
}

/** A list's files by path, with a renamed file's old name as the deletion it is until the
 *  commit pairs the two. */
const byPath = (files: readonly RangeFile[]) =>
  new Map(
    files.flatMap((file): [string, RangeFile][] => {
      const { kind, origPath } = file;
      const row: [string, RangeFile] = [file.path, file];
      return kind === "renamed" && origPath !== undefined
        ? [[origPath, { ...file, path: origPath, kind: "deleted" }], row]
        : [row];
    }),
  );

const isNew = ({ kind }: RangeFile) => kind === "untracked" || kind === "added";
/** One without lines can also be one whose lines weren't counted. */
const isUncounted = ({ kind, added }: RangeFile) =>
  kind === "untracked" && added === 0;
const growth = ({ added, deleted }: RangeFile) => added - deleted;

/** Whether a rename is the new file `plain` and the deletion `old` that it was before. */
const isPaired = (moved: RangeFile, plain: RangeFile, old?: RangeFile) =>
  old !== undefined &&
  isNew(plain) &&
  (isUncounted(plain) || growth(moved) === growth(plain) + growth(old));

/** Whether two lists show the same changes, a commit between them or not. A commit makes an
 *  untracked file an added one, and pairs a deletion and a new file as a rename. The list
 *  carries no ids of the texts, so their line counts stand in for them. */
export function isSameList(
  one: readonly RangeFile[],
  other: readonly RangeFile[],
): boolean {
  const [before, after] = [byPath(one), byPath(other)];
  const isSame = (a: RangeFile, b: RangeFile): boolean => {
    if (a.kind === b.kind)
      return (
        a.kind === "deleted" || (a.added === b.added && a.deleted === b.deleted)
      );
    if (isNew(a) && isNew(b))
      return isUncounted(a) || isUncounted(b) || a.added === b.added;
    if (a.kind === "renamed")
      return isPaired(a, b, after.get(a.origPath ?? ""));
    if (b.kind === "renamed")
      return isPaired(b, a, before.get(b.origPath ?? ""));
    return false;
  };
  return (
    before.size === after.size &&
    [...before].every(([path, file]) => {
      const now = after.get(path);
      return now !== undefined && isSame(file, now);
    })
  );
}

const noteOf = (editor: OpenEditor): Note => ({
  id: editor.id,
  side: editor.lines.side,
  at: editor.lines,
  editor,
});

export function notesOn(
  path: string,
  comments: readonly DraftComment[],
  editors: readonly OpenEditor[],
  oldPath?: string,
): Note[] {
  const isHere = (one: string) => one === path || one === oldPath;
  const open = editors.filter((one) => one.open);
  const mine = comments.filter((comment) => isHere(comment.path));
  return [
    ...mine.map((comment) => {
      const editor = open.find(({ target }) => target === comment);
      const id = editor?.id ?? commentId(comment);
      return { id, side: sideOf(comment), at: comment, comment, editor };
    }),
    // One whose comment was sent meanwhile writes a new one.
    ...open
      .filter(
        ({ lines, target }) =>
          isHere(lines.path) && !(target && comments.includes(target)),
      )
      .map(noteOf),
  ];
}

/** The open editors no listed file can show. */
export const strayNotes = (
  files: readonly RangeFile[],
  editors: readonly OpenEditor[],
): Note[] =>
  editors
    .filter(({ open, lines }) => open && !rowOf(files, lines.path))
    .map(noteOf);

/** The rows a diff keeps for the notes that stand on `patch`: one per side and line. */
export function anchorsOf(notes: readonly Note[], patch: string) {
  const rows = new Map<
    string,
    { side: Side; line: number; items: string[]; ids: string[] }
  >();
  for (const { id, side, at, editor } of notes) {
    if (!standsOn(at, side, patch)) continue;
    const line = at.endLine ?? at.line;
    const key = `${side}:${line}`;
    const row = rows.get(key) ?? { side, line, items: [], ids: [] };
    rows.set(key, row);
    row.items.push(id);
    if (editor) row.ids.push(editor.id);
  }
  return [...rows.values()];
}
