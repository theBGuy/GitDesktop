import { ChatTextIcon } from "@phosphor-icons/react";
import { useLayoutEffect, useRef } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { Button } from "@/components/ui/button";
import type { DraftComment } from "@/features/agent/store/types";
import { KEEP_ID_ATTR } from "@/features/diff/editor-keep";
import { focusIsLost } from "@/lib/focus-lost";
import { lineWords } from "./comments";

export const CARD_ATTR = "data-comment-card";
/** Everything the Changes tab draws: focus inside it may be moved by its own landings. */
export const PANE_ATTR = "data-changes-pane";

/** The card a gesture's focus is on its way to; it lands as that card mounts. */
let landing: string | null = null;
export const landOnCard = (noteId: string) => {
  landing = noteId;
};

export function cardsIn(root: ParentNode | null): HTMLElement[] {
  const cards = root?.querySelectorAll<HTMLElement>(`[${CARD_ATTR}]`) ?? [];
  return [...cards].filter((card) => !card.closest("[inert]"));
}

/** The control a landing on a note takes: its editor's field, or its card's first button.
 *  Null until one can take focus. */
export function noteStop(
  root: ParentNode | null,
  noteId: string,
): HTMLElement | null {
  const name = CSS.escape(noteId);
  const notes =
    root?.querySelectorAll(
      `[${CARD_ATTR}="${name}"], [${KEEP_ID_ATTR}="${name}"]`,
    ) ?? [];
  const shown = [...notes].find((note) => !note.closest("[inert]"));
  return shown?.querySelector<HTMLElement>("textarea, button") ?? null;
}

/** The lines a note was written on, where the diff doesn't draw it on them. */
export function NotePlace({ hint, quote }: { hint?: string; quote: string }) {
  return (
    <>
      {hint === undefined ? null : (
        <p className="text-[11px] wrap-anywhere text-muted-foreground">
          {hint}
        </p>
      )}
      <pre className="line-clamp-3 border-l-2 pl-2 font-mono text-[11px] whitespace-pre-wrap wrap-anywhere text-muted-foreground">
        <span className="sr-only">Quoted: </span>
        {quote}
      </pre>
    </>
  );
}

/** A comment waiting for the next message, on its line or in the block above the diff. */
export function CommentCard({
  noteId,
  comment,
  hint,
  onEdit,
  onRemove,
}: {
  noteId: string;
  comment: DraftComment;
  /** Its line and how to see it, where the card isn't on that line. It then shows its
   *  quote too. */
  hint?: string;
  /** Absent while the session takes no comments. */
  onEdit?: () => void;
  onRemove: (card: HTMLElement | null) => void;
}) {
  const card = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (landing !== noteId) return;
    landing = null;
    const { activeElement } = document;
    const mine = card.current?.closest(`[${PANE_ATTR}]`);
    if (focusIsLost() || mine?.contains(activeElement))
      landFocus(card.current?.querySelector("button"));
  }, [noteId]);
  const where = lineWords(comment);
  return (
    <article
      ref={card}
      {...{ [CARD_ATTR]: noteId }}
      aria-label={`Your comment on ${where}`}
      className="border border-input bg-card text-xs"
    >
      <div className="flex items-center gap-1.5 py-1 pr-1.5 pl-2.5 text-[11px] text-muted-foreground">
        <ChatTextIcon aria-hidden className="size-3.25 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {hint ?? "Your comment, not sent yet"}
        </span>
        {onEdit ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={`Edit the comment on ${where}`}
            onClick={onEdit}
          >
            Edit
          </Button>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Remove the comment on ${where}`}
          onClick={() => onRemove(card.current)}
        >
          Remove
        </Button>
      </div>
      {hint === undefined ? null : (
        <div className="px-2.5 pb-1.5">
          <NotePlace quote={comment.excerpt} />
        </div>
      )}
      <p
        dir="auto"
        className="px-2.5 pb-2 leading-relaxed whitespace-pre-wrap wrap-anywhere"
      >
        {comment.text}
      </p>
    </article>
  );
}
