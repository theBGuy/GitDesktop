import { WarningIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  focusGuarded,
  ignoreHeldEnter,
  landFocus,
} from "@/components/confirm-swap-focus";
import { focusIsLost } from "@/lib/focus-lost";
import type { KeptResolve } from "@/lib/git/api";
import { usePendingRepoWrites } from "@/lib/git/queries";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import {
  KEPT_RESOLVE_WRITES_FAMILY,
  keptResolvesKey,
  useKeptResolves,
} from "@/lib/pulls/kept-resolves";
import { landedIn } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { useRetained } from "@/lib/use-retained";
import { type ContinueTarget, KeptResolvesDialog } from "./KeptResolvesDialog";
import { keptLineText, newestFirst } from "./kept-resolve-words";

const NO_ROWS: KeptResolve[] = [];

/**
 * The line above the pull request list that says how many unfinished conflict resolutions no
 * local pull request points to, and the dialog it opens. Key it on the repository visit: none
 * of its state may reach another one.
 */
export function KeptResolvesNotice({
  repoPath,
  panelRef,
}: {
  repoPath: string;
  /** The panel that holds the list, where focus lands when the dialog's opener is gone. */
  panelRef: RefObject<HTMLElement | null>;
}) {
  const queryClient = useQueryClient();
  const list = useKeptResolves(repoPath);
  const repoTab = useUiStore((s) => s.repoTab);
  const selectPrWithAlign = useUiStore((s) => s.selectPrWithAlign);
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState(0);
  // A write that took its row away doesn't wait for the list, so the list on screen can still
  // have the row. Only that very read is overruled: a path can come back, when its new pull
  // request is deleted in turn.
  const [settled, setSettled] = useState<
    readonly { path: string; readAt: number }[]
  >([]);
  // From a write's press until focus has landed, which is after the write itself.
  const [isBusy, setIsBusy] = useState(false);
  const isWriting =
    usePendingRepoWrites(KEPT_RESOLVE_WRITES_FAMILY, repoPath).length > 0 ||
    isBusy;
  // From the Remove question until it has given its focus back, which closing the dialog under it
  // would leave nowhere to go.
  const [isAsking, setIsAsking] = useState(false);
  // Here, not in the dialog: text typed there keeps it open over a list that emptied.
  const [step, setStep] = useState<ContinueTarget | null>(null);
  // What the user asked about or runs isn't over yet.
  const isInHand = isWriting || isAsking || step !== null;
  const { data, dataUpdatedAt } = list;
  const rows = useMemo(() => {
    const isSettled = (row: KeptResolve) =>
      settled.some(
        ({ path, readAt }) =>
          path === row.worktreePath && readAt === dataUpdatedAt,
      );
    return data ? newestFirst(data.filter((row) => !isSettled(row))) : NO_ROWS;
  }, [data, dataUpdatedAt, settled]);
  const drawn = useRetained(rows, rows.length > 0);
  // Not `isShown`: that turns false too while a start runs.
  if (open && data !== undefined && rows.length === 0 && !isInHand)
    setOpen(false);

  const showRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const landOnPrRef = useRef<string | null>(null);
  const sessionRef = useRef(0);

  const openDialog = () => {
    const active = document.activeElement;
    openerRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    landOnPrRef.current = null;
    sessionRef.current++;
    setStep(null);
    setOpening((n) => n + 1);
    setOpen(true);
  };
  const close = () => {
    sessionRef.current++;
    setOpen(false);
  };
  /** Answers later whether the user still is in this dialog, in this visit. */
  const capture = () => {
    const session = sessionRef.current;
    const { repoVisit } = useUiStore.getState();
    return () =>
      sessionRef.current === session &&
      landedIn(repoPath).live &&
      useUiStore.getState().repoVisit === repoVisit;
  };
  const land = () => {
    if (!focusIsLost()) return;
    const panel = panelRef.current;
    const pr = landOnPrRef.current;
    landOnPrRef.current = null;
    const targets =
      pr === null
        ? [openerRef.current, showRef.current]
        : [panel?.querySelector(`[data-row="local:${CSS.escape(pr)}"]`)];
    if (targets.some(landFocus)) return;
    focusGuarded(panel?.querySelector("[data-landing-host]"));
  };

  const isShown = list.isShown && rows.length > 0;
  const isShowFocused = useRef(false);
  useLayoutEffect(() => {
    if (isShown || !isShowFocused.current) return;
    isShowFocused.current = false;
    if (focusIsLost())
      focusGuarded(panelRef.current?.querySelector("[data-landing-host]"));
  }, [isShown, panelRef]);
  useHotkeyAction(
    "show-kept-resolves",
    openDialog,
    isShown && repoTab === "pulls",
  );

  return (
    <>
      {isShown ? (
        <div
          role="status"
          className="flex items-center gap-2 border-b px-3 py-1.5 text-xs"
        >
          <WarningIcon className="size-3.5 shrink-0 text-warning" />
          <span className="min-w-0">{keptLineText(rows.length)}</span>
          <button
            ref={showRef}
            type="button"
            aria-label="Show unfinished conflict resolutions"
            className="ml-auto shrink-0 cursor-pointer underline underline-offset-2 hover:text-foreground"
            // Closing the dialog can land here with Enter still held.
            onKeyDown={ignoreHeldEnter}
            // No blur comes of being taken away with the line, which the effect above goes by.
            onFocus={() => {
              isShowFocused.current = true;
            }}
            onBlur={() => {
              isShowFocused.current = false;
            }}
            onClick={openDialog}
          >
            Show
          </button>
        </div>
      ) : null}
      <KeptResolvesDialog
        key={opening}
        repoPath={repoPath}
        open={open}
        rows={drawn}
        isStale={list.isError}
        isWriting={isWriting}
        isInHand={isInHand}
        setIsBusy={setIsBusy}
        setIsAsking={setIsAsking}
        step={step}
        setStep={setStep}
        capture={capture}
        onRetry={() => void list.refetch()}
        onClose={close}
        onSettled={(path) => {
          const readAt =
            queryClient.getQueryState(keptResolvesKey(repoPath))
              ?.dataUpdatedAt ?? 0;
          setSettled((all) => [
            ...all.filter((s) => s.readAt === readAt),
            { path, readAt },
          ]);
        }}
        onContinued={(id) => {
          selectPrWithAlign({ kind: "local", id });
          landOnPrRef.current = id;
          close();
        }}
        onClosed={land}
      />
    </>
  );
}
