import {
  type ReactNode,
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { FileViewerDialog } from "@/features/files/FileViewerDialog";
import type { FileVersion } from "@/features/files/view-offer";
import { focusIsLost, isRendered } from "@/lib/focus-lost";
import { FOCUS_RESCUE_ATTR } from "@/lib/focus-rescue";
import { useRepoVisitReset } from "@/lib/stores/repo-visit";
import { BlameDialog } from "./BlameDialog";
import { FileHistoryDialog } from "./FileHistoryDialog";

/** What a file row's menu opens over its view. */
export type FileRowDialog = {
  path: string;
  /** The row the menu was opened on, which focus goes back to. */
  row: Element;
} & (
  | { kind: "view"; version: FileVersion }
  | { kind: "history" }
  | { kind: "blame"; rev: string }
);

/** `DetailRail`'s expand button; a folder row's carries `aria-expanded` too. */
const EXPAND_RAIL = 'aside button[aria-label="Expand file list"]';

/** Where focus can go once the row it came from has left the page, best first:
 *  the same file's row in a list drawn again, the button that brings the list
 *  back, the view, and what holds the view while it is inert. */
function landings(view: Element, path: string): (Element | null)[] {
  return [
    view.querySelector(`[data-path="${CSS.escape(path)}"]`),
    view.querySelector(EXPAND_RAIL),
    view,
    view.parentElement?.closest(`[${FOCUS_RESCUE_ATTR}]`) ?? null,
  ];
}

/**
 * The dialogs that a view's `FileRowActions` opens. The host renders `drawn` at
 * its root, in every arm, never inside `DetailRail`: that drops its children in
 * a narrow row and when it is collapsed, and an open dialog has to outlive both.
 * `view` answers that root, which takes focus (`tabIndex={-1}`).
 */
export function useFileRowDialogs(
  repoPath: string,
  view: () => Element | null,
): { open: (dialog: FileRowDialog) => void; drawn: ReactNode } {
  const [dialog, setDialog] = useState<FileRowDialog | null>(null);
  useRepoVisitReset(repoPath, () => setDialog(null));
  // The dialog the user just closed, until the commit that takes it away.
  const closed = useRef<FileRowDialog | null>(null);
  const onOpenChange = useCallback(
    (open: boolean) => {
      if (open) return;
      closed.current = dialog;
      setDialog(null);
    },
    [dialog],
  );
  const viewNow = useEffectEvent(view);
  // Base UI returns focus in a microtask queued as the popup unmounts, ahead of
  // this one, and with the row gone it picks an older opener anywhere in the app.
  useLayoutEffect(() => {
    const from = closed.current;
    closed.current = null;
    if (from === null || dialog !== null || !focusIsLost()) return;
    queueMicrotask(() => {
      const rowShown = from.row.isConnected && isRendered(from.row);
      const root = viewNow();
      if (root === null || (rowShown && !focusIsLost())) return;
      for (const el of landings(root, from.path))
        if (el instanceof HTMLElement && isRendered(el)) {
          landFocus(el);
          if (document.activeElement === el) return;
        }
    });
  }, [dialog]);
  // A close that also hides the tab (a commit opened from Blame) lands nothing
  // when the tab is shown again.
  useLayoutEffect(
    () => () => {
      closed.current = null;
    },
    [],
  );

  const shared = { repoPath, path: dialog?.path ?? "", open: true };
  const drawn = (
    <>
      {dialog?.kind === "view" ? (
        <FileViewerDialog
          {...shared}
          version={dialog.version}
          onOpenChange={onOpenChange}
        />
      ) : null}
      {dialog?.kind === "history" ? (
        <FileHistoryDialog {...shared} onOpenChange={onOpenChange} />
      ) : null}
      {dialog?.kind === "blame" ? (
        <BlameDialog {...shared} rev={dialog.rev} onOpenChange={onOpenChange} />
      ) : null}
    </>
  );
  return { open: setDialog, drawn };
}
