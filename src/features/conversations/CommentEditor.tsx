import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import type { MarkdownHostedImages } from "@/components/markdown/markdown";
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
} from "@/components/markdown-editor";
import { useDiscardGuard } from "@/components/use-discard-guard";
import { focusIsFreeFor, focusIsLost } from "@/lib/focus-lost";
import { eventToBinding, SUBMIT_HINT } from "@/lib/hotkeys/binding";
import { COMMENT_EDIT_PENDING_REASON } from "@/lib/offline-writes";
import type { MentionSource } from "./useMentionCandidates";

/**
 * The inline comment editor: a markdown box with Save/Cancel swapped in for a
 * rendered comment body. Shared by the PR/issue/discussion, local, Jira and
 * pending-review-draft comment surfaces.
 *
 * Controlled and close-agnostic: the caller owns the draft and decides when to
 * leave edit mode. Every host holds the editor open and `pending` until its
 * write lands, and keeps it open with the text when the write fails. Cancel
 * asks before dropping a draft that differs from `original`; the caller's
 * `onCancel` runs only once the close is clean or confirmed.
 */
export function CommentEditor({
  value,
  original,
  onChange,
  onSubmit,
  onCancel,
  canSubmit,
  pending,
  pendingReason = COMMENT_EDIT_PENDING_REASON,
  heldReason,
  ariaLabel,
  textareaClassName,
  mentions,
  hostedImages,
  autoFocus = true,
}: {
  value: string;
  /** The text the edit began from, the value the host seeded `value` with, never
   *  the live body a refresh can change under it. An edit a rebuild of its row
   *  restored has no seed left, so it compares with the live body instead.
   *  Cancel asks before dropping a draft whose trimmed text differs from it. */
  original: string;
  onChange: (value: string) => void;
  /** A returned promise resolving `false`, or rejecting, says the save failed:
   *  the field takes focus back whether or not a pending frame rendered. */
  onSubmit: () => void | Promise<boolean>;
  onCancel: () => void;
  /** Whether the draft is savable — the caller derives it (empty / unchanged). */
  canSubmit: boolean;
  /** A save is in flight: freezes the editor and both buttons, which stay
   *  focusable. */
  pending?: boolean;
  /** Save's and Cancel's hold reason while `pending`; a host whose save can
   *  park offline passes its queued wording. */
  pendingReason?: string;
  /** Why saving waits on something other than this editor's own write. While
   *  set, Save holds with this text and stays focusable, and the submit chord
   *  does nothing; the field and Cancel stay live. A pending save's own reason
   *  wins. */
  heldReason?: string;
  ariaLabel?: string;
  textareaClassName?: string;
  /** Opt in to `@`/`#`/`!` autocomplete — only surfaces whose forge autolinks the
   *  completed reference pass one. */
  mentions?: MentionSource;
  /** Preview's hosted-image source; see `MarkdownEditor`. */
  hostedImages?: MarkdownHostedImages;
  /** Focus the field on mount. Off for an editor a diff remounted with its
   *  text, which takes focus back only if it had it. */
  autoFocus?: boolean;
}) {
  const editorRef = useRef<MarkdownEditorHandle>(null);
  // Every host mounts the editor only while editing, so its mount is the open
  // session and an unmount withdraws a live prompt.
  const guard = useDiscardGuard({
    open: true,
    isDirty: () => value.trim() !== original.trim(),
    prompt: { kind: "changes", body: "The comment keeps its current text." },
    onOpenChange: (next) => {
      if (!next) onCancel();
    },
  });

  // Focus one frame LATE: the actions DropdownMenu that opened this editor
  // returns focus to its trigger as it closes, landing AFTER the textarea mounts
  // and stealing it. An `<Activity>` show runs this again, and then it takes only
  // focus nobody has. Marked in the frame that focuses: StrictMode cancels the
  // first one.
  const rootRef = useRef<HTMLDivElement>(null);
  const hasFocused = useRef(false);
  useEffect(() => {
    if (!autoFocus) return;
    const raf = requestAnimationFrame(() => {
      const root = rootRef.current;
      if (root === null || (hasFocused.current && !focusIsFreeFor(root)))
        return;
      hasFocused.current = true;
      editorRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [autoFocus]);

  // Focus never falls to <body> across a save: the freeze disables the field
  // and toolbar, so focus on one moves to the held Save, and a save that ends
  // with the editor still open hands it back to the field, caret at the end.
  // Both read the focus at that commit, so focus the user moved out stays.
  const saveRef = useRef<HTMLButtonElement>(null);
  const wasPending = useRef(false);
  // A failed save's own signal: a rejection can settle before its pending
  // frame ever renders, so the edge above is never seen.
  const [failures, setFailures] = useState(0);
  const failedRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `failures` is the commit of a failed save, read through `failedRef`
  useLayoutEffect(() => {
    const was = wasPending.current;
    wasPending.current = !!pending;
    const failed = failedRef.current && !pending;
    if (failed) failedRef.current = false;
    const root = rootRef.current;
    const active = document.activeElement;
    const inside = root !== null && active !== null && root.contains(active);
    if (pending && !was) {
      if (inside && active?.matches(":disabled")) saveRef.current?.focus();
    } else if ((failed || (!pending && was)) && (inside || focusIsLost())) {
      editorRef.current?.focus();
      const field = root?.querySelector("textarea");
      field?.setSelectionRange(field.value.length, field.value.length);
    }
  }, [pending, failures]);
  const submit = () => {
    const result = onSubmit();
    if (result === undefined) return;
    const fail = () => {
      failedRef.current = true;
      setFailures((n) => n + 1);
    };
    result.then((saved) => {
      if (!saved) fail();
    }, fail);
  };

  return (
    <div ref={rootRef} className="space-y-2" aria-busy={pending || undefined}>
      <MarkdownEditor
        ref={editorRef}
        aria-label={ariaLabel}
        value={value}
        onChange={onChange}
        onKeyDown={(e) => {
          if (eventToBinding(e) === "mod+enter") {
            // preventDefault unconditionally: `commit` is bound to mod+enter and
            // fires inside editable targets, so a chord this handler declines to
            // submit would otherwise reach the global action.
            e.preventDefault();
            if (canSubmit && !pending && heldReason === undefined) submit();
          }
        }}
        rows={3}
        disabled={pending}
        textareaClassName={textareaClassName}
        mentions={mentions}
        hostedImages={hostedImages}
      />
      <div className="flex items-center gap-2">
        <DisabledReasonButton
          ref={saveRef}
          size="xs"
          variant="outline"
          disabled={!canSubmit || pending || heldReason !== undefined}
          // An unsavable draft alone stays a native disable: no write runs.
          reason={pending ? pendingReason : heldReason}
          onClick={submit}
          title={SUBMIT_HINT}
        >
          Save
        </DisabledReasonButton>
        <DisabledReasonButton
          size="xs"
          variant="ghost"
          disabled={pending}
          reason={pendingReason}
          onClick={guard.requestClose}
        >
          Cancel
        </DisabledReasonButton>
      </div>
    </div>
  );
}
