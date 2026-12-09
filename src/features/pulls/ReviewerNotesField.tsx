import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import type { MarkdownHostedImages } from "@/components/markdown/markdown-images";
import { RelativeTime } from "@/components/relative-time";
import { CREATE_PENDING_GENERATE_REASON } from "@/features/conversations/useAiStream";
import {
  consumeReviewNote,
  reviewNoteOptions,
  useReviewNote,
} from "@/lib/review-notes/queries";
import { parseableDate } from "@/lib/time";

/** The subset of a `form.AppField` child this field needs: the bound
 *  `MarkdownField` component plus enough of the field api to read the current
 *  value and to imperatively set/clear it. Kept structural so it fits either
 *  Create-PR dialog's differently-typed form. */
interface NotesField {
  MarkdownField: (props: {
    placeholder?: string;
    rows?: number;
    readOnly?: boolean;
    textareaClassName?: string;
    hostedImages?: MarkdownHostedImages;
  }) => ReactNode;
  state: { value: string };
  handleChange: (value: string) => void;
}

const PLACEHOLDER =
  "Deliberate calls, tradeoffs, and context reviewers should ground against…";

/**
 * The collapsed "Notes for reviewers" disclosure shared by both Create-PR
 * dialogs. Gated on AI being enabled by the caller (rendered only then). Seeds
 * itself from a per-branch note deposit (`useReviewNote`) written earlier — by
 * this app or the MCP server — and auto-expands when it does, so the author sees
 * the recovered context. Seeding NEVER clobbers hand-typed content: it applies a
 * deposit only while the field is pristine (empty, or still exactly the last
 * value we seeded, tracked via `lastSeedRef`) and the user doesn't own it (an
 * edit or Clear on this head). A head-branch switch on a pristine field re-seeds
 * from the new branch's deposit (or clears back to empty when the new branch
 * has none); an emptied field's ownership lapses on the switch, typed text's
 * doesn't.
 */
