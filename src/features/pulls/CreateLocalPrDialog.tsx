import { SparkleIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import {
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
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
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { useExpandableEditor } from "@/components/use-expandable-editor";
import {
  CREATE_PENDING_GENERATE_REASON,
  useFinishAndSurface,
} from "@/features/conversations/useAiStream";
import { REVIEWER_NOTES_MARKER } from "@/lib/ai/notes-context";
import { triggerAutomations } from "@/lib/automations/runner";
import { required, useAppForm } from "@/lib/form";
import {
  forgeFeatureReady,
  useBranchAhead,
  useDefaultBranch,
  useForgeStatus,
  useRepoStatus,
} from "@/lib/git/queries";
import { eventToBinding, SUBMIT_HINT } from "@/lib/hotkeys/binding";
import { fromOtherModal } from "@/lib/hotkeys/open-modal";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { updateLocalPr } from "@/lib/pulls/local";
import { useCreateLocalPr } from "@/lib/pulls/queries";
import {
  consumeReviewNote,
  hasCachedReviewNote,
  reviewNoteOptions,
} from "@/lib/review-notes/queries";
import { useAiEnabled } from "@/lib/settings/queries";
import { originNoteFor } from "@/lib/stores/notifications";
import { type LocalPrSeed, useUiStore } from "@/lib/stores/ui";
import {
  toastComposedError,
  toastError,
  toastErrorWithNote,
} from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { useRetained } from "@/lib/use-retained";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";
import {
  type CreateMount,
  isAskedNow,
  useCreateMounts,
  useLeaveWhenSpent,
} from "./create-mounts";
import { LinkedIssuesField } from "./LinkedIssuesField";
import {
  BRANCH_PLACEHOLDER,
  COUNT_FAILED_COPY,
  COUNTING_COPY,
  defaultPrPair,
  UNCHOSEN_COPY,
  unchosenSide,
} from "./pr-branch-defaults";
import {
  localPrIdentity,
  pinReviewNotes,
  resolvePrForgeInputs,
  sameLocalPrIdentity,
} from "./pr-generate-inputs";
import { ReviewerNotesField } from "./ReviewerNotesField";
import { useCreatePrReturn } from "./use-create-pr-return";
import { useLandStrandedFocus } from "./use-land-stranded-focus";
import {
  BRANCH_PICKER_CLASS,
  useBranchPickerOptions,
} from "./useBranchPickerOptions";
import { useGeneratePrDescription } from "./useGeneratePrDescription";
import {
  composeBodyWithRefs,
  useLinkedIssueChips,
} from "./useLinkedIssueChips";

// Rendered by LocalPrCreateHost alone, hoisted in RepositoryView — never render it
// inside a tab panel. Its success handler's `setRepoTab("pulls")` conceals a panel
// host with the tab it left, so the close and unmount would wait until that tab is
// next shown.
export function CreateLocalPrDialog({
  repoPath,
  defaultBase,
  defaultHead,
  seedText,
  stays,
  open,
  onOpenChange,
  replaced = false,
  mount,
}: {
  repoPath: string;
  defaultBase?: string;
  defaultHead?: string;
  /** What a fresh draft's Title and Description start with. */
  seedText?: { title?: string; body?: string };
  /** One branch's own dialog, for good: a create leaves the tab and the selection
   *  where they are, and an opening never replaces a draft that waits. */
  stays?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Another dialog of the host took this one's place: a close that the user
   *  didn't ask for, so the typed text waits for the next open. */
  replaced?: boolean;
  /** Given to a branch's own dialog, which goes once it holds nothing. */
  mount?: CreateMount;
}) {
  const status = useRepoStatus(repoPath);
  const defaultBranch = useDefaultBranch(repoPath);
  const createPr = useCreateLocalPr(repoPath);
  const { generate, cancel, generating } = useGeneratePrDescription(repoPath);
  const aiEnabled = useAiEnabled();
  // Closing mid-generation never cancels the run (a confirmed discard does):
  // it finishes into the retained form state, and this surfaces the result
  // while the dialog is away. The shared dialog reopens seedless, since the
  // skip-seed latch keeps the retained draft; a branch's own asks for itself.
  const surface = useFinishAndSurface(repoPath, open, {
    cancel,
    generating,
    close: () => onOpenChange(false),
    readyTitle: "PR description ready",
    readyDescription: "It's waiting in the dialog.",
    reopen: () => {
      if (stays) onOpenChange(true);
      else useUiStore.getState().openLocalPrCreate();
    },
  });
  // Linked issues: real repo issues to reference. A local PR's `Closes #N` lines
  // survive promotion verbatim into the real forge PR, so these become real
  // closing refs later — intended. Non-AI surface (shown under Hide-AI too),
  // gated only on the forge having a usable issue tracker.
  const ghStatus = useForgeStatus(repoPath);
  const canLinkIssues =
    !!ghStatus.data && forgeFeatureReady(ghStatus.data, "issues");
  const selectPrWithAlign = useUiStore((s) => s.selectPrWithAlign);
  const setRepoTab = useUiStore((s) => s.setRepoTab);
  const queryClient = useQueryClient();
  // Which repo's draft the form holds, stamped on every open: the dialog is
  // hoisted in RepositoryView and outlives a repository switch.
  const draftRepoRef = useRef(repoPath);
  // The live `open` for the create's settle, whose closure holds the submit-time one.
  const openRef = useRef(open);
  // An unchosen picker takes the open's focus: the seed focuses its trigger, or
  // marks it for the wrapper's ref callback, which consumes the mark once. A
  // close drops a mark the picker never took.
  const pickerFocusPending = useRef<"head" | "base" | null>(null);
  const pickerNodes = useRef<Record<"head" | "base", HTMLDivElement | null>>({
    head: null,
    base: null,
  });
  useLayoutEffect(() => {
    openRef.current = open;
    if (!open) pickerFocusPending.current = null;
  }, [open]);
  const pickerTrigger = (node: HTMLDivElement | null) =>
    node?.querySelector<HTMLElement>('[role="combobox"]') ?? null;
  const focusPicker = (side: "head" | "base") => {
    const trigger = pickerTrigger(pickerNodes.current[side]);
    pickerFocusPending.current = trigger === null ? side : null;
    trigger?.focus();
  };
  const attachPicker = (side: "head" | "base", node: HTMLDivElement | null) => {
    pickerNodes.current[side] = node;
    if (node === null || pickerFocusPending.current !== side) return;
    pickerFocusPending.current = null;
    pickerTrigger(node)?.focus();
  };
  const attachHeadPicker = (node: HTMLDivElement | null) =>
    attachPicker("head", node);
  const attachBasePicker = (node: HTMLDivElement | null) =>
    attachPicker("base", node);
  // Set when this dialog's own draft failed to create while it was closed, so the
  // next open shows it again (unless a confirmed discard came first); that open
  // consumes it.
  const keepNextRef = useRef(false);
  // The same for typed text that was taken off the screen by another dialog of the
  // host or, in a branch's own dialog, by a switch of repository, which nobody asked
  // to lose: the pairs it is kept for where an open names one, what its own opening
  // asked for and what its pickers held.
  const takenRef = useRef<{ head?: string; base?: string }[] | null>(null);
  // A generation was running as the dialog closed. It latches whenever it ends,
  // so this stands for the latch, which only a seed may spend.
  const ranAtCloseRef = useRef(false);
  // Set by a confirmed discard, spent by the next seed: that seed resets the
  // form whatever keep arm is armed by then.
  const discardedRef = useRef(false);
  // The draft generation whose PR was created: a reopen during its follow-up
  // steps starts a fresh draft.
  const createdGenRef = useRef<number | null>(null);
  // Render state for the picker's keep list: the pair the latest submit sent, a
  // failure while closed the next open has yet to see, and whether this open
  // holds that sent draft (an archived head or base stays listed only then).
  const [sentPair, setSentPair] = useState<{
    repo: string;
    head: string;
    base: string;
  } | null>(null);
  const [failedClosed, setFailedClosed] = useState(false);
  const [holdsSent, setHoldsSent] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);

  const currentName = status.data?.branch?.name ?? null;
  // Retained on `open`, not on the values: an unseeded next open must resync to
  // undefined (before the seed effect runs) instead of leaving the previous
  // open's archived branch listed and selectable in both pickers.
  const shownDefaultHead = useRetained(defaultHead, open);
  const shownDefaultBase = useRetained(defaultBase, open);
  // A switch of repository closes the dialog, whose draft can wait: the fade mustn't
  // put the other repository's reviewer note into it.
  const openedIn = useRetained(repoPath, open);

  const form = useAppForm({
    defaultValues: { head: "", base: "", title: "", body: "", notes: "" },
    validators: {
      // Same branch on both sides proposes nothing — gate the submit.
      onChange: ({ value }) =>
        value.head === value.base ? "Pick two different branches." : undefined,
    },
    onSubmit: async ({ value }) => {
      const run = createHold.begin();
      const pair = { repo: repoPath, head: value.head, base: value.base };
      setSentPair(pair);
      // Decided before the first await, so a read landing or evicted mid-create
      // can't change whether the create consumes the head's note.
      const noteCached = hasCachedReviewNote(queryClient, repoPath, value.head);
      let created = false;
      try {
        // Append the linked-issue chips as their exact keyword lines via the
        // shared composer (the single ref-block composition every create/edit
        // save path uses). These `Closes #N` lines carry into a later promotion,
        // and the review event below reads the same composed body.
        const finalBody = composeBodyWithRefs(value.body, linkedIssues);
        const pr = await createPr.mutateAsync({
          title: value.title.trim(),
          body: finalBody,
          base: value.base,
          head: value.head,
        });
        created = true;
        // Only ever forward: an older create settling after a newer one keeps the
        // newer draft marked created.
        createdGenRef.current = Math.max(
          createdGenRef.current ?? run.gen,
          run.gen,
        );
        // The PR exists: no later open holds this pair as a kept draft's, as
        // the seed keeps no created draft.
        setSentPair((p) => (p === pair ? null : p));
        const notes = value.notes.trim();
        // Reviewer notes are an AI-only surface (the field renders only when AI
        // is enabled), so append + consume are gated on `aiEnabled` — Hide-AI
        // adds no comment and consumes no deposit (no behavior change).
        if (aiEnabled) {
          // Append the author's reviewer notes as the local PR's first comment —
          // the marker header + blank line + notes, matching the remote wire
          // shape (notes-context.ts lifts them by that marker). Author-authored
          // shape (no synthetic `author`, mirroring useLocalConversation
          // .addComment), so it renders as the user's own comment. The
          // `updateLocalPr` path reloads disk first, so a concurrent write is
          // merged, not clobbered. For local PRs the event below is the ONLY
          // notes carrier the review sees (the runner's marker-comment fetchers
          // are remote-only), so this comment is for the user, not the AI.
          if (notes) {
            try {
              await updateLocalPr(repoPath, pr.id, (cur) => ({
                ...cur,
                comments: [
                  ...cur.comments,
                  {
                    id: crypto.randomUUID(),
                    body: `${REVIEWER_NOTES_MARKER}\n\n${notes}`,
                    createdAt: new Date().toISOString(),
                  },
                ],
              }));
              await queryClient.invalidateQueries({
                queryKey: ["local-prs", repoPath],
              });
            } catch (e) {
              // Read at settle time, like the success toast below: this can land
              // after a switch, and then names the repo it belongs to.
              toastComposedError({
                title: "Local PR created — adding reviewer notes failed.",
                errors: [e],
                description: originNoteFor(repoPath),
              });
            }
          }
          // Consume the deposit only when the cache held this head's note at submit.
          if (noteCached) consumeReviewNote(queryClient, repoPath, value.head);
        }
        // This dialog is retained across repo switches, so a create settling
        // after one would aim the tab, the selection, and the close at whatever
        // repo is live now. The toast fires either way, naming its origin.
        const originNote = originNoteFor(repoPath);
        const stillHere = originNote === undefined;
        toast.success(`Created local PR: ${pr.title}`, {
          description: originNote,
        });
        if (stillHere) {
          if (!stays) {
            setRepoTab("pulls");
            selectPrWithAlign({ kind: "local", id: pr.id });
          }
          // The generation pins the DRAFT: a close+reopen in this same repo
          // reseeds the form, and this settle must not close that new draft.
          if (createHold.holds(run.gen)) onOpenChange(false);
        }
        // Local PRs have no draft concept — always fire. The event carries the
        // notes (the runner's marker-comment fetchers are remote-only, so for a
        // local PR this is the sole path the review sees them).
        triggerAutomations({
          kind: "pr-open",
          repoPath,
          base: value.base,
          head: value.head,
          // `ahead` (git log) is newest-first, so the head is the first entry.
          headSha: ahead[0]?.hash,
          title: value.title.trim(),
          body: finalBody,
          commitSubjects: ahead.map((c) => c.subject),
          target: { type: "local", id: pr.id },
          reviewNotes: notes || undefined,
        });
      } catch (e) {
        // Only the create call's own rejection keeps the draft: past it the PR
        // exists and a retry would be a duplicate. A local create writes app data
        // only, so nothing can have landed behind its failure.
        if (
          !created &&
          !openRef.current &&
          draftRepoRef.current === repoPath &&
          createHold.holds(run.gen)
        ) {
          keepNextRef.current = true;
          setFailedClosed(true);
        }
        // Read at the failure, not before it: a create that fails after a repo
        // switch has to name the repo it belongs to, same as the success arm.
        const originNote = originNoteFor(repoPath);
        if (originNote) toastErrorWithNote(e, originNote);
        else toastError(e);
      } finally {
        run.end();
      }
    },
  });
  // Which draft the form holds and whether its own create runs: a repo check
  // can't tell drafts apart within one repo, since closing and reopening
  // mid-create puts a fresh draft behind the same path.
  const createHold = useDraftCreateHold(form);
  // The text the open seeded; a user close asks only when it changed.
  const baseline = useTextBaseline<"title" | "body">();
  // ReviewerNotesField's answer to whether the user owns the notes' value;
  // reset with the draft.
  const notesOwnedRef = useRef(false);

  // Decided in the open's first render, from the inputs the seed reads, so the
  // reopen that keeps the sent draft lists its pair from its first frame and no
  // other open lists it at all: its repo, no head or base requested (a branch's
  // own dialog always names its own), and its create still running or failed while
  // closed. A close drops it.
  if (open !== wasOpen) {
    setWasOpen(open);
    setHoldsSent(
      open &&
        sentPair !== null &&
        sentPair.repo === repoPath &&
        (stays || (defaultHead === undefined && defaultBase === undefined)) &&
        (createHold.running || failedClosed),
    );
    if (open) setFailedClosed(false);
  }
  const keepsSent = holdsSent && sentPair !== null;
  // Branch options with per-branch worktree chips; drops the app-internal
  // `gd/session/*` branches (a local PR must never target one) and archived
  // branches, matching BranchSwitcher. `keep` retains the seeded defaults and a
  // kept draft's pair even if archived, so they stay selectable.
  const { items, annotations } = useBranchPickerOptions(repoPath, open, [
    currentName,
    shownDefaultHead,
    shownDefaultBase,
    defaultBranch.data,
    keepsSent ? sentPair.head : null,
    keepsSent ? sentPair.base : null,
  ]);

  // keepDefaultValues: otherwise the per-render options sync clobbers the
  // seeded head/base back to empty (untouched form).
  const seedOnOpen = useEffectEvent(() => {
    // A create still running in this repo keeps its draft with Create held
    // until the PR exists, and one that failed while closed keeps it to retry;
    // a request naming a head or base still replaces it, except in a branch's own
    // dialog, and another repo resets. Text that was taken off the screen stays
    // for a request of its own pair too.
    const sameRepoInFlight =
      createHold.isRunning() &&
      draftRepoRef.current === repoPath &&
      createdGenRef.current !== createHold.draft();
    const keepNext = keepNextRef.current && draftRepoRef.current === repoPath;
    keepNextRef.current = false;
    const taken = draftRepoRef.current === repoPath ? takenRef.current : null;
    takenRef.current = null;
    const discarded = discardedRef.current;
    discardedRef.current = false;
    draftRepoRef.current = repoPath;
    const isNewRequest =
      !stays && (defaultHead !== undefined || defaultBase !== undefined);
    // A generation still streaming — or one that settled while the dialog was
    // closed — leaves the whole draft in form state, which this reset would blank
    // on reopen. After a discard a latch armed since goes with the draft.
    if (discarded) surface.consumeSkipSeed();
    else if (
      surface.shouldSkipSeed(generating) ||
      ((sameRepoInFlight || keepNext || taken !== null) && !isNewRequest) ||
      taken?.some((t) => t.head === defaultHead && t.base === defaultBase)
    )
      return;
    createHold.nextDraft();
    notesOwnedRef.current = false;
    // Reset the linked-issue chips (and their dismissed/probed refs) to empty —
    // the dialog opens with no seeded body refs; extraction/AI seeding then
    // repopulates from the head branch + commits.
    resetLinkedIssues([]);
    // The forge dialog's rule on its own-repository target: nothing guessed.
    const seeded = defaultPrPair({
      handedHead: defaultHead,
      handedBase: defaultBase,
      current: currentName,
      defaultBranch: defaultBranch.data,
      parentTarget: false,
    });
    const text = { title: seedText?.title ?? "", body: seedText?.body ?? "" };
    form.reset(
      {
        head: seeded.head,
        base: seeded.base,
        ...text,
        // Cleared on open; ReviewerNotesField re-seeds from the head branch's
        // deposit (if any) once its query resolves.
        notes: "",
      },
      { keepDefaultValues: true },
    );
    baseline.mark(text);
    const side = unchosenSide(seeded.head, seeded.base);
    if (side !== null) focusPicker(side);
  });
  useSeedOnOpen(open, seedOnOpen);

  // Live head/base drive the "N commits to merge" hint and AI generation.
  const head = useSelector(form.store, (s) => s.values.head);
  const base = useSelector(form.store, (s) => s.values.base);
  // Live notes feed the AI-description prompt and the ReviewerNotesField seeding.
  const notes = useSelector(form.store, (s) => s.values.notes);
  // Both pickers offer local branches only; read them by full ref, as the local-PR
  // commands do, so a same-named tag can't stand in for either.
  const comparison = useBranchAhead(
    repoPath,
    base ? `refs/heads/${base}` : null,
    head ? `refs/heads/${head}` : null,
  );
  const ahead = comparison.data ?? [];
  const sameBranch = base === head;
  // Derived from the live pair's read only, never stored: the count's key carries
  // the pair, so a pair change resets `data` and the hold re-engages. A head
  // already in its base reads as merged the moment it is created. An unchosen
  // side, Merge first, outranks the same-branch check: an empty pair is no pick.
  const unchosen = unchosenSide(head, base);
  const noHead = unchosen === "head";
  const noBase = unchosen === "base";
  const counted = !sameBranch && unchosen === null;
  const nothingToMerge = counted && comparison.data?.length === 0;
  // A failed background refetch keeps the loaded count; only a read that never
  // answered for this pair counts as failed.
  const counting = counted && comparison.isPending;
  const countFailed = counted && comparison.isLoadingError;

  // Shared chip state machine — enabled while the dialog is open and the tracker
  // is usable. Local PRs have no lens concept, so read the forge's own issues
  // ("origin"). Reset to empty on open (seedOnOpen); extraction/AI seeding then
  // repopulates from the head branch + commits.
  const {
    chips: linkedIssues,
    resetWith: resetLinkedIssues,
    toggleKeyword: toggleIssueKeyword,
    remove: removeIssue,
    pick: pickIssue,
    pinCandidates: pinIssueCandidates,
    upsertFromDraft: upsertAiIssues,
  } = useLinkedIssueChips({
    repoPath,
    lens: "origin",
    enabled: open && canLinkIssues,
    headBranch: head || null,
    commitSubjects: ahead.map((c) => c.subject),
  });

  // AI title+description generation — shared by the Generate button's onClick and
  // the dialog-local generate chord below. Verbatim the button's prior body.
  function runGenerate() {
    // Pinned in the handler, so a reseed before the run's first read can't mix
    // two cycles' chips and generations.
    const resolveIssues = pinIssueCandidates();
    const resolveNotes = pinReviewNotes(
      queryClient,
      repoPath,
      head,
      notes,
      notesOwnedRef.current,
    );
    // A result lands only while the form's identity equals the pressed one; any
    // other cancels the run and writes nothing.
    const pressed = localPrIdentity(base, head, createHold.draft());
    const pairMoved = () => {
      const live = form.state.values;
      if (
        sameLocalPrIdentity(
          localPrIdentity(live.base, live.head, createHold.draft()),
          pressed,
        )
      )
        return false;
      cancel();
      return true;
    };
    generate(
      base,
      head,
      ahead.map((c) => c.subject),
      (d) => {
        if (pairMoved()) return;
        form.setFieldValue("title", d.title);
        form.setFieldValue("body", d.body);
        // Union the model's proposed issue links into the chip cluster (same
        // rules as create — relate-default, dismissed-set, AI sparkle).
        upsertAiIssues({ closes: d.closes, relates: d.relates });
      },
      // Local PRs keep the base GitHub prompt wording (no provider) and propose
      // no labels; the issue candidates follow the awaited tracker check.
      async (wait) => {
        const notesP = resolveNotes(wait);
        const { canLinkIssues } = await resolvePrForgeInputs(
          queryClient,
          repoPath,
          wait,
          { withJira: false },
        );
        return {
          availableLabels: [],
          issueCandidates: await resolveIssues(canLinkIssues, wait),
          reviewNotes: await notesP,
        };
      },
      undefined,
    ).then(
      // Resolves with the COMPLETE draft, or null on bail/abort/error.
      (final) => surface.noteRunSettled(final !== null && !pairMoved()),
      // Two-arm, never a trailing .catch: a settle must be reported exactly
      // once, and a throw in the arm above must not report a second time.
      () => surface.noteRunSettled(false),
    );
  }
  const isSubmitting = createHold.running;
  // Generate's hold. A running create says why with Generate's own sentence;
  // an unchosen side with Create's. The same branch, nothing to merge and a
  // count still running or failed (no commits read) stay plain disables.
  const generateHeld =
    unchosen !== null || sameBranch || ahead.length === 0 || isSubmitting;
  const generateReason = (() => {
    switch (true) {
      case isSubmitting:
        return CREATE_PENDING_GENERATE_REASON;
      case unchosen !== null:
        return UNCHOSEN_COPY[unchosen];
      default:
        return undefined;
    }
  })();
  // Context-sensitive reuse of the `generate-commit-message` binding while this
  // dialog is open. `run` is undefined with AI off — no Generate surface, so
  // the chord falls through instead of being swallowed for nothing. A running
  // create holds it like the button: the draft it would revise has been sent
  // (`generateHeld` covers it; the explicit conjunct is what the
  // generate-held-while-submitting guard reads).
  const generateChord = useGenerateChord({
    enabled: !generating && !generateHeld && !isSubmitting,
    run: aiEnabled ? runGenerate : undefined,
  });
  const generateHint = generateChord.hint;
  // The one submit gate, shared by the button, the mod+enter chord, and the
  // form's native submit: Enter must submit exactly when the button would. A
  // failed count never holds: it says so and leaves Create enabled.
  const holdReason = (() => {
    switch (true) {
      case noHead:
        return UNCHOSEN_COPY.head;
      case noBase:
        return UNCHOSEN_COPY.base;
      case sameBranch:
        return "Pick two different branches.";
      case nothingToMerge:
        return `Nothing to merge: ${head} is already in ${base}.`;
      case counting:
        return COUNTING_COPY;
      default:
        return null;
    }
  })();
  const submitBlocked = generating || holdReason !== null;
  // A running create holds Create with its reason, ranked above the pair's hold
  // as in CreateIssueDialog, so the held button stays focusable and says why.
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({
      disabled: submitBlocked || isSubmitting,
      reason: (() => {
        switch (true) {
          case isSubmitting:
            return ACT_PENDING_REASON;
          default:
            return holdReason;
        }
      })(),
      title: SUBMIT_HINT,
    });
  // While the reason is the unchosen line, that line is Create's description
  // and the footer's copy stays out, so it is announced once.
  const unchosenAnnounced =
    unchosen !== null && blockedReason === UNCHOSEN_COPY[unchosen];
  // A focused control that goes natively disabled (Link issue or Create on
  // the generate chord) hands focus to Title, never a dead stop.
  const titleId = useId();
  useLandStrandedFocus(titleId);

  const expand = useExpandableEditor(open);
  const popupRef = useRef<HTMLDivElement>(null);
  const finalFocus = useCreatePrReturn(popupRef, open, stays === true);
  // Owned notes that differ from the head's cached deposit, emptied ones
  // included: the deposit is what a reopen on that head seeds again, and the
  // field's Clear empties it too.
  const notesTyped = (notes: string, notesHead: string) => {
    const deposit = notesHead
      ? queryClient.getQueryData(
          reviewNoteOptions(openedIn, notesHead).queryKey,
        )
      : undefined;
    return notes.trim() !== (deposit?.body ?? "").trim();
  };
  // Only this mount's own create skips the prompt: its title, body and
  // reviewer notes are read-only while it runs, and the next open keeps its
  // draft until the PR exists.
  const isDirty = () => {
    if (createHold.isRunning()) return false;
    const v = form.state.values;
    return (
      baseline.changed({ title: v.title, body: v.body }) ||
      (notesOwnedRef.current && notesTyped(v.notes, v.head))
    );
  };
  const guard = useDiscardGuard({
    open,
    isDirty,
    prompt: { kind: "draft" },
    onOpenChange,
    onDiscard: () => {
      if (createHold.isRunning()) return;
      discardedRef.current = true;
      surface.discard();
    },
  });
  // Both marks of a close, on its edge only.
  const wasShownRef = useRef(open);
  const markClose = useEffectEvent(() => {
    if (discardedRef.current) return;
    const wasLeft = mount !== undefined && openedIn !== repoPath;
    if ((replaced || wasLeft) && isDirty())
      takenRef.current = [
        { head: shownDefaultHead, base: shownDefaultBase },
        form.state.values,
      ];
    ranAtCloseRef.current = generating && draftRepoRef.current === repoPath;
  });
  useLayoutEffect(() => {
    const closed = wasShownRef.current && !open;
    wasShownRef.current = open;
    if (open) ranAtCloseRef.current = false;
    else if (closed) markClose();
  }, [open]);
  const onCloseComplete = useLeaveWhenSpent({
    mount,
    open,
    popupRef,
    isSending: isSubmitting,
    isSpent: () =>
      !createHold.isRunning() &&
      !ranAtCloseRef.current &&
      !keepNextRef.current &&
      takenRef.current === null,
  });
  return (
    <Dialog
      open={open}
      onOpenChange={guard.onOpenChange}
      onOpenChangeComplete={onCloseComplete}
    >
      <DialogContent
        ref={popupRef}
        finalFocus={finalFocus}
        className={cn(
          "flex max-h-[85vh] flex-col sm:max-w-2xl",
          expand.contentClass,
        )}
        // mod+enter submits from anywhere in the dialog, the X close included:
        // it's captured on DialogContent (the Popup), since the X renders as a
        // sibling of the <form>. The page-level `commit` action can't answer
        // while the dialog is open (dispatchShortcut's modal scope), and a
        // nested modal's keys, which React bubbles here across portals, are
        // ignored. Submit only when the SubmitButton would be enabled
        // (handleSubmit still enforces the field validators).
        onKeyDown={expand.composeKeyDown((e) => {
          if (fromOtherModal(e.target, e.currentTarget)) return;
          if (eventToBinding(e) === "mod+enter") {
            e.preventDefault();
            // Form-core doesn't refuse a submit while one runs, and the render-time
            // flag lags a fast second press, so the hold's live read decides.
            if (!e.repeat && !submitBlocked && !createHold.isRunning())
              form.handleSubmit();
            return;
          }
          // The generate chord runs this dialog's own Generate while it's open,
          // swallowed whenever it may fire, enabled or not. With Hide-AI on
          // there's no Generate here and the chord falls through to the
          // listener, where the page-level generate-commit-message can't
          // answer under an open dialog.
          generateChord.onKeyDown(e);
        })}
      >
        <form
          className="flex min-h-0 min-w-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (submitBlocked || createHold.isRunning()) return;
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>New local pull request</DialogTitle>
            <DialogDescription>
              Propose merging one branch into another and review it locally.
              Merge it later with a <span className="font-mono">--no-ff</span>{" "}
              commit.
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
            <div className="flex items-end gap-2">
              <div className={BRANCH_PICKER_CLASS} ref={attachHeadPicker}>
                <form.AppField name="head">
                  {(field) => (
                    <field.SelectField
                      label="Merge"
                      items={items}
                      annotations={annotations}
                      sizeToContent
                      placeholder={BRANCH_PLACEHOLDER}
                    />
                  )}
                </form.AppField>
              </div>
              <span className="shrink-0 pb-2 text-xs text-muted-foreground">
                into
              </span>
              <div className={BRANCH_PICKER_CLASS} ref={attachBasePicker}>
                <form.AppField name="base">
                  {(field) => (
                    <field.SelectField
                      label="Base"
                      items={items}
                      annotations={annotations}
                      sizeToContent
                      placeholder={BRANCH_PLACEHOLDER}
                    />
                  )}
                </form.AppField>
              </div>
            </div>
            <div className="space-y-0.5">
              <p className="font-mono text-xs wrap-break-word text-foreground/80">
                {head || "…"} <span className="text-muted-foreground">→</span>{" "}
                {base || "…"}
              </p>
              {(() => {
                switch (true) {
                  case unchosen !== null:
                    return (
                      <p
                        id={unchosenAnnounced ? reasonId : undefined}
                        className="text-xs text-muted-foreground"
                      >
                        {UNCHOSEN_COPY[unchosen]}
                      </p>
                    );
                  case sameBranch:
                    return (
                      <p className="text-xs text-warning">
                        Pick two different branches.
                      </p>
                    );
                  case nothingToMerge:
                    return (
                      <p className="flex items-start gap-1.5 text-xs text-warning">
                        <WarningIcon className="mt-px size-3.5 shrink-0" />
                        <span>
                          Nothing to merge: {head} is already in {base}.
                        </span>
                      </p>
                    );
                  case counting:
                    return (
                      <p className="text-xs text-muted-foreground">
                        {COUNTING_COPY}
                      </p>
                    );
                  case countFailed:
                    return (
                      <p className="text-xs text-muted-foreground">
                        {COUNT_FAILED_COPY}
                      </p>
                    );
                  default:
                    return (
                      <p className="text-xs text-muted-foreground">
                        {ahead.length} commit{ahead.length === 1 ? "" : "s"} to
                        merge.
                      </p>
                    );
                }
              })()}
            </div>

            <form.AppField
              name="title"
              validators={{ onChange: ({ value }) => required(value) }}
            >
              {(field) => (
                <field.TextField
                  id={titleId}
                  label="Title"
                  placeholder="Summarize the change"
                  readOnly={isSubmitting}
                />
              )}
            </form.AppField>
            <form.AppField name="body">
              {(field) => (
                <field.MarkdownField
                  label="Description"
                  placeholder="Describe what changed and why"
                  rows={7}
                  readOnly={isSubmitting}
                  streaming={generating}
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
                      <DisabledReasonButton
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={generateHeld}
                        reason={generateReason}
                        onClick={runGenerate}
                        // The chord is only offered while it would do something —
                        // a disabled Generate's shortcut is dead too.
                        title={
                          !generateHeld
                            ? `Generate the title and description with AI${generateHint}`
                            : "Generate the title and description with AI"
                        }
                      >
                        <SparkleIcon data-icon="inline-start" />
                        Generate
                      </DisabledReasonButton>
                    )
                  }
                />
              )}
            </form.AppField>

            {/* Linked issues: real repo issues referenced on create. Non-AI
                surface (shown under Hide-AI too), gated on the tracker being
                usable. Composed into the body as `Closes #N`/`Relates to #N`. */}
            {canLinkIssues && (
              <LinkedIssuesField
                repoPath={repoPath}
                lens="origin"
                chips={linkedIssues}
                onToggleKeyword={toggleIssueKeyword}
                onRemove={removeIssue}
                onPick={pickIssue}
                disabled={generating}
              />
            )}

            {/* Collapsed "Notes for reviewers": deposit-seeded author context,
                appended as the local PR's first comment and fed to the AI
                review via the event. AI-only. */}
            {aiEnabled && (
              <form.AppField name="notes">
                {(field) => (
                  <ReviewerNotesField
                    repoPath={openedIn}
                    head={head || null}
                    field={field}
                    ownedRef={notesOwnedRef}
                    readOnly={isSubmitting}
                  />
                )}
              </form.AppField>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={guard.requestClose}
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
                  Create local PR
                </form.SubmitButton>
                {blockedReason && !unchosenAnnounced ? (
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

/** The create dialogs that `localPrCreate` opens, mounted once in RepositoryView
 *  outside the tab panels: one for each branch a session asked for (`stays`), and
 *  one that every other opener shares. */
export function LocalPrCreateHost({ repoPath }: { repoPath: string }) {
  const asked = useUiStore((s) => s.localPrCreate);
  const openLocalPrCreate = useUiStore((s) => s.openLocalPrCreate);
  const closeLocalPrCreate = useUiStore((s) => s.closeLocalPrCreate);
  const own = asked?.stays ? asked : null;
  const shared = asked?.stays ? null : asked;
  const mounts = useCreateMounts(
    repoPath,
    own,
    (seed: LocalPrSeed) => seed.defaultHead ?? "",
    shared !== null,
  );
  return (
    <>
      <CreateLocalPrDialog
        repoPath={repoPath}
        defaultHead={shared?.defaultHead}
        defaultBase={shared?.defaultBase}
        seedText={shared ?? undefined}
        open={shared !== null}
        onOpenChange={(open) => {
          if (!open && !useUiStore.getState().localPrCreate?.stays)
            closeLocalPrCreate();
        }}
        replaced={own !== null}
      />
      {mounts.map(({ key, isOpen, last, seed, replaced, mount }) => (
        <CreateLocalPrDialog
          key={key}
          repoPath={repoPath}
          defaultHead={seed?.defaultHead}
          defaultBase={seed?.defaultBase}
          seedText={seed}
          stays
          open={isOpen}
          onOpenChange={(open) => {
            const { localPrCreate: now, repoPath: live } =
              useUiStore.getState();
            if (open) openLocalPrCreate(last);
            else if (now?.stays && isAskedNow(key, now.defaultHead ?? "", live))
              closeLocalPrCreate();
          }}
          replaced={replaced}
          mount={mount}
        />
      ))}
    </>
  );
}
