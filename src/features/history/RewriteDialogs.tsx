import { SparkleIcon, XIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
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
import { useDiscardGuard } from "@/components/use-discard-guard";
import { PROMOTION_BLOCKS_CHECKOUT } from "@/features/repository/checkout-copy";
import { createAiClient } from "@/lib/ai/client";
import {
  aiExcludePatterns,
  type HiddenCause,
  hiddenCause,
} from "@/lib/ai/ignore";
import { createRunCleaner, foldersKnown } from "@/lib/ai/own-folders";
import { buildCommitPrompt } from "@/lib/ai/prompt";
import { required, useAppForm } from "@/lib/form";
import {
  gitBranchDiff,
  gitOpState,
  gitRecentCommits,
  headBranchPin,
  readRepoInstructions,
} from "@/lib/git/api";
import {
  refuseWhilePinnedBranchPushes,
  repoStatusOptions,
  useRewriteCommits,
} from "@/lib/git/queries";
import { commitRev } from "@/lib/git/ref-name";
import type { RepoStatus, RewriteStep } from "@/lib/git/types";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { loadSettings } from "@/lib/settings/api";
import { useAiEnabled } from "@/lib/settings/queries";
import { refuseInDoubt } from "@/lib/settings/trust";
import { useUiStore } from "@/lib/stores/ui";
import { promotionBlocksCheckout } from "@/lib/stores/worktree-removal";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";

/** Why a commit range has nothing left to describe, by what hid it. */
const EMPTY_RANGE_COPY: Record<HiddenCause, string> = {
  patterns:
    "These commits' changes all match your AI ignore patterns — nothing to describe.",
  unreadable:
    "Nothing to describe — files whose names aren't readable text are always kept from AI.",
  both: "Nothing to describe — files whose names aren't readable text are always kept from AI, and the rest of these commits' changes match your AI ignore patterns.",
};

/** Why Generate holds while the squash runs: the message it would revise has
 *  already been sent. */
const SQUASH_PENDING_GENERATE_REASON = "Wait for the squash to finish";

/** A discard asked while the squash runs: the run can't be stopped, and a
 *  failed one reopens from a fresh seed. */
const SQUASH_RUNNING_DISCARD_BODY =
  "The squash is already running and will carry on. If it fails, this message won't come back.";

/** Whether a failed rewrite left a rebase in progress (a timed-out or interrupted
 *  run, or a rollback that couldn't abort): the banner in Changes owns it then. A
 *  failed read counts as none, so the caller keeps its dialog open. */
export async function leftRebaseInProgress(repoPath: string): Promise<boolean> {
  try {
    return (await gitOpState(repoPath)).rebasing;
  } catch {
    return false;
  }
}

/** A hide keeps a host's nodes connected (display: none); a real unmount has
 *  removed them by the time passive cleanups run. */
function removedFromDocument(node: Element | null): boolean {
  return node !== null && !node.isConnected;
}

/** Calls `onRemoved` once `node` leaves the document, until the returned stop
 *  runs. A host removed while hidden runs no cleanup (the hide already did), so
 *  only the DOM says it is gone. No node, nothing to watch. */
function watchRemoval(node: Element | null, onRemoved: () => void) {
  if (node === null) return () => undefined;
  const observer = new MutationObserver(() => {
    if (node.isConnected) return;
    observer.disconnect();
    onRemoved();
  });
  observer.observe(node.ownerDocument, { childList: true, subtree: true });
  return () => observer.disconnect();
}

/**
 * Streams an AI commit message from a `base..head` diff — the commit-box
 * generator pipeline, fed by an arbitrary commit range instead of the staged
 * diff. Used for a squashed run and, in the Edit-history editor, a reworded
 * commit (`<hash>^..<hash>`).
 *
 * `repoPath` must be the ui store's `repoPath`, spelled the same: a run stops
 * once the live repo differs, so any other spelling stops it at its first check.
 */
export function useGenerateSquashMessage(
  repoPath: string,
  onText: (message: string) => void,
) {
  const [generating, setGenerating] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // An inline node of the host (`hostRef`). Detaches are ignored, since an
  // <Activity> hide detaches refs while the node stays in the document.
  const hostNodeRef = useRef<Element | null>(null);
  const hostRef = (node: Element | null) => {
    if (node) hostNodeRef.current = node;
  };
  const cancel = () => abortRef.current?.abort();

  // Every close of both hosts unmounts this hook, as does a repo switch, so the
  // paid stream stops with the dialog. A tab switch's <Activity> hide runs this
  // cleanup too, and the generation runs on through it. Without a host node
  // there is no telling the two apart, so any cleanup stops it.
  useEffect(
    () => () => {
      const host = hostNodeRef.current;
      if (host === null || removedFromDocument(host)) abortRef.current?.abort();
    },
    [],
  );

  async function generate(base: string, head: string) {
    const abort = new AbortController();
    abortRef.current = abort;
    setGenerating(true);
    const stopWatch = watchRemoval(hostNodeRef.current, () => abort.abort());
    // The observer reports a removal a microtask late; these reads are exact.
    // A repo switch while History is hidden defers the dialog's unmount, so the
    // live repo is read too.
    const stopped = () =>
      abort.signal.aborted ||
      removedFromDocument(hostNodeRef.current) ||
      useUiStore.getState().repoPath !== repoPath;
    try {
      const settings = await loadSettings();
      refuseInDoubt(settings);
      // Only the diff depends on the ignore patterns — chain those two and let
      // the batch run them alongside the commits and instructions reads.
      const [diff, commits, repoInstructions] = await Promise.all([
        aiExcludePatterns(repoPath, settings).then((exclude) =>
          // Both ends come from the log as commit ids (or `<id>^`), never names.
          gitBranchDiff(
            repoPath,
            commitRev(base),
            commitRev(head),
            200_000,
            exclude,
          ),
        ),
        gitRecentCommits(repoPath, 10),
        readRepoInstructions(repoPath),
      ]);
      // Stopped while the context loaded: no prompt, no client, no toast.
      if (stopped()) return;
      if (!diff.text.trim()) {
        const cause = hiddenCause(diff.excludedFiles, diff.unreadableFiles);
        toast.error(
          cause
            ? EMPTY_RANGE_COPY[cause]
            : "These commits have no combined changes to describe.",
        );
        return;
      }
      const { system, prompt } = buildCommitPrompt({
        diffText: diff.text,
        diffTruncated: diff.truncated,
        files: diff.files,
        excludedFiles: diff.excludedFiles,
        unreadableFiles: diff.unreadableFiles,
        recentSubjects: commits.map((c) => c.subject),
        repoInstructions,
        globalInstructions: settings.globalInstructions,
      });
      const [client] = await Promise.all([
        createAiClient(settings.ai),
        foldersKnown(repoPath),
      ]);
      // Stopped while the client was built: the paid request never opens.
      if (stopped()) return;
      let buffer = "";
      const clean = createRunCleaner(repoPath);
      for await (const chunk of client.stream({
        system,
        prompt,
        abortSignal: abort.signal,
        repoPath,
      })) {
        if (stopped()) {
          abort.abort();
          break;
        }
        buffer += chunk;
        onText(clean(buffer));
      }
    } catch (e) {
      if (!stopped()) toastError(e);
    } finally {
      stopWatch();
      setGenerating(false);
      abortRef.current = null;
    }
  }

  return { generate, cancel, generating, hostRef };
}

/**
 * Confirms a squash of selected unpushed commits: edit the combined commit
 * message, then the rewrite engine replays `base..HEAD` with the run
 * collapsed into one commit. A conflict rolls it back.
 */
export function SquashDialog({
  repoPath,
  base,
  steps,
  count,
  defaultMessage,
  open,
  onOpenChange,
  onDone,
}: {
  repoPath: string;
  base: string;
  /** Oldest-first; exactly one multi-hash step takes the message. */
  steps: RewriteStep[];
  count: number;
  defaultMessage: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const rewrite = useRewriteCommits(repoPath);
  const queryClient = useQueryClient();
  const setRepoTab = useUiStore((s) => s.setRepoTab);
  const aiEnabled = useAiEnabled();
  const ai = useGenerateSquashMessage(repoPath, (message) =>
    form.setFieldValue("message", message),
  );
  // The squash step is oldest-first, so its last hash is the run's tip;
  // diffing base..tip yields exactly the changes the new commit will hold.
  const runHead = steps.find((s) => s.hashes.length > 1)?.hashes.at(-1);

  // The squash can be dismissed while it runs, and the host mounts this dialog
  // per squash: a settle closes it only while this instance is still the open
  // one on the same run. The dismissal flag covers a dismissed unmount (a frozen
  // prop ref can't see the host's next squash), the host's ctx-scoped close a
  // reset unmount; the live steps cover a retarget in place.
  const dismissedRef = useRef(false);
  const liveSteps = useLatestRef(steps);
  /** True only while the rewrite call itself is in flight. */
  const runningRef = useRef(false);
  const onDialogOpenChange = (next: boolean) => {
    if (!next) dismissedRef.current = true;
    onOpenChange(next);
  };

  const form = useAppForm({
    defaultValues: { message: defaultMessage },
    onSubmit: async ({ value }) => {
      if (promotionBlocksCheckout(repoPath)) {
        toast.info(PROMOTION_BLOCKS_CHECKOUT);
        return;
      }
      // The form stays open with its message.
      const shownHead = queryClient.getQueryData<RepoStatus>(
        repoStatusOptions(repoPath).queryKey,
      )?.branch;
      if (
        refuseWhilePinnedBranchPushes(
          queryClient,
          repoPath,
          shownHead != null ? headBranchPin(shownHead) : null,
        )
      )
        return;
      const startedFor = steps;
      try {
        // Spans the rewrite call alone: the failure arm's op-state read comes
        // after the run, when a discard no longer leaves it carrying on.
        runningRef.current = true;
        try {
          await rewrite.mutateAsync({
            base,
            steps: steps.map((s) =>
              s.hashes.length > 1 ? { ...s, message: value.message.trim() } : s,
            ),
          });
        } finally {
          runningRef.current = false;
        }
        toast.success(`Squashed ${count} commits into one`);
        if (!dismissedRef.current && liveSteps.current === startedFor)
          onOpenChange(false);
        // A selection made against the pre-rewrite list (one made mid-flight
        // included) may name dead hashes, so it clears whatever became of the
        // dialog.
        onDone();
      } catch (e) {
        toastError(e);
        // A failure that left the rebase in progress closes the dialog and moves
        // to Changes, where the banner owns it. A dismissed run leaves the tab
        // alone (its user has moved on); a clean rollback keeps the dialog open.
        if (!(await leftRebaseInProgress(repoPath))) return;
        if (useUiStore.getState().repoPath !== repoPath) return;
        if (!dismissedRef.current && liveSteps.current === startedFor) {
          onOpenChange(false);
          setRepoTab("changes");
        }
        onDone();
      }
    },
  });

  // Generated text counts once it differs from the seed; a confirmed discard
  // stops a running generation before the close.
  const guard = useDiscardGuard({
    open,
    isDirty: () => form.state.values.message.trim() !== defaultMessage.trim(),
    prompt: { kind: "draft" },
    sendingBody: () =>
      runningRef.current ? SQUASH_RUNNING_DISCARD_BODY : null,
    onOpenChange: onDialogOpenChange,
    onDiscard: () => ai.cancel(),
  });

  // The generate chord writes the squashed message while this dialog is open.
  // Mounted on DialogContent so it also covers the X close button (a form
  // SIBLING inside the Popup). It is swallowed here whenever it may fire (the
  // hook mirrors the global listener's own guards); while generating it
  // swallows but DOESN'T cancel. A running squash holds it like
  // the button: the message it would revise has already been sent.
  const isSubmitting = useSelector(form.store, (s) => s.isSubmitting);
  const generateChord = useGenerateChord({
    enabled: aiEnabled && !ai.generating && Boolean(runHead) && !isSubmitting,
    run: () => {
      if (runHead) ai.generate(base, runHead);
    },
  });

  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      {/* The Root renders no element, so this sits in the host's own DOM, not
          the popup's portal: it tells the generator a tab hide from a close. */}
      <span hidden ref={ai.hostRef} />
      <DialogContent onKeyDown={generateChord.onKeyDown}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="pr-8">Squash {count} commits?</DialogTitle>
            <DialogDescription>
              Combines the selected commits into one. This rewrites local
              history; a conflict rolls it back.
            </DialogDescription>
          </DialogHeader>
          <form.AppField
            name="message"
            validators={{ onChange: ({ value }) => required(value) }}
          >
            {(field) => (
              <field.TextareaField
                label="Commit message"
                rows={6}
                readOnly={isSubmitting}
                className="max-h-60 min-h-24 resize-y font-mono"
              />
            )}
          </form.AppField>
          <DialogFooter className="sm:items-center">
            {aiEnabled &&
              (ai.generating ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mr-auto"
                  onClick={ai.cancel}
                >
                  <XIcon data-icon="inline-start" />
                  Cancel
                </Button>
              ) : (
                // `runHead` is the collapsing step's tip, so without it there's no
                // range to diff.
                <DisabledReasonButton
                  type="button"
                  variant="outline"
                  size="sm"
                  wrapperClassName="mr-auto"
                  disabled={!runHead || isSubmitting}
                  // The chord is only offered while it would do something — a
                  // disabled Generate's shortcut is dead too.
                  title={
                    runHead && !isSubmitting
                      ? `Generate the commit message with AI${generateChord.hint}`
                      : "Generate the commit message with AI"
                  }
                  reason={
                    isSubmitting
                      ? SQUASH_PENDING_GENERATE_REASON
                      : "Nothing to generate from — this squash has no run of commits to combine"
                  }
                  onClick={() => runHead && ai.generate(base, runHead)}
                >
                  <SparkleIcon data-icon="inline-start" />
                  Generate
                </DisabledReasonButton>
              ))}
            <Button
              type="button"
              variant="outline"
              onClick={() => guard.requestClose()}
            >
              Cancel
            </Button>
            <form.AppForm>
              <form.SubmitButton disabled={ai.generating}>
                Squash commits
              </form.SubmitButton>
            </form.AppForm>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
