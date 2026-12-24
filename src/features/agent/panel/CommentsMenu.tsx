import { ChatTextIcon, XIcon } from "@phosphor-icons/react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { DraftComment } from "@/features/agent/store/types";
import { useRovingRows } from "@/lib/list-keyboard-nav";
import { commentId, lineWords } from "./comments";
import { isUnfinished, type OpenEditor } from "./store";

interface Row {
  id: string;
  /** What a jump lands on: the comment's editor while it has one. */
  noteId: string;
  path: string;
  line: number;
  text: string;
  /** Its editor holds other words. */
  state?: string;
  /** What Remove takes away. */
  of: DraftComment | OpenEditor;
}

/** Every comment waiting in the draft and every one still being written, whatever file or
 *  view it is on: an editor's text can be out of sight, and this is where it shows. */
export function CommentsMenu({
  comments,
  editors,
  unadded,
  inView,
  onJump,
  onRemove,
  onForget,
}: {
  comments: readonly DraftComment[];
  editors: readonly OpenEditor[];
  /** The editors whose words are in no comment of the draft. */
  unadded: readonly OpenEditor[];
  /** Whether the list on screen holds the file; null while that isn't known. */
  inView: (path: string) => boolean | null;
  onJump: (path: string, noteId: string) => void;
  onRemove: (comment: DraftComment) => void;
  onForget: (editor: OpenEditor) => void;
}) {
  const groups: { title: string; rows: Row[] }[] = [
    {
      title: "For the next message",
      rows: comments.map((comment) => {
        const editor = editors.find(({ target }) => target === comment);
        const { path, line, text } = comment;
        const id = commentId(comment);
        const state =
          editor && isUnfinished(editor) ? "Edit not saved" : undefined;
        return {
          id,
          noteId: editor?.id ?? id,
          path,
          line,
          text,
          state,
          of: comment,
        };
      }),
    },
    {
      title: "Not added yet",
      rows: unadded.map((of) => ({
        id: of.id,
        noteId: of.id,
        path: of.lines.path,
        line: of.lines.line,
        text: of.text,
        of,
      })),
    },
  ];
  const waiting = groups.flatMap(({ rows }) => rows);
  const ids = useId();
  const [open, setOpen] = useState(false);
  const jumped = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const { onRowKeyDown, rowProps } = useRovingRows({
    items: waiting,
    rowKey: ({ id }) => id,
  });
  // A removed row's focus goes to the one that took its place.
  const removedAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = removedAt.current;
    if (at === null) return;
    removedAt.current = null;
    const rows = list.current?.querySelectorAll("[data-row]") ?? [];
    landFocus(rows[Math.min(at, rows.length - 1)]);
  });
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) jumped.current = false;
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={<Button type="button" size="xs" variant="ghost" />}
        className="shrink-0 text-muted-foreground"
      >
        <ChatTextIcon aria-hidden />
        <span>
          {waiting.length}{" "}
          <span className="@max-[26rem]/panel:sr-only">
            {waiting.length === 1 ? "comment" : "comments"}
          </span>
        </span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-72 gap-1 p-1"
        // A jump puts focus on the comment's card itself.
        finalFocus={() => !jumped.current}
      >
        <PopoverTitle className="px-2 pt-1 text-xs">Comments</PopoverTitle>
        <div
          ref={list}
          onKeyDown={onRowKeyDown}
          className="relative max-h-72 overflow-y-auto"
        >
          {groups.map(({ title, rows }, group) =>
            rows.length === 0 ? null : (
              <section key={title}>
                <h3
                  id={`${ids}-${group}`}
                  className="px-2 pt-1.5 pb-0.5 text-[11px] text-muted-foreground"
                >
                  {title}
                </h3>
                <ul aria-labelledby={`${ids}-${group}`}>
                  {rows.map((row) => (
                    <li
                      key={row.id}
                      className="flex items-start gap-1 hover:bg-muted/60"
                    >
                      <button
                        type="button"
                        {...rowProps(row)}
                        onClick={() => {
                          jumped.current = true;
                          setOpen(false);
                          onJump(row.path, row.noteId);
                        }}
                        className="flex min-w-0 flex-1 flex-col gap-0.5 px-2 py-1.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
                      >
                        <span className="flex w-full items-center gap-2 text-[11px] text-muted-foreground">
                          <PathText
                            path={row.path}
                            line={row.line}
                            className="min-w-0 flex-1 font-mono"
                          />
                          {inView(row.path) === false ? (
                            <span className="shrink-0">Not in this view</span>
                          ) : null}
                        </span>
                        <span className="flex w-full gap-2">
                          <span dir="auto" className="min-w-0 flex-1 truncate">
                            {row.text.trim().split("\n")[0]}
                          </span>
                          {row.state === undefined ? null : (
                            <span className="shrink-0 text-[11px] font-medium">
                              {row.state}
                            </span>
                          )}
                        </span>
                      </button>
                      <RemoveButton
                        row={row}
                        onRemove={() => {
                          removedAt.current = waiting.indexOf(row);
                          if (waiting.length === 1) setOpen(false);
                          if ("lines" in row.of) onForget(row.of);
                          else onRemove(row.of);
                        }}
                      />
                    </li>
                  ))}
                </ul>
              </section>
            ),
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function RemoveButton({ row, onRemove }: { row: Row; onRemove: () => void }) {
  const { line, endLine } = "lines" in row.of ? row.of.lines : row.of;
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      className="mt-1 mr-1"
      aria-label={`Remove the comment on ${lineWords({ line, endLine })} of ${row.path}`}
      title="Remove this comment"
      onClick={onRemove}
    >
      <XIcon />
    </Button>
  );
}
