import {
  CaretDownIcon,
  CaretRightIcon,
  LockIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import type { ReactNode, Ref } from "react";
import { useId, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import type { MarkdownHostedImages } from "@/components/markdown/markdown";
import {
  MarkdownEditor,
  type MarkdownEditorHandle,
} from "@/components/markdown-editor";
import { partialCommentNotice } from "@/lib/attachments/comment-post";
import { ATTACHING_REASON } from "@/lib/attachments/references";
import type { DraftAttachmentsHandle } from "@/lib/attachments/use-draft-attachments";
import { eventToBinding, SUBMIT_HINT } from "@/lib/hotkeys/binding";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { useComposerCollapsed } from "./useComposerCollapsed";
import type { MentionSource } from "./useMentionCandidates";

/**
 * The scroll region inside `el`'s subtree, searched depth-first. Every surface
 * lays the composer out as an in-flow sibling below its scrolling conversation,
 * possibly with docked strips between them. Null when there is none — the
 * anchoring it feeds is best-effort.
 */
function findScrollRegion(el: Element | null): HTMLElement | null {
  if (!(el instanceof HTMLElement)) return null;
  const { overflowY } = getComputedStyle(el);
  if (
    (overflowY === "auto" || overflowY === "scroll") &&
    el.scrollHeight > el.clientHeight
  ) {
    return el;
  }
  for (const child of el.children) {
    const found = findScrollRegion(child);
    if (found) return found;
  }
  return null;
}

/**
 * The bottom "leave a comment" bar every conversation surface ends with. Fully
 * controlled: the draft lives in CALLER state, keyed there per entity so a
 * switch retains it, which a composer-owned draft could not do. Per-surface
 * extras (Approve, Close, Review…) ride the `actions`/`leadingActions` slots
 * rather than growing the prop list — and they keep rendering while the box is
 * collapsed, since they are the surface's primary write actions.
 */
export function CommentComposer({
  ref,
  value,
  onChange,
  onSubmit,
  onClear,
  submitLabel,
  ariaLabel,
  placeholder,
  busy,
  reason,
  disabled,
  actions,
  leadingActions,
  mentions,
  toastClearance,
  readOnlyReason,
  holdKey,
  attachments,
  hostedImages,
}: {
  /** The editor handle, so a caller can focus/fill the box from elsewhere
   *  (quote reply). Both methods expand a collapsed box first. */
  ref?: Ref<MarkdownEditorHandle>;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** Present to offer Clear — it shows only while the draft is non-empty. */
  onClear?: () => void;
  submitLabel: string;
  ariaLabel: string;
  placeholder: string;
  /** A submit is in flight: gates the chord, the submit button and Clear. */
  busy?: boolean;
  /** Why `busy` holds — announced and shown on the buttons it disables. An empty
   *  draft is an ordinary form affordance and needs none. */
  reason?: string | null;
  /** Freeze the text input too — only surfaces that block typing mid-submit
   *  pass it. */
  disabled?: boolean;
  /** Extra buttons rendered after submit, before Clear. */
  actions?: ReactNode;
  /** Extra buttons rendered before submit — for a surface whose submit is not
   *  the row's first action. Everything up to that boundary is the caller's to
   *  lay out, spacers included. */
  leadingActions?: ReactNode;
  /** Opt in to `@`/`#`/`!` autocomplete — only surfaces whose forge autolinks the
   *  completed reference pass one. */
  mentions?: MentionSource;
  /** This mount is its pane's bottom bar (or docks on one): toasts lift above
   *  its top edge. */
  toastClearance?: boolean;
  /** The conversation won't take a comment (a locked or archived one): the
   *  editor and submit hold with this reason, busy or not. Clear stays live, as
   *  discarding a draft is local. */
  readOnlyReason?: string | null;
  /** The entity `readOnlyReason` is read for. The hold hands focus from the
   *  editor to the held submit only when it engages on the same entity. */
  holdKey?: string;
  /** Opt in to image attachments. Forwarded only while expanded, under this
   *  box's own hold, so a collapsed or held box offers no attach route. */
  attachments?: DraftAttachmentsHandle;
  /** Preview's hosted-image source; see `MarkdownEditor`. */
  hostedImages?: MarkdownHostedImages;
}) {
  const hasDraft = value.trim().length > 0;
  // Only the `busy` and read-only holds get words: an empty draft explains
  // itself, and a reason there would add a tab stop for every viewer who simply
  // hasn't typed yet.
  const readOnly = readOnlyReason != null;
  const blockedReason = readOnlyReason ?? (busy ? (reason ?? null) : null);
  // Submit alone waits for a stage in flight: typing, Clear and further
  // attaches stay live.
  const attachHold = attachments?.attaching ? ATTACHING_REASON : null;
  const showClear = !!onClear && hasDraft;
  const failedNotice = attachments?.notice
    ? partialCommentNotice(attachments.notice.failed)
    : null;
  const editorId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MarkdownEditorHandle>(null);
  const editorWrapRef = useRef<HTMLDivElement>(null);
  const peekRef = useRef<HTMLButtonElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  // The editor holds focus as far as React has seen. Chromium blurs a focused
  // textarea as `disabled` lands, inside React's commit, where its event system
  // is off, so that blur never reaches onBlur and ownership stays true; any
  // processed blur (a click-away included) clears it.
  const editorOwnsFocusRef = useRef(false);
  const prevHoldRef = useRef({ readOnly, holdKey });
  // Read when a hand-off lands, which can be a frame after the render that armed it.
  const readOnlyRef = useLatestRef(readOnly);
  useToastClearance(rootRef, toastClearance === true);
  // The scroll region measured before the box grows (an expand, or the rollback
  // of a refused collapse), when the reader was sitting at its bottom; null
  // otherwise. The ELEMENT is held rather than re-walked on the commit:
  // un-hiding the editor changes which containers overflow, so a second walk can
  // answer with a different element than the one the pin decision was made
  // against.
  const repinRef = useRef<HTMLElement | null>(null);
  // What the expanded/collapsed render owes the user once it commits. The
  // un-hide rides a react-query cache notify, whose batching can land after any
  // frame we might have scheduled, so every follow-up is keyed on the render
  // that actually flipped `collapsed` — never on wall clock.
  const pendingRef = useRef<"focus" | "preview" | null>(null);
  const pendingPeekRef = useRef(false);
  // A hand-off frame is scheduled but hasn't landed. Focus sits on <body> for
  // that whole window (longer still if the window is backgrounded, where rAF is
  // suspended), so a rejection arriving inside it must read as "focus is ours".
  const handoffRef = useRef(false);

  const { collapsed, setCollapsed, toggle } = useComposerCollapsed(
    () => expand("focus"),
    collapse,
    rollback,
  );

  /** A hand-off that means "type here". A held editor is disabled, so its
   *  focus() is a no-op that strands focus on <body>; the held submit, which
   *  carries the reason, takes it instead (the expand commit inlines the same
   *  choice, so its effect reads only refs). */
  function focusEditor() {
    if (readOnlyRef.current) submitRef.current?.focus();
    else editorRef.current?.focus();
  }

  /** The scroll region an about-to-grow box owes a re-pin, or null when the
   *  reader isn't sitting at its bottom. Call BEFORE the flip: growing the box
   *  shrinks the region above it, carrying the last comment off-screen. */
  function measurePinRegion(): HTMLElement | null {
    // Nearest preceding sibling first: a docked strip (a scope hint) can sit
    // between the box and the conversation. Never the parent's other subtrees.
    let region: HTMLElement | null = null;
    for (
      let sibling = rootRef.current?.previousElementSibling ?? null;
      sibling && !region;
      sibling = sibling.previousElementSibling
    )
      region = findScrollRegion(sibling);
    if (!region) return null;
    const atBottom =
      region.scrollHeight - region.scrollTop - region.clientHeight <= 8;
    return atBottom ? region : null;
  }

  /** Reveal the box, and record what the expanded render owes: focus, or the
   *  Preview tab. */
  function expand(then: "focus" | "preview") {
    const pinned = measurePinRegion();
    // Arm follow-ups only on a real transition: a write the hook declined leaves
    // no commit to consume them, and a stale flag would fire on a later expand.
    const changed = setCollapsed(false);
    repinRef.current = changed ? pinned : null;
    pendingRef.current = changed ? then : null;
  }

  function collapse() {
    // The caret button unmounts on collapse, and a palette pick can return
    // focus to a control the collapse hides or removes. Both routes move
    // focus to the peek strip on the frame after the collapse commits.
    pendingPeekRef.current = setCollapsed(true);
  }

  /** A refused write is restoring the box to `restoredCollapsed`: arm whatever
   *  that commit's effect owes, since it unmounts (peek button) or hides
   *  (editor) the control focus is on. Gated on focus being in the composer, or
   *  on its way there in a scheduled hand-off — a user who moved on must not be
   *  yanked back. */
  function rollback(restoredCollapsed: boolean) {
    if (
      !handoffRef.current &&
      !rootRef.current?.contains(document.activeElement)
    )
      return;
    if (restoredCollapsed) {
      pendingPeekRef.current = true;
      return;
    }
    repinRef.current = measurePinRegion();
    pendingRef.current = "focus";
  }

  // No dependency list: the handle closes over `collapsed` and over locals the
  // compiler re-creates, and re-attaching it each render is cheaper than the
  // stale-closure risk of pinning it — which holds only while callers pass an
  // OBJECT ref, since a callback ref would be invoked with null and the handle
  // on every render.
  useImperativeHandle(ref, () => ({
    focus() {
      if (collapsed) expand("focus");
      else focusEditor();
    },
    showPreview() {
      if (collapsed) expand("preview");
      else editorRef.current?.showPreview();
    },
  }));

  // The collapse commit. Focus stranded inside the now-`display:none` editor is
  // blurred first, so anything anchored to it (an open autocomplete popover)
  // takes its own blur-dismiss path rather than relying on browser behavior.
  useLayoutEffect(() => {
    if (!collapsed) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      editorWrapRef.current?.contains(active)
    ) {
      active.blur();
    }
    if (!pendingPeekRef.current) return;
    pendingPeekRef.current = false;
    // The commit that mounts the strip schedules focus for the next frame,
    // giving Base UI's close-time fallback a chance to run first if the
    // palette couldn't refocus its opener before dispatch.
    handoffRef.current = true;
    requestAnimationFrame(() => {
      handoffRef.current = false;
      peekRef.current?.focus();
    });
  }, [collapsed]);

  // The expand commit. Re-pin before focusing — and the two can't fight anyway:
  // the scroll region is the composer's SIBLING, not an ancestor, so the
  // editor's `scrollIntoView({block:"nearest"})` cannot reach it.
  useLayoutEffect(() => {
    if (collapsed) return;
    const region = repinRef.current;
    if (region) {
      repinRef.current = null;
      region.scrollTop = region.scrollHeight;
    }
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    // One frame, inside the commit that revealed the editor: a quote reply fires
    // from a Base UI menu whose close-time focus-return would otherwise steal it.
    handoffRef.current = true;
    requestAnimationFrame(() => {
      handoffRef.current = false;
      if (pending === "preview") editorRef.current?.showPreview();
      else if (readOnlyRef.current) submitRef.current?.focus();
      else editorRef.current?.focus();
    });
  }, [collapsed]);

  // The hold engaging under the typing user (an archived latch, a lock answer)
  // disables the editor, so focus moves to the held submit, which carries the
  // reason. Only on the engage edge for the same entity, and only while focus is
  // still in that editor.
  useLayoutEffect(() => {
    const prev = prevHoldRef.current;
    prevHoldRef.current = { readOnly, holdKey };
    if (prev.holdKey !== holdKey) {
      editorOwnsFocusRef.current = false;
      return;
    }
    if (!readOnly || prev.readOnly) return;
    const owned = editorOwnsFocusRef.current;
    editorOwnsFocusRef.current = false;
    const active = document.activeElement;
    const inEditor =
      !!editorWrapRef.current?.contains(active) ||
      ((active === null || active === document.body) && owned);
    if (inEditor) submitRef.current?.focus();
  }, [readOnly, holdKey]);

  return (
    <div ref={rootRef} className="border-t p-3">
      {/* Hidden, not unmounted: the editor keeps its textarea mounted so a
          collapse round-trip can't wipe the native undo stack, and `hidden` also
          takes it out of the tab order and the accessibility tree. */}
      <div
        ref={editorWrapRef}
        id={editorId}
        hidden={collapsed}
        className="mb-2"
        onFocus={() => {
          editorOwnsFocusRef.current = true;
        }}
        onBlur={() => {
          editorOwnsFocusRef.current = false;
        }}
      >
        {/* Not a live region: the held submit already announces this reason. */}
        {readOnlyReason != null && !collapsed && (
          <p className="mb-2 flex items-start gap-1.5 text-muted-foreground text-xs">
            <LockIcon aria-hidden className="mt-px size-3.5 shrink-0" />
            <span>
              <span className="font-medium text-foreground">
                {readOnlyReason}
              </span>
              {showClear && " Your draft is kept; Clear discards it."}
            </span>
          </p>
        )}
        {/* The strip's words reach assistive tech through the always-mounted
            region below: a live region inserted with its text is often not
            announced. */}
        {failedNotice && (
          <p aria-hidden className="mb-2 flex items-start gap-1.5 text-xs">
            <WarningIcon className="mt-px size-3.5 shrink-0 text-warning" />
            <span>{failedNotice}</span>
          </p>
        )}
        {attachments && (
          <span aria-live="polite" className="sr-only">
            {failedNotice}
          </span>
        )}
        <MarkdownEditor
          ref={editorRef}
          aria-label={ariaLabel}
          placeholder={placeholder}
          value={value}
          onChange={onChange}
          onKeyDown={(e) => {
            if (eventToBinding(e) === "mod+enter") {
              // preventDefault unconditionally: `commit` is bound to mod+enter and
              // fires inside editable targets, so a chord this handler declines to
              // submit would otherwise reach the global action.
              e.preventDefault();
              if (!hasDraft || busy || readOnly) return;
              if (attachHold !== null) attachments?.noteSubmitHeld();
              else onSubmit();
            }
          }}
          rows={2}
          disabled={disabled || readOnly}
          mentions={mentions}
          attachments={
            collapsed ? undefined : attachments?.withHold(blockedReason)
          }
          hostedImages={hostedImages}
          textareaClassName="max-h-32 min-h-12 resize-y"
        />
      </div>
      {/* One row in both states, so the caller's actions mount once and keep
          their own state across a collapse — and the disclosure control holds the
          same left-edge slot either way, so collapsing leaves the pointer on the
          affordance that expands again rather than on a docked action. */}
      <div className="flex items-center gap-2">
        {collapsed && (
          <>
            <button
              ref={peekRef}
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1 text-left text-muted-foreground text-xs hover:text-foreground"
              aria-expanded={false}
              aria-controls={editorId}
              onClick={toggle}
            >
              <CaretRightIcon className="size-3 shrink-0" />
              {hasDraft && (
                <span className="shrink-0 rounded border px-1">Draft</span>
              )}
              <span className="truncate">
                {hasDraft ? value.trim().split("\n", 1)[0] : placeholder}
              </span>
            </button>
            {blockedReason && (
              <span className="shrink-0 text-muted-foreground text-xs">
                {blockedReason}
              </span>
            )}
          </>
        )}
        {!collapsed && (
          <button
            type="button"
            className="flex shrink-0 items-center text-muted-foreground hover:text-foreground"
            aria-expanded
            aria-controls={editorId}
            aria-label="Collapse the comment box"
            title="Collapse the comment box"
            onClick={collapse}
          >
            <CaretDownIcon className="size-3" />
          </button>
        )}
        {leadingActions}
        {!collapsed && (
          <DisabledReasonButton
            ref={submitRef}
            variant="outline"
            size="sm"
            disabled={!hasDraft || busy || readOnly || attachHold !== null}
            reason={blockedReason ?? attachHold}
            onClick={onSubmit}
            title={SUBMIT_HINT}
          >
            {submitLabel}
          </DisabledReasonButton>
        )}
        {actions}
        {!collapsed && showClear && (
          <DisabledReasonButton
            variant="ghost"
            size="sm"
            wrapperClassName="ml-auto"
            disabled={busy}
            reason={busy ? (reason ?? null) : null}
            onClick={onClear}
            title="Discard this draft (e.g. a quote reply)"
          >
            Clear
          </DisabledReasonButton>
        )}
      </div>
    </div>
  );
}
