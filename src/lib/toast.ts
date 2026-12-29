import { toast } from "sonner";
import { COPY_FAILED, copyText, writeClipboard } from "@/lib/clipboard";
import {
  composedErrorPresentation,
  type ErrorPresentation,
  presentError,
} from "@/lib/error-summary";
import { openSettingsAt } from "@/lib/settings-opener";
import { useErrorDialog } from "@/lib/stores/error-dialog";

/** Opens the ErrorDialog with the full raw text. */
function detailsAction(presentation: ErrorPresentation) {
  return {
    label: "Details",
    onClick: (event: { currentTarget: HTMLElement }) => {
      // sonner's toaster refocuses the pre-toast element when focus leaves it,
      // which would pull focus back out of the dialog. Blurring first runs that
      // restore synchronously (React's onBlur rides focusout), before the open.
      event.currentTarget.blur();
      useErrorDialog.getState().open(presentation);
    },
  };
}

/** Details for the cancel slot when the error names a `fix`: the raw text can hold more
 *  than the cause (a hook's output, a paused operation), and the dialog leads to the fix
 *  as well. */
function detailsBesideFix(presentation: ErrorPresentation) {
  return presentation.fix ? detailsAction(presentation) : undefined;
}

/**
 * The toast action for a presented error: long errors (multi-line stderr, forge
 * dumps) get Details, which opens the ErrorDialog with the full raw text; short
 * ones get Copy, since the full text is one line by construction. An error that
 * names its `fix` leads there instead, and Details takes the toast's cancel slot,
 * also when another action holds the main one. Shared by every surface that
 * surfaces raw tool output, so the affordance can't drift.
 */
export function errorToastAction(presentation: ErrorPresentation) {
  if (presentation.fix === "git-identity")
    return {
      label: "Open Settings",
      onClick: (event: { currentTarget: HTMLElement }) => {
        // Blurred first, for the reason Details gives.
        event.currentTarget.blur();
        openSettingsAt("git", "git-identity");
      },
    };
  return presentation.long
    ? detailsAction(presentation)
    : {
        label: "Copy",
        onClick: () => {
          writeClipboard(presentation.fullText).catch(() => {
            toast.error(COPY_FAILED);
          });
        },
      };
}

/** Error toast — calm one-line summary, full text one click away. */
export function toastError(e: unknown) {
  showErrorToast(e, undefined);
}

/**
 * `toastError` plus a line naming the state the failure left behind. `note` is
 * required so the intent is explicit: `toastError` rides bare as a react-query
 * `onError`, which passes the mutation's variables second, and the string type
 * keeps a non-string variables value from silently rendering as the note.
 */
export function toastErrorWithNote(e: unknown, note: string) {
  showErrorToast(e, note);
}

/**
 * A failure toast whose title composes app prose around one or more raw errors
 * ("Created issue #12, but adding it to a project failed: …"). The error's own
 * action (`errorToastAction`) rides the cancel slot when `view` holds the action,
 * else it IS the action. An error that names a `fix` has Details in the cancel slot
 * either way, since the dialog leads to the fix as well.
 * The dialog content is `composedErrorPresentation`'s.
 * sonner's cancel slot always dismisses the toast, so `view` also rides into the
 * dialog as its `link` — Details must never cost the user the View route.
 * Returns the toast's id, for a caller that dismisses it once the failure is made good.
 */
export function toastComposedError(opts: {
  /** The composed headline (already carries summaries where it wants them). */
  title: string;
  /** The raw failure(s) behind it — at least one. */
  errors: readonly unknown[];
  /** Per-failure heading when several compose (same order as `errors`); each
   *  becomes a section header above that failure's full text in Details. */
  headings?: readonly string[];
  /** Toast description (origin note, or a one-line reason) — free text. */
  description?: string;
  /** Primary View action for the created entity, when one exists. `label`
   *  names the provider where the call site knows it ("View on GitHub");
   *  defaults to "View". */
  view?: {
    url: string;
    label?: string;
    /** The caller supplies the opener (`openExternalUrl`): importing it here
     *  would form a cycle (it imports this module), and a test's `@/lib/toast`
     *  mock then misses the helper's failure toast. */
    open: (url: string) => unknown;
  };
  /** Defaults to 8000, matching `showErrorToast`. */
  duration?: number;
}): string | number {
  const { title, errors, headings, description, view, duration } = opts;
  const link = view && { url: view.url, label: view.label ?? "View" };
  const presentation = composedErrorPresentation(title, errors, headings, link);
  const own = errorToastAction(presentation);
  return toast.error(title, {
    description,
    duration: duration ?? 8000,
    action: view
      ? { label: view.label ?? "View", onClick: () => void view.open(view.url) }
      : own,
    cancel: detailsBesideFix(presentation) ?? (link ? own : undefined),
  });
}

export const OPEN_LINK_FAILED = "Couldn't open the link";

/**
 * The failure toast for a link that didn't open: the opener's reason, Copy link
 * as the action, and Details in the cancel slot only for a long error (a short
 * one's Copy would sit beside Copy link). Reports nothing to analytics.
 */
export function toastOpenLinkFailed(e: unknown, url: string | URL) {
  const href = String(url);
  const presentation = composedErrorPresentation(OPEN_LINK_FAILED, [e]);
  toast.error(OPEN_LINK_FAILED, {
    description: presentError(e).summary,
    duration: 8000,
    action: {
      label: "Copy link",
      onClick: () => void copyText(href, "Link copied"),
    },
    cancel: presentation.long ? errorToastAction(presentation) : undefined,
  });
}

/**
 * Toast copy for a bulk ignore / AI-exclude. `total` is LINES written; `added`
 * is the Rust command's count actually appended — it skips lines already
 * present (.gitignore) or already in EFFECT (aiignore, where a later `!`
 * revives a line). Lines ≠ selected entries: a `\`-holding path emits a
 * `/`-separated twin line, so `total` can exceed the selection.
 */
export function ignoreToast(
  added: number,
  total: number,
  file: string,
): string {
  const entries = (n: number) => `entr${n === 1 ? "y" : "ies"}`;
  if (added === 0)
    return total === 1
      ? `Entry already in ${file}`
      : `All ${total} ${entries(total)} already in ${file}`;
  if (added < total)
    return `Added ${added} of ${total} ${entries(total)} to ${file}`;
  return `Added ${added} ${entries(added)} to ${file}`;
}

function showErrorToast(e: unknown, note: string | undefined) {
  const presentation = presentError(e);
  toast.error(presentation.summary, {
    description: note ?? presentation.hint,
    duration: 8000,
    action: errorToastAction(presentation),
    cancel: detailsBesideFix(presentation),
  });
}
