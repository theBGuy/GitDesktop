import { useSelector } from "@tanstack/react-store";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  type ComponentProps,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  openFinishedRepo,
  repoOpenOrderWatermark,
  useOpenRecordedRepo,
} from "@/features/repository/useOpenRepoByPath";
import { parentDir } from "@/features/welcome/clone-utils";
import { clipTitleFromText } from "@/lib/clip-title";
import { useAppForm } from "@/lib/form";
import { forgeClone, validateRepo } from "@/lib/git/api";
import type { ForgeProvider } from "@/lib/git/types";
import { useSettings } from "@/lib/settings/queries";
import { toastError } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";

/** The repo an Explore clone is pinned to. */
export interface ExploreCloneTarget {
  provider: ForgeProvider;
  cloneUrl: string;
  name: string;
}

/** My work's clone-to-review mode. The caller owns the clone: `start` returns at
 *  once and the run outlives the dialog, so dismissing it never cancels it. */
export interface CloneReviewContext {
  repoFullName: string;
  /** The item's display ref ("#12", "!12"). */
  ref: string;
  /** Forge-supplied pull request title. */
  title: string;
  openOnHostLabel: string;
  /** Opens the item in the browser; the caller closes the dialog. */
  onOpenOnHost: () => void;
  start: (opts: { destination: string; recurseSubmodules: boolean }) => void;
  /** This repository's clone is in flight. */
  cloning: boolean;
  /** The failed run's summary, while the dialog is open on it. */
  error: string | null;
}

const DEFAULTS = { destination: "", recurseSubmodules: false };

/** Why the review dialog's controls are held from the clone's start until the
 *  clone and its landing settle. */
const CLONE_RUNNING_REASON =
  "Cloning and opening the pull request. Close this dialog and the clone carries on; if it succeeds, a notice offers to open it.";

/**
 * A clone dialog pinned to a repo chosen in Explore — same submit path as the
 * Welcome CloneRepoDialog (forgeClone → validateRepo → record recent → openRepo)
 * but with the URL fixed to the selected repo, so it only asks for the local path.
 * With `review` it is My work's "Clone to review": the submit hands the folder to
 * the caller's clone, which reads the address itself (`target.cloneUrl` unused).
 */