export function ReviewerNotesField({
  repoPath,
  head,
  field,
  hostedImages,
  ownedRef,
  readOnly,
}: {
  repoPath: string;
  /** The live head branch the PR merges — keys the note deposit lookup. */
  head: string | null;
  /** The form's bound `notes` field (from `<form.AppField name="notes">`). */
  field: NotesField;
  /** Passed only for a forge pull request: a local PR's notes post as a local comment. */
  hostedImages?: MarkdownHostedImages;
  /** Set while the user owns the value (any edit in the editor, emptying it
   *  included, or Clear), and on a remount over kept text that isn't the
   *  head's cached deposit; cleared when the head moves off an empty field. A
   *  deposit never seeds an owned field. The dialog owns the ref and resets it
   *  with the draft, so a remount over a kept draft keeps the answer. */
  ownedRef?: { current: boolean };
  /** While the dialog's own create sends: the notes keep focus but edit
   *  nothing, and Clear is held with a reason. */
  readOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const regionId = useId();
  // The exact value we last applied from a deposit. While the field still equals
  // this (or is empty), it's "pristine" and safe to re-seed; once the user edits
  // it to anything else, seeding stands down — an effect that re-fires must never
  // override an explicit edit.
  const lastSeedRef = useRef<string | null>(null);
  // The deposit currently reflected in the field, so the provenance line + Clear
  // only show for a prefilled (not hand-typed) value. Cleared the moment the user
  // diverges from the seed.
  const [seededAt, setSeededAt] = useState<string | null>(null);
  // The head whose deposit that seed was. Clear shows and consumes only for it:
  // a new head's pending read leaves the old seed in the field, and Clear must
  // never delete the new head's deposit it hasn't shown. State, as render reads it.
  const [seededHead, setSeededHead] = useState<string | null>(null);

  const queryClient = useQueryClient();
  const note = useReviewNote(repoPath, head);
  const value = field.state.value;
  const fieldOwnedRef = useRef(false);
  const owned = ownedRef ?? fieldOwnedRef;

  // Apply the resolved deposit to the field, but ONLY while pristine (empty, or
  // still exactly the last value we seeded) and not owned by the user (an empty
  // field the user cleared stays theirs). Read as a non-retriggering effect event
  // so the seed reacts to the deposit/branch, not to every keystroke in `value`.
  const applyDeposit = useEffectEvent(
    (body: string, savedAt: string | null) => {
      const pristine = value === "" || value === lastSeedRef.current;
      if (!pristine || owned.current) return;
      if (body) {
        if (value !== body) {
          field.handleChange(body);
          lastSeedRef.current = body;
        }
        setSeededAt(savedAt);
        setSeededHead(head);
        setOpen(true);
      } else if (
        lastSeedRef.current !== null &&
        value === lastSeedRef.current
      ) {
        // Pristine field still showing a prior branch's seed, new branch has no
        // deposit — clear it out.
        field.handleChange("");
        lastSeedRef.current = null;
        setSeededAt(null);
      }
    },
  );

  // A remount over a kept draft forgets its last seed: kept text equal to this
  // head's cached deposit is that seed again, any other kept text the user's,
  // so the field and the run's pinned notes agree. Declared before the seed
  // effect, which runs in the same commit.
  const adoptedRef = useRef(false);
  useEffect(() => {
    if (adoptedRef.current) return;
    adoptedRef.current = true;
    if (value === "") return;
    const cached = head
      ? queryClient.getQueryData(reviewNoteOptions(repoPath, head).queryKey)
      : undefined;
    if (cached?.body === value) lastSeedRef.current = value;
    else owned.current = true;
  }, [value, head, repoPath, queryClient, owned]);

  // Ownership belongs to the head it was taken on: an owned empty field takes
  // a new head's deposit, while owned text stays the user's. Declared before
  // the seed effect, which a cached deposit fires in the same commit.
  const prevHeadRef = useRef(head);
  useEffect(() => {
    if (head === prevHeadRef.current) return;
    prevHeadRef.current = head;
    if (value === "") owned.current = false;
  }, [head, value, owned]);

  // Seed whenever a deposit is (or becomes) available. A head-branch switch
  // re-keys `useReviewNote`, so `note.data`/`note.isError` already reflect the
  // new branch — no separate `head` dep needed. `applyDeposit` is a stable
  // effect event, so it's intentionally not a dependency. The pristine guard
  // lives inside `applyDeposit`. Cached data seeds whatever the read's status
  // (a failed refetch keeps it under `isError`, which is no dependency, so that
  // failure never re-seeds or reopens the field); a read that failed with
  // nothing loaded seeds as no deposit, so a pristine seed from the previous
  // head never stays to be posted as this head's note.
  const hasData = note.data !== undefined;
  const failedEmpty = note.isError && note.data === undefined;
  useEffect(() => {
    if (hasData)
      applyDeposit(note.data?.body ?? "", note.data?.savedAt ?? null);
    else if (failedEmpty) applyDeposit("", null);
  }, [hasData, note.data?.body, note.data?.savedAt, failedEmpty]);

  // Once the user edits away from the seeded value, drop the provenance affordance
  // (it no longer reflects what's in the box).
  useEffect(() => {
    if (seededAt !== null && value !== lastSeedRef.current) {
      setSeededAt(null);
    }
  }, [value, seededAt]);

  // A user edit is an input event inside the editor (typing, deleting, cut,
  // paste, the toolbar's insertText): the field's own writes and the dialog's
  // form reset go through the form and fire none, so they never read as owned.
  const markOwned = () => {
    owned.current = true;
  };

  // The editor's writes without an input event (its fallback where insertText
  // is unavailable). A change, never the mount, so a remount over a kept seeded
  // draft (its last seed forgotten) doesn't read as typed; never to "", which
  // the field's own clear-out and the dialog's reset write.
  const prevValueRef = useRef(value);
  useEffect(() => {
    if (value === prevValueRef.current) return;
    prevValueRef.current = value;
    if (value !== "" && value !== lastSeedRef.current) owned.current = true;
  }, [value, owned]);

  function clear() {
    owned.current = true;
    field.handleChange("");
    lastSeedRef.current = null;
    setSeededAt(null);
    setOpen(false);
    // Consume the deposit so it won't re-seed: the cached copy outlives this
    // field, and a remount (the dialog's reopen) seeds from it.
    if (seededHead) consumeReviewNote(queryClient, repoPath, seededHead);
  }

  return (
    <div className="text-xs">
      <button
        type="button"
        className="flex items-center gap-1 text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? (
          <CaretDownIcon className="size-3" />
        ) : (
          <CaretRightIcon className="size-3" />
        )}
        Notes for reviewers
      </button>
      {open && (
        <div id={regionId} className="mt-2 space-y-1.5" onInput={markOwned}>
          <field.MarkdownField
            hostedImages={hostedImages}
            placeholder={PLACEHOLDER}
            rows={4}
            readOnly={readOnly}
            textareaClassName="ph-no-capture max-h-48 min-h-20 resize-y font-mono"
          />
          {seededAt !== null && seededHead === head && (
            <div className="flex items-center justify-between gap-2 text-muted-foreground">
              {/* The span stays so `justify-between` keeps Clear on the right;
                  only the phrase depends on a readable stamp — "saved" with no
                  time reads as truncated. */}
              <span>
                {parseableDate(seededAt) && (
                  <>
                    Prefilled from a note saved <RelativeTime date={seededAt} />
                  </>
                )}
              </span>
              <DisabledReasonButton
                type="button"
                variant="ghost"
                size="xs"
                onClick={clear}
                disabled={readOnly}
                reason={readOnly ? CREATE_PENDING_GENERATE_REASON : null}
              >
                Clear
              </DisabledReasonButton>
            </div>
          )}
          <p className="text-muted-foreground">
            Posted as the first comment when the PR is created and given to the
            AI review as context.
          </p>
        </div>
      )}
    </div>
  );
}
