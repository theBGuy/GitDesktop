import { SparkleIcon, XIcon } from "@phosphor-icons/react";
import { useSelector } from "@tanstack/react-store";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  type DiscardPrompt,
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { useExpandableEditor } from "@/components/use-expandable-editor";
import {
  CREATE_PENDING_GENERATE_REASON,
  useFinishAndSurface,
} from "@/features/conversations/useAiStream";
import { required, useAppForm } from "@/lib/form";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { useCreateLocalIssue } from "@/lib/issues/queries";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { useAiEnabled } from "@/lib/settings/queries";
import { originNoteFor } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";
import { useGenerateIssueDraft } from "./useGenerateIssueDraft";

const DISCARD_PROMPT: DiscardPrompt = { kind: "draft" };
/** The prompt's body while this draft's own create runs: a discard can't stop
 *  it, and a failure then leaves the next open fresh. */
const CREATING_DISCARD_BODY =
  "It's already being created and will be created anyway. If that fails, this draft won't come back.";

export function CreateLocalIssueDialog({
  repoPath,
  open,
  onOpenChange,
  initialDraft,
}: {
  repoPath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Seed the form when opened (e.g. from a generated plan). */
  initialDraft?: { title: string; body: string };
}) {
  const createIssue = useCreateLocalIssue(repoPath);
  const selectIssue = useUiStore((s) => s.selectIssue);
  const repoName = useUiStore((s) => s.repoName) ?? "";
  const aiEnabled = useAiEnabled();
  const { generate, cancel, generating } = useGenerateIssueDraft(repoPath);
  // Closing mid-generation never cancels the run (a confirmed discard does):
  // it finishes into the retained form state, and this surfaces the result
  // while the dialog is away.
  const surface = useFinishAndSurface(repoPath, open, {
    cancel,
    generating,
    close: () => onOpenChange(false),
    readyTitle: "Issue draft ready",
    readyDescription: "It's waiting in the dialog.",
    reopen: () => onOpenChange(true),
  });
  /** The serialized explicit draft the current form state was seeded from. */
  const seededDraftRef = useRef<string | null>(null);
  /** The repo whose draft the form holds. A dialog left open across a repo switch
   *  never re-seeds, so this still reads the submit's repo and the settle's close
   *  is the right one. */
  const draftRepoRef = useRef(repoPath);
  // The live `open` for the create's settle, whose closure holds the submit-time one.
  const openRef = useRef(open);
  useLayoutEffect(() => {
    openRef.current = open;
  }, [open]);
  // Set when this dialog's own draft failed to create while it was closed, so the
  // next open shows it again (unless a confirmed discard came first, mid-create
  // included); that open consumes it.
  const failedWhileClosedRef = useRef(false);
  // Set by a confirmed discard, spent by the next seed: that seed resets the
  // form whatever keep arm is armed by then.
  const discardedRef = useRef(false);

  const form = useAppForm({
    defaultValues: { title: "", body: "" },
    onSubmit: async ({ value }) => {
      const run = createHold.begin();
      // Set once the issue exists: a throw after it is no failed create.
      let created = false;
      try {
        const issue = await createIssue.mutateAsync({
          title: value.title.trim(),
          body: value.body,
        });
        created = true;
        // The create can settle after a repo switch, and this dialog is retained
        // across one: the selection answers to the live repo, the close to the
        // draft's. The toast fires either way, naming where it came from.
        const originNote = originNoteFor(repoPath);
        const stillHere = originNote === undefined;
        toast.success(`Created local issue: ${issue.title}`, {
          description: originNote,
        });
        // Both axes of "still THIS submit's draft": the repo, since a seed under
        // another one already replaced it, and the generation, since a close and
        // reopen in this same repo reseeds a fresh draft behind the same path.
        if (draftRepoRef.current === repoPath && createHold.holds(run.gen))
          onOpenChange(false);
        if (stillHere) selectIssue({ kind: "local", id: issue.id });
      } catch (e) {
        if (
          !created &&
          !openRef.current &&
          draftRepoRef.current === repoPath &&
          createHold.holds(run.gen)
        )
          failedWhileClosedRef.current = true;
        // The failure names its repo too, so one that landed away from the live
        // one isn't read as belonging to whatever is on screen.
        const originNote = originNoteFor(repoPath);
        if (originNote) toastErrorWithNote(e, originNote);
        else toastError(e);
      } finally {
        run.end();
      }
    },
  });
  /** Which draft the form holds and whether its own create runs. A repo check
   *  can't tell drafts apart within one repo: closing and reopening mid-create
   *  puts a fresh draft behind the same path. */
  const createHold = useDraftCreateHold(form);
  const baseline = useTextBaseline<"title" | "body">();
  // A close during the create asks too: a reopen mid-create offers a fresh
  // form, so a silent close would lose the text if the create then failed.
  const guard = useDiscardGuard({
    open,
    isDirty: () =>
      baseline.changed({
        title: form.state.values.title,
        body: form.state.values.body,
      }),
    prompt: DISCARD_PROMPT,
    sendingBody: () => (createHold.isRunning() ? CREATING_DISCARD_BODY : null),
    onOpenChange,
    onDiscard: () => {
      discardedRef.current = true;
      surface.discard();
    },
  });

  // Live title/body drive the AI drafter's input and its enabled state.
  const titleVal = useSelector(form.store, (s) => s.values.title);
  const bodyVal = useSelector(form.store, (s) => s.values.body);
  const notes = [titleVal, bodyVal].filter(Boolean).join("\n\n");

  // keepDefaultValues: otherwise the per-render options sync clobbers the
  // reset values back to empty on an untouched form.
  const seedOnOpen = useEffectEvent(() => {
    // This repo's draft whose own create failed while closed is kept; another
    // repo's draft resets. A reopen during the create takes a newer draft.
    const ownSend =
      failedWhileClosedRef.current && draftRepoRef.current === repoPath;
    failedWhileClosedRef.current = false;
    const discarded = discardedRef.current;
    discardedRef.current = false;
    draftRepoRef.current = repoPath;
    const key = initialDraft
      ? JSON.stringify([initialDraft.title, initialDraft.body])
      : null;
    // A plan or to-do handing over new content retargets the one shared form, so
    // a waiting or streaming run's result must not survive into it; a reopen
    // carrying the same content is the ordinary hold path below.
    const isNewRequest = key !== null && key !== seededDraftRef.current;
    if (isNewRequest) {
      if (generating) cancel();
      void surface.consumeSkipSeed();
    } else if (discarded) {
      // A latch armed since the discard goes with the draft it threw away.
      void surface.consumeSkipSeed();
    } else if (surface.shouldSkipSeed(generating) || ownSend) {
      // A generation still streaming — or one that settled while the dialog was
      // closed — leaves the whole draft in form state, which this reset would
      // blank on reopen.
      return;
    }
    createHold.nextDraft();
    const seeded = {
      title: initialDraft?.title ?? "",
      body: initialDraft?.body ?? "",
    };
    form.reset(seeded, { keepDefaultValues: true });
    baseline.mark(seeded);
    seededDraftRef.current = key;
  });
  useSeedOnOpen(open, seedOnOpen);

  // Shared by the Draft-with-AI button and the generate chord below.
  async function runGenerate() {
    // `generate` resolves void and fires onResult only on a usable draft, so the
    // flag is how the settle learns whether a result actually landed.
    let ok = false;
    // finally: a throw past the stream (draft extraction, these field writes)
    // must still settle, or the switch-abort latch stays armed for the next run.
    try {
      await generate({
        notes,
        repoName,
        onResult: (d) => {
          ok = true;
          if (d.title) form.setFieldValue("title", d.title);
          form.setFieldValue("body", d.body);
        },
      });
    } finally {
      surface.noteRunSettled(ok);
    }
  }
  // The generate chord drafts this issue while the dialog is open. It's mounted
  // on DialogContent, not the <form>: the X close button is a form SIBLING
  // inside the Popup, so a form-level handler would miss a chord pressed with
  // focus on X. It is swallowed here whenever it may fire (the hook mirrors the
  // global listener's own guards); while generating it swallows but DOESN'T
  // cancel. A running create holds it like the button: the draft it would
  // revise has already been sent.
  const isSubmitting = createHold.running;
  const generateChord = useGenerateChord({
    enabled: aiEnabled && !generating && notes.trim() !== "" && !isSubmitting,
    run: runGenerate,
  });
  // The one submit gate, shared by the button and the form's native submit:
  // Enter must submit exactly when the button would.
  const submitBlocked = generating;
  // A running create holds Create with its reason, as in CreateLocalPrDialog, so
  // the held button stays focusable and says why; a generating hold stays plain.
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({
      disabled: submitBlocked || isSubmitting,
      reason: isSubmitting ? ACT_PENDING_REASON : null,
    });

  const expand = useExpandableEditor(open);
  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      <DialogContent
        className={cn(
          "flex max-h-[85vh] flex-col sm:max-w-2xl",
          expand.contentClass,
        )}
        onKeyDown={expand.composeKeyDown(generateChord.onKeyDown)}
      >
        <form
          className="flex min-h-0 min-w-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            // Form-core doesn't refuse a submit while one runs.
            if (submitBlocked || createHold.isRunning()) return;
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>New local issue</DialogTitle>
            <DialogDescription>
              A private to-do for this repository, kept on your machine. Publish
              it later if it's worth sharing.
            </DialogDescription>
          </DialogHeader>

          {/* Fields scroll; header and submit footer stay pinned. */}
          <div
            className={cn(
              DIALOG_SCROLL,
              "min-h-0 flex-1 space-y-4",
              expand.bodyClass,
            )}
          >
            <form.AppField
              name="title"
              validators={{ onChange: ({ value }) => required(value) }}
            >
              {(field) => (
                <field.TextField
                  label="Title"
                  placeholder="Summarize the issue"
                  readOnly={isSubmitting}
                />
              )}
            </form.AppField>
            <form.AppField name="body">
              {(field) => (
                <field.MarkdownField
                  label="Description"
                  placeholder="Jot down rough notes, then draft with AI"
                  rows={8}
                  readOnly={isSubmitting}
                  longForm
                  expand={expand.editor}
                  actions={
                    !aiEnabled ? undefined : generating ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={cancel}
                      >
                        <XIcon data-icon="inline-start" />
                        Cancel
                      </Button>
                    ) : (
                      // Empty notes stay a plain disable; a running create says why.
                      <DisabledReasonButton
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={!notes.trim() || isSubmitting}
                        reason={
                          isSubmitting
                            ? CREATE_PENDING_GENERATE_REASON
                            : undefined
                        }
                        onClick={runGenerate}
                        // The chord is only offered while it would do something —
                        // a disabled Generate's shortcut is dead too.
                        title={
                          notes.trim() && !isSubmitting
                            ? `Expand your notes into a structured issue with AI${generateChord.hint}`
                            : "Expand your notes into a structured issue with AI"
                        }
                      >
                        <SparkleIcon data-icon="inline-start" />
                        Draft with AI
                      </DisabledReasonButton>
                    )
                  }
                />
              )}
            </form.AppField>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => guard.requestClose()}
            >
              Cancel
            </Button>
            <form.AppForm>
              <span
                className={cn(
                  "inline-flex",
                  blockedReason && "cursor-not-allowed",
                )}
                title={wrapperTitle}
              >
                <form.SubmitButton
                  focusableWhenDisabled={!!blockedReason}
                  disabled={submitBlocked || isSubmitting}
                  pending={isSubmitting}
                  aria-describedby={describedBy}
                  className={ARIA_DISABLED_CLASS}
                >
                  Create local issue
                </form.SubmitButton>
                {blockedReason ? (
                  <span id={reasonId} className="sr-only">
                    {blockedReason}
                  </span>
                ) : null}
              </span>
            </form.AppForm>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
