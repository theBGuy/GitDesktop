import { useEffect, useId, useState } from "react";
import type { DraftComment } from "@/features/agent/store/types";
import {
  type DrawStep,
  type ListedReason,
  type PaintedView,
  placeComments,
} from "@/features/diff/painted-view";
import { CommentCard, NotePlace } from "./CommentCard";
import { CommentEditor } from "./CommentEditor";
import { lineWords, standsOn } from "./comments";
import { type Note, type NoteActions, notesOn } from "./notes";
import type { OpenEditor } from "./store";

/** One comment or editor, wherever it is drawn. */
export function LineNote({
  note: { id, at, comment, editor },
  hint,
  actions,
}: {
  note: Note;
  /** Where it stands, when no row says it. */
  hint?: string;
  actions: NoteActions;
}) {
  const { sessionId, off, onEdit, onRemove, onSave, onDrop } = actions;
  if (editor)
    return (
      <CommentEditor
        key={editor.id}
        sessionId={sessionId}
        editor={editor}
        off={off}
        place={
          hint === undefined ? undefined : (
            <NotePlace hint={hint} quote={at.excerpt} />
          )
        }
        onSave={onSave}
        onDrop={onDrop}
      />
    );
  if (!comment) return null;
  return (
    <CommentCard
      noteId={id}
      comment={comment}
      hint={hint}
      onEdit={off === null ? () => onEdit(comment) : undefined}
      onRemove={(card) => onRemove(comment, card)}
    />
  );
}

const STEP: Record<DrawStep, string> = {
  raw: "Raw",
  "show-diff-anyway": "Show diff anyway",
  "show-full-diff": "Show full diff",
};

/** How to see a listed comment on its line, when there is a way. */
function howToSee(reason: ListedReason | null): string {
  if (reason === null || reason === "unplaced") return "";
  if (reason === "whitespace") return ". Show whitespace may draw it";
  return `. ${reason.map((step) => STEP[step]).join(", then ")} draws it`;
}

const capital = (words: string) => words[0].toUpperCase() + words.slice(1);

const SETTLE_MS = 200;
const NONE: ReadonlySet<string> = new Set();

const OFF_LINE = "Not on a line shown here";

interface Listed {
  note: Note;
  hint: string;
}

/** Notes that no row draws, each with its place and its quote. */
function NoteList({
  title,
  notes,
  actions,
}: {
  title: string;
  notes: readonly Listed[];
  actions: NoteActions;
}) {
  const id = useId();
  if (notes.length === 0) return null;
  return (
    <section aria-labelledby={id} className="space-y-1.5">
      <p id={id} className="text-[11px] text-muted-foreground">
        {title}
      </p>
      {notes.map(({ note, hint }) => (
        <LineNote key={note.id} note={note} hint={hint} actions={actions} />
      ))}
    </section>
  );
}

const BLOCK =
  "max-h-1/2 shrink-0 space-y-2 overflow-y-auto border-b px-3 py-2 short-pane:max-h-none";

/** Open editors whose file isn't in the list. */
export function StrayNotes({
  notes,
  actions,
}: {
  notes: readonly Note[];
  actions: NoteActions;
}) {
  if (notes.length === 0) return null;
  return (
    <div className={BLOCK}>
      <NoteList
        title={OFF_LINE}
        notes={notes.map((note) => ({
          note,
          hint: `${note.editor?.lines.path}, ${lineWords(note.at)}`,
        }))}
        actions={actions}
      />
    </div>
  );
}

/** The open file's comments and editors that no row of its diff draws. */
export function ListedNotes({
  path,
  oldPath,
  comments,
  editors,
  painted,
  actions,
}: {
  path: string | null;
  /** The name a renamed file had. */
  oldPath?: string;
  comments: readonly DraftComment[];
  editors: readonly OpenEditor[];
  painted: PaintedView | null;
  actions: NoteActions;
}) {
  const report =
    painted && painted.path === path && painted.cut !== "pending"
      ? painted
      : null;
  const notes =
    path === null || !report ? [] : notesOn(path, comments, editors, oldPath);
  const { listed } = placeComments(
    notes.map((note) => {
      const { id, side, at } = note;
      const stands = report !== null && standsOn(at, side, report.patch);
      return { id, side, line: stands ? (at.endLine ?? at.line) : null, note };
    }),
    report,
    NONE,
    true,
  );
  // A row the diff can draw comes up some commits after its comment: listing it at once
  // would flash the block.
  const waiting = listed
    .filter(({ reason }) => reason === null)
    .map(({ comment }) => comment.id)
    .join(" ");
  const [late, setLate] = useState("");
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setLate(waiting), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  const shown = listed.filter(
    ({ reason }) => reason !== null || late === waiting,
  );
  if (shown.length === 0) return null;
  const listOf = (stands: boolean) =>
    shown
      .filter(({ comment }) => (comment.line !== null) === stands)
      .map(({ comment: { note }, reason }) => ({
        note,
        hint: `${capital(lineWords(note.at))}${howToSee(reason)}`,
      }));
  return (
    <div className={BLOCK}>
      <NoteList
        title="Written on another version"
        notes={listOf(false)}
        actions={actions}
      />
      <NoteList title={OFF_LINE} notes={listOf(true)} actions={actions} />
    </div>
  );
}
