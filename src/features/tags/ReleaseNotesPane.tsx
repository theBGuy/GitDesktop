import { type KeyboardEvent, type ReactNode, useCallback, useRef } from "react";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { FIND_BAR_GAP } from "@/components/long-form-size";
import { landOnTextareaMatch } from "@/features/find/SearchableTextarea";
import { useFindScope } from "@/features/find/use-find-scope";
import { cn } from "@/lib/utils";

/** The find field sits in the release form, and whether an Enter with a
 *  modifier submits a form differs by browser engine, so none reaches it. The
 *  bar's buttons keep theirs: it is their click. */
function keepEnterFromForm(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key === "Enter" && e.target instanceof HTMLInputElement)
    e.preventDefault();
}

/**
 * The scrolling fields of a release dialog, with find in page over the notes
 * they hold: the bar docks above the scroller, so it stays put while a long
 * release scrolls. The dialog's `onKeyDown` calls `closeDialogFindOnEscape`
 * first, for a press on its header or footer.
 */
export function ReleaseNotesPane({
  open,
  scopeKey,
  children,
}: {
  /** The dialog's own open state. Its popup outlives a close by the exit
   *  animation, and a reopen inside that must not show the old bar. */
  open: boolean;
  scopeKey: string;
  children: ReactNode;
}) {
  const pane = useRef<HTMLDivElement | null>(null);
  const find = useFindScope({
    scopeKey,
    available: open,
    rowPad: "px-4",
    half: () =>
      pane.current?.closest<HTMLElement>('[data-slot="dialog-content"]') ??
      null,
    watchProse: true,
    landOnMatch: landOnTextareaMatch,
  });
  const findPaneRef = find.paneRef;
  const paneRef = useCallback(
    (node: HTMLDivElement | null) => {
      pane.current = node;
      findPaneRef(node);
    },
    [findPaneRef],
  );
  return (
    <div
      ref={paneRef}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      {/* Full-bleed, so its border meets the dialog's edges. */}
      <div className="-mx-4" onKeyDown={keepEnterFromForm}>
        {find.bar}
      </div>
      <div
        ref={find.rootRef}
        className={cn(
          DIALOG_SCROLL,
          "flex min-h-0 flex-1 flex-col gap-4",
          find.open && FIND_BAR_GAP,
        )}
      >
        {children}
      </div>
    </div>
  );
}
