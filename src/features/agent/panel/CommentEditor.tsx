import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useDiscardGuard } from "@/components/use-discard-guard";
import { KEEP_ID_ATTR, useKeptDraft } from "@/features/diff/editor-keep";
import { focusIsLost } from "@/lib/focus-lost";
import { eventToBinding, SUBMIT_HINT } from "@/lib/hotkeys/binding";
import { noteStop } from "./CommentCard";
import { lineWords } from "./comments";
import {
  type OpenEditor,
  panelSession,
  patchEditor,
  takeEditorFocus,
} from "./store";

/** Editors whose field had focus as it left the screen: a file, a scope or the panel
 *  itself changed under it. */
const heldFocus = new Set<string>();
/** A press since then put focus where the user wants it, on nothing included. */
const holdFocus = (id: string) => {
  heldFocus.add(id);
  document.addEventListener("pointerdown", () => heldFocus.clear(), {
    capture: true,
    once: true,
  });
};

export type EditorEnd = "saved" | "dropped";

/** Writes or edits one line comment. Its text lives in the panel's store, so it outlasts
 *  every row and pane it is drawn in. */
export function CommentEditor({
  sessionId,
  editor,
  off,
  place,
  onSave,
  onDrop,
}: {
  sessionId: string;
  editor: OpenEditor;
  /** Why the session takes no comments now, or null. */
  off: string | null;
  /** Its line and quote, where it isn't on that line. */
  place?: ReactNode;
  onSave: (editor: OpenEditor) => void;
  onDrop: (editor: OpenEditor) => void;
}) {
  const { id, text, target, lines } = editor;
  const field = useRef<HTMLTextAreaElement>(null);
  // The diff keeps its rows still for an editor it knows of.
  const kept = useKeptDraft(id);
  /** Its caret is put back once; words from an earlier run have none. */
  const placed = useRef(false);
  const placeCaret = useCallback(() => {
    const el = field.current;
    if (!el || placed.current || document.activeElement !== el) return;
    placed.current = true;
    const { editors } = panelSession(sessionId);
    const at = editors.find((one) => one.id === id)?.caret ?? el.value.length;
    el.setSelectionRange(at, at);
  }, [sessionId, id]);
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    const wanted = takeEditorFocus(id);
    if (wanted || (heldFocus.has(id) && focusIsLost()))
      el.focus({ preventScroll: !wanted });
    heldFocus.delete(id);
    if (wanted) el.scrollIntoView({ block: "nearest" });
    // After this commit: a kept row puts the caret at the end as it gives focus back.
    queueMicrotask(placeCaret);
    return () => {
      patchEditor(sessionId, id, { caret: el.selectionStart });
      if (document.activeElement !== el) return;
      holdFocus(id);
      // A row that comes up late is drawn before the block's own copy goes.
      queueMicrotask(() => {
        const twin = noteStop(document, id);
        if (!twin || !focusIsLost()) return;
        heldFocus.delete(id);
        twin.focus({ preventScroll: true });
      });
    };
  }, [sessionId, id, placeCaret]);

  const guard = useDiscardGuard({
    open: true,
    isDirty: () =>
      field.current !== null && field.current.value !== (target?.text ?? ""),
    prompt: { kind: "comment" },
    onOpenChange: (open) => {
      if (open) return;
      kept.forget();
      onDrop(editor);
    },
  });
  const save = () => {
    if (off !== null || !text.trim()) return;
    kept.forget();
    onSave(editor);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (eventToBinding(e) === "mod+enter") {
      e.preventDefault();
      if (!e.repeat) save();
    } else if (e.key === "Escape" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) guard.requestClose();
    }
  };
  const saveLabel = target ? "Save" : "Add comment";
  return (
    <div
      data-diff-editor=""
      {...{ [KEEP_ID_ATTR]: id }}
      className="space-y-2 border border-input bg-card p-2"
    >
      {place}
      <Textarea
        ref={field}
        aria-label={`Comment on ${lineWords(lines)} of ${lines.path}`}
        placeholder="What should change here?"
        value={text}
        dir="auto"
        onChange={(e) => {
          patchEditor(sessionId, id, { text: e.target.value });
          kept.setText(e.target.value);
        }}
        onKeyDown={onKeyDown}
        // It can come later than the field. A press sets its own caret after this.
        onFocus={() => queueMicrotask(placeCaret)}
        className="max-h-48 min-h-14 resize-none text-xs"
      />
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={guard.requestClose}
        >
          Cancel
        </Button>
        <DisabledReasonButton
          type="button"
          size="xs"
          disabled={off !== null || !text.trim()}
          reason={off ?? "Write a comment first"}
          title={`${saveLabel} (${SUBMIT_HINT})`}
          onClick={save}
        >
          {saveLabel}
        </DisabledReasonButton>
      </div>
    </div>
  );
}