export function ExploreCloneDialog({
  target,
  onOpenChange,
  review,
  finalFocus,
}: {
  target: ExploreCloneTarget | null;
  onOpenChange: (open: boolean) => void;
  review?: CloneReviewContext;
  /** Where focus lands on close (Base UI's `finalFocus`); unset, it returns to
   *  the element that had it at the open. */
  finalFocus?: ComponentProps<typeof DialogContent>["finalFocus"];
}) {
  const openRecorded = useOpenRecordedRepo();
  const settings = useSettings();
  const popupRef = useRef<HTMLDivElement>(null);
  const targetRef = useLatestRef(target);
  // `targetRef` is written in render, so it still names the target after the
  // screen unmounts with this dialog open, when no dialog is up.
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isReview = review !== undefined;
  const cloning = review?.cloning === true;

  const form = useAppForm({
    defaultValues: DEFAULTS,
    onSubmit: async ({ value }) => {
      const dest = value.destination.trim();
      if (!target || !dest) return;
      if (review) {
        // An Enter in the path field still submits while the button is held.
        if (!review.cloning) {
          review.start({
            destination: dest,
            recurseSubmodules: value.recurseSubmodules,
          });
        }
        return;
      }
      const noNewerOpen = repoOpenOrderWatermark();
      const run = createHold.begin();
      try {
        const clonedPath = await forgeClone(
          target.provider,
          target.cloneUrl,
          dest,
          target.name,
          value.recurseSubmodules,
        );
        const info = await validateRepo(clonedPath);
        await openFinishedRepo(openRecorded, info, {
          verb: "Cloned",
          noNewerOpen,
          ownDialog: () =>
            mountedRef.current && targetRef.current === target
              ? popupRef.current
              : null,
        });
        // Closes even when a newer request superseded the switch: the clone
        // landed either way. A dialog opened since for another target stays.
        if (targetRef.current === target) onOpenChange(false);
      } catch (e) {
        toastError(e);
      } finally {
        run.end();
      }
    },
  });
  /** Which opening the form serves and whether its own clone runs: a close
   *  during a clone and a reopen put another one behind the same form. A review
   *  clone is its caller's run, so only form-core's flag shows for it here. */
  const createHold = useDraftCreateHold(form);

  // Default the destination near the user's other repos each time it opens.
  const defaultPath = useEffectEvent(() => {
    const recent = settings.data?.recentRepos?.[0]?.path;
    return recent ? parentDir(recent) : "";
  });
  const seedOnOpen = useEffectEvent(() => {
    createHold.nextDraft();
    form.reset(
      { destination: defaultPath(), recurseSubmodules: false },
      { keepDefaultValues: true },
    );
  });
  const open = target !== null;
  // The last target shown, for display only: closing nulls `target` at once,
  // and the title and destination line must hold through the exit fade. The
  // submit reads the live target.
  const [shownTarget, setShownTarget] = useState(target);
  if (target !== null && target !== shownTarget) setShownTarget(target);
  const display = target ?? shownTarget;
  useSeedOnOpen(open, seedOnOpen);

  const values = useSelector(form.store, (s) => s.values);
  const running = createHold.running;

  async function pickDestination() {
    const path = await openDialog({ directory: true, title: "Local path" });
    if (path) form.setFieldValue("destination", path);
  }

  const canClone = values.destination.trim().length > 0;
  const plainRunReason =
    running && !isReview ? "Cloning the repository…" : undefined;
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({
      disabled: !canClone || cloning || running,
      reason: (() => {
        switch (true) {
          case cloning:
            return CLONE_RUNNING_REASON;
          case plainRunReason !== undefined:
            return plainRunReason;
          case !canClone:
            return "Choose a local path to clone into";
          default:
            return undefined;
        }
      })(),
    });
  const submodulesHold = useDisabledReason({
    disabled: cloning,
    reason: CLONE_RUNNING_REASON,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={popupRef}
        className="sm:max-w-lg"
        finalFocus={finalFocus}
      >
        <form
          className="min-w-0 space-y-4"
          onKeyDown={ignoreHeldEnter}
          onSubmit={(e) => {
            e.preventDefault();
            // Form-core doesn't refuse a submit while one runs.
            if (createHold.isRunning()) return;
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="pr-8">
              {review ? "Clone to review" : `Clone ${display?.name ?? ""}`}
            </DialogTitle>
            {review && (
              <p className="flex min-w-0 gap-1 text-xs">
                <span
                  className="min-w-0 truncate"
                  onMouseEnter={clipTitleFromText}
                >
                  {`${review.repoFullName} ${review.ref}`}
                </span>
                <span className="shrink-0 text-muted-foreground">·</span>
                <span
                  className="min-w-0 truncate"
                  onMouseEnter={clipTitleFromText}
                >
                  {review.title}
                </span>
              </p>
            )}
            {/* Only the review address is HTTPS by construction: Explore clones the
                row's own clone URL, which a self-managed GitLab may serve over HTTP. */}
            <DialogDescription>
              {review
                ? "Choose a folder to clone into. Uses the repository's HTTPS clone address."
                : "Choose a folder to clone into."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <form.AppField name="destination">
                  {(field) => (
                    <field.TextField
                      label="Local path"
                      placeholder="Choose a folder to clone into…"
                      readOnly={cloning}
                    />
                  )}
                </form.AppField>
              </div>
              {/* Keyed on the review mode, never on `cloning`: a swap mid-clone
                  would remount the button. */}
              {isReview ? (
                <DisabledReasonButton
                  type="button"
                  variant="outline"
                  onClick={pickDestination}
                  disabled={cloning}
                  reason={CLONE_RUNNING_REASON}
                >
                  Choose…
                </DisabledReasonButton>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={pickDestination}
                  disabled={cloning}
                >
                  Choose…
                </Button>
              )}
            </div>
            {values.destination.trim() && display && (
              // gap-1, not a trailing label space — flex line boxes trim those.
              <p className="flex min-w-0 gap-1 text-[11px] text-muted-foreground">
                <span className="shrink-0">Clones into</span>
                <PathText
                  path={`${values.destination.trim().replace(/[\\/]$/, "")}${
                    values.destination.includes("/") ? "/" : "\\"
                  }${display.name}`}
                  className="font-mono"
                />
              </p>
            )}
          </div>

          <div className="space-y-1">
            <form.AppField name="recurseSubmodules">
              {/* Held readOnly while a review clone runs, not disabled, so focus
                  and the reason stay on it. */}
              {(field) => (
                <label
                  className={cn(
                    "flex items-center gap-2 text-xs",
                    submodulesHold.blockedReason !== null
                      ? "cursor-not-allowed"
                      : "cursor-pointer",
                  )}
                  title={submodulesHold.wrapperTitle}
                >
                  {submodulesHold.blockedReason !== null && (
                    <span id={submodulesHold.reasonId} hidden>
                      {submodulesHold.blockedReason}
                    </span>
                  )}
                  <Checkbox
                    checked={field.state.value}
                    readOnly={cloning}
                    aria-disabled={cloning || undefined}
                    aria-describedby={submodulesHold.describedBy}
                    className={ARIA_DISABLED_CLASS}
                    onCheckedChange={(checked) =>
                      field.handleChange(checked === true)
                    }
                    onBlur={field.handleBlur}
                  />
                  Clone submodules
                </label>
              )}
            </form.AppField>
            <p className="text-[11px] text-muted-foreground">
              Initializes every submodule, including nested ones, after cloning.
            </p>
          </div>

          {review?.error && (
            <p role="alert" className="text-xs text-destructive">
              {review.error}
            </p>
          )}

          <DialogFooter>
            {review && (
              <Button
                type="button"
                variant="ghost"
                className="sm:mr-auto"
                onClick={review.onOpenOnHost}
              >
                {review.openOnHostLabel}
              </Button>
            )}
            {/* While a review clone runs this only dismisses: the clone carries
                on and reports through a toast. */}
            <DisabledReasonButton
              type="button"
              variant="outline"
              wrapperClassName="max-sm:flex-col"
              onClick={() => onOpenChange(false)}
              disabled={plainRunReason !== undefined}
              reason={plainRunReason}
              // Apart from the dialog's X, which is also named "Close".
              aria-label={cloning ? "Close, the clone continues" : undefined}
            >
              {cloning ? "Close" : "Cancel"}
            </DisabledReasonButton>
            <form.AppForm>
              <span
                className={cn(
                  "inline-flex max-sm:flex-col",
                  blockedReason && "cursor-not-allowed",
                )}
                title={wrapperTitle}
              >
                {/* Held, not natively disabled, while cloning: the press left
                    focus here, and a disabled button would drop it to the body.
                    In review mode that covers the form's own submitting flag
                    too, which holds the button before `cloning` turns true. */}
                <form.SubmitButton
                  focusableWhenDisabled={isReview || !!blockedReason}
                  disabled={!canClone || cloning || running}
                  pending={cloning || running}
                  aria-describedby={describedBy}
                  className={ARIA_DISABLED_CLASS}
                >
                  {review ? "Clone and open" : "Clone"}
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
