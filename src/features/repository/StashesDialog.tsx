import { TrashIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import {
  DetailRail,
  DetailRailFilterStatus,
  DetailRailRow,
} from "@/components/detail-rail";
import { DiffStat } from "@/components/diff-stat";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { FileRowPath, FileTreeRows } from "@/components/file-tree-rows";
import { ListRowSkeletons } from "@/components/list-row-skeleton";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import {
  FILE_FILTER_SURFACES,
  type FileFilterSurface,
  type FileListFilter,
  useFileFilterStore,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import {
  clearFileTreeScopes,
  useFileListOrder,
  useFileListTree,
  useFoldHidden,
} from "@/components/use-file-list-tree";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import {
  detailNoticeMessage,
  refreshFailed,
  resolveDetailPane,
} from "@/features/conversations/remote-section-state";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { DiffSurface } from "@/features/diff/DiffSurfaceLazy";
import {
  FileSlots,
  keyedPaneView,
  placeholderPaneView,
  type SlotRead,
  useFileSlots,
  useSlotRead,
} from "@/features/diff/file-slot";
import type { ImageRevs } from "@/features/diff/ImageDiff";
import { clipTitleFromText } from "@/lib/clip-title";
import {
  alreadyBackNote,
  DELETED_BRANCHES_CAPTION,
  DELETED_BRANCHES_EMPTY,
  DELETED_BRANCHES_LOADING_NAME,
  DELETED_BRANCHES_READ_FAILED,
  LOST_STASHES_CAPTION,
  NAME_CHECK_FAILED_NOTE,
  nameExistsHeld,
  PRUNED_ROW_NOTE,
  RECOVER_DESCRIPTION,
  RECOVER_TITLE,
  REMOVE_FROM_LIST_LABEL,
  REMOVING_HELD,
  RESTORE_BRANCH_LABEL,
  RESTORE_RUNNING_HELD,
  removeFailedTitle,
  shortTip,
} from "@/lib/deleted-branches/copy";
import {
  claimDeletedBranchFlight,
  DELETED_BRANCHES_KEY,
  releaseDeletedBranchFlight,
  useDeletedBranches,
  useDeletedBranchFlights,
  useDeletedNameTips,
  useDeletedTipStates,
} from "@/lib/deleted-branches/queries";
import { restoreAndReport } from "@/lib/deleted-branches/restore";
import {
  type DeletedBranchEntry,
  forgetDeletedBranch,
} from "@/lib/deleted-branches/store";
import { presentError } from "@/lib/error-summary";
import { tipInPairs } from "@/lib/git/branch-tip-pairs";
import { normPath } from "@/lib/git/path";
import {
  useBranches,
  useDropStashAtAnyDepth,
  useOrphanedStashes,
  useOrphanedStashFileDiff,
  useOrphanedStashFiles,
  useRepoIdentity,
  useRepoStatus,
  useRestoreOrphaned,
  useStashApply,
  useStashList,
} from "@/lib/git/queries";
import type { StashEntry, StashFile } from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { refuseIfSwitched } from "@/lib/stores/notifications";
import { useStashReapplyMarker } from "@/lib/stores/stash-reapply-marker";
import { parseableDate, validEpochMs } from "@/lib/time";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useRetained } from "@/lib/use-retained";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";
import {
  STASH_DROP_GONE,
  STASH_DROP_MOVED,
  stashDropRestoreFailed,
} from "./stash-drop-copy";
import {
  resolveStashPick,
  type StashPick,
  stashRowKey,
  stashRowReactKeys,
} from "./stash-pick";

/** Which source the left list is drawn from. */
type StashesView = "stashes" | "recoverable";

/** The dialog's title and description follow the view. */
const VIEW_COPY: Record<StashesView, { title: string; description: string }> = {
  stashes: {
    title: "Stashes",
    description:
      "Changes set aside with stash. Apply re-applies a stash to the working tree; pop also removes it from the stack.",
  },
  recoverable: { title: RECOVER_TITLE, description: RECOVER_DESCRIPTION },
};

/** Which list the inner file browser was opened from. Both kinds read the stash
 *  commit by its sha, never a live stash's `stash@{N}` slot, which shifts. */
type FileSource =
  | { kind: "stash"; sha: string }
  | { kind: "orphaned"; sha: string };

/** Apply and pop differ only in what becomes of the stash afterward. The pop
 *  wording is kept in step BY HAND with the branch menu's "Pop latest stash"
 *  prompt (BranchSwitcher) — edit both or hoist a shared prompt. */
const STASH_APPLY_COPY = {
  apply: {
    verb: "Apply",
    fate: "leaves it in the stash list, so you can apply it again.",
    confirmLabel: "Apply stash",
  },
  pop: {
    verb: "Pop",
    fate: "removes it from the stash list. If applying conflicts, the stash is kept.",
    confirmLabel: "Pop stash",
  },
} as const;

/** A pending apply/pop: the slot it addresses, plus the sha of the stash that
 *  sat there when the prompt opened — `stash@{n}` is a SLOT, not an identity. */
interface PendingApply {
  index: number;
  pop: boolean;
  sha: string;
}

/** A pending drop: the stash the prompt names, and the repo it was asked in. */
interface PendingDrop {
  sha: string;
  message: string;
  date: string;
  repo: string;
}

/** Why the stash footer is held, by the write that runs; a pop is an apply. The
 *  sentences name no stash: the hold follows the dialog into another repository. */
const STASH_BUSY_HELD: Record<"apply" | "drop", string> = {
  apply: "Applying a stash…",
  drop: "Dropping a stash…",
};

const stashApplyPrompt = ({ index, pop }: PendingApply) => {
  const slot = `stash@{${index}}`;
  const copy = STASH_APPLY_COPY[pop ? "pop" : "apply"];
  return {
    title: `${copy.verb} ${slot}?`,
    body: `Applies ${slot} to your working tree and ${copy.fate}`,
    confirmLabel: copy.confirmLabel,
  };
};

/**
 * Browse the stash stack: pick a stash, see the files it holds, inspect each
 * one's diff, then apply, pop, or drop it. A "Recoverable" view surfaces
 * orphaned/dangling stashes (lost work that fell out of `git stash list`) for
 * non-destructive restore.
 */
export function StashesDialog({
  repoPath,
  open,
  onOpenChange,
  initialView = "stashes",
}: {
  repoPath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialView?: StashesView;
}) {
  const stashes = useStashList(repoPath, open);
  const apply = useStashApply(repoPath);
  const drop = useDropStashAtAnyDepth(repoPath);
  const [selected, setSelected] = useState<StashPick | null>(null);
  const [confirmDrop, setConfirmDrop] = useState<PendingDrop | null>(null);
  // Two presses inside one render both pass the button's `drop.isPending`
  // gate; the ref refuses the second, so one confirm fires one drop.
  const droppingRef = useRef(false);
  // Apply/pop confirm as a NESTED dialog, like the drop confirm below. The
  // app-root confirm host is a SIBLING dialog: it handles its own Escape once
  // it holds focus, but an Escape in the frame before that still reaches this
  // dialog. Base UI suppresses a parent's Escape only for nested dialogs.
  const [confirmApply, setConfirmApply] = useState<PendingApply | null>(null);
  const shownApply = useRetained(confirmApply);
  const shownDrop = useRetained(confirmDrop);
  const [view, setView] = useState<StashesView>(initialView);
  // A toast's Recover reads these at click time: switch this dialog's view while
  // it is up, or open View stashes on Recoverable once it is closed or gone.
  const openNow = useLatestRef(open);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Per instance: a dialog left open in a hidden panel stays open beside another
  // instance's, and a filter scope admits one rail at a time.
  const filterId = useId();
  const stashScope = stashFilterScope("stash", filterId);
  const recoverableScope = stashFilterScope("stash-recoverable", filterId);
  const clearFilters = () =>
    clearStashFilters([stashScope.scope, recoverableScope.scope]);

  // The dialog can be opened straight to either view; seed `view` from the
  // caller's intent each time it opens (mirrors the seed-on-open idiom).
  // The stash filters clear when the close completes (onOpenChangeComplete);
  // this covers a reopen mid-close, which announces the cleared count once.
  const seedOnOpen = useEffectEvent(() => {
    setView(initialView);
    clearFilters();
  });
  useSeedOnOpen(open, seedOnOpen);

  const list = stashes.data ?? [];
  const effective = resolveStashPick(list, selected);
  const effectiveKey = effective ? stashRowKey(effective) : null;
  const rowReactKeys = stashRowReactKeys(list);
  const busy = apply.isPending || drop.isPending;
  const busyReason = busy
    ? STASH_BUSY_HELD[drop.isPending ? "drop" : "apply"]
    : null;
  const onError = (e: unknown) => toastError(e);

  function askApply(index: number, pop: boolean) {
    const stash = list.find((s) => s.index === index);
    if (!stash) return;
    setConfirmApply({ index, pop, sha: stash.sha });
  }

  async function runApply() {
    if (!confirmApply) return;
    const { index, pop, sha } = confirmApply;
    setConfirmApply(null);
    // A refetch or another surface's push or drop can slide a different stash
    // into the slot while the prompt is open. This runs only while the loaded
    // list still shows the prompt's sha at that slot; the apply itself still
    // addresses the slot.
    const current = list.find((s) => s.index === index);
    if (!current || current.sha !== sha) {
      toast.info("The stash list changed — nothing was applied.");
      return;
    }
    // A conflict here must not read as a recorded reapply's.
    useStashReapplyMarker.getState().clearFor(repoPath);
    try {
      await apply.mutateAsync({ index, pop });
      toast.success(pop ? "Stash applied and dropped" : "Stash applied");
    } catch (e) {
      onError(e);
    }
  }

  const applyPrompt = shownApply ? stashApplyPrompt(shownApply) : null;

  function askDrop(stash: StashEntry) {
    setConfirmDrop({
      sha: stash.sha,
      message: stash.message,
      date: stash.date,
      repo: repoPath,
    });
  }

  // The sha captured at ask time pins the target, so no list re-check: the drop
  // only ever aims at the stash the prompt named, wherever it now sits. A race
  // that makes it take another entry stores that one back, and the outcome toast
  // names an entry it could not restore.
  async function runDrop() {
    if (!confirmDrop || droppingRef.current) return;
    const { sha, repo } = confirmDrop;
    if (refuseIfSwitched(repo, "nothing was dropped")) {
      setConfirmDrop(null);
      return;
    }
    droppingRef.current = true;
    // The settle closes the prompt only while it still names this drop's stash
    // and repo (a backstop: new asks are held while the drop is busy).
    const closeOwnPrompt = () =>
      setConfirmDrop((cur) =>
        cur?.sha === sha && cur.repo === repo ? null : cur,
      );
    let outcome: Awaited<ReturnType<typeof drop.mutateAsync>>;
    try {
      outcome = await drop.mutateAsync(sha);
    } catch (e) {
      closeOwnPrompt();
      onError(e);
      return;
    } finally {
      droppingRef.current = false;
    }
    closeOwnPrompt();
    switch (outcome.kind) {
      case "dropped": {
        // The banner must not offer to drop a backup that is gone now.
        const { marker, clearFor } = useStashReapplyMarker.getState();
        if (marker?.repoPath === repo && marker.stashSha === sha)
          clearFor(repo);
        toast.success("Stash dropped");
        break;
      }
      case "moved":
        toast.info(STASH_DROP_MOVED);
        break;
      case "gone":
        toast.info(STASH_DROP_GONE.dialog);
        break;
      case "restoreFailed":
        toast.error(stashDropRestoreFailed(outcome.droppedSha), {
          // The only place the lost entry's sha appears: it stays until closed.
          duration: Infinity,
          action: {
            label: "Recover",
            onClick: (event) => {
              event.currentTarget.blur();
              if (openNow.current && mounted.current) setView("recoverable");
              else dispatchAction("recover-lost-work");
            },
          },
        });
        break;
      default: {
        const exhaustive: never = outcome;
        return exhaustive;
      }
    }
  }

  // Arrow keys walk the stash list, mirroring the app's other lists.
  const onStashesKeyDown = listKeyboardNav({
    items: list,
    activeIndex: effective ? list.indexOf(effective) : -1,
    onActivate: (stash) => setSelected({ sha: stash.sha, index: stash.index }),
    rowKey: stashRowKey,
    rowAttr: "data-stash",
  });

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      // Fires once the close transition ends and the popup unmounts, so a
      // reopen's first render lists every file. A hidden panel never closes it.
      onOpenChangeComplete={(isOpen) => {
        if (!isOpen) clearFilters();
      }}
    >
      <DialogContent className="flex h-[70vh] flex-col sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle className="pr-8">{VIEW_COPY[view].title}</DialogTitle>
          <DialogDescription>{VIEW_COPY[view].description}</DialogDescription>
        </DialogHeader>

        {/* Segmented source toggle — keyboard-focusable native buttons. */}
        <div
          role="group"
          aria-label="Stash source"
          className="flex shrink-0 gap-1"
        >
          <Button
            variant={view === "stashes" ? "default" : "outline"}
            size="xs"
            aria-pressed={view === "stashes"}
            onClick={() => setView("stashes")}
          >
            Stashes
          </Button>
          <Button
            variant={view === "recoverable" ? "default" : "outline"}
            size="xs"
            aria-pressed={view === "recoverable"}
            onClick={() => setView("recoverable")}
          >
            Recoverable
          </Button>
        </div>

        {view === "recoverable" ? (
          <RecoverableView
            repoPath={repoPath}
            open={open}
            filterScope={recoverableScope}
          />
        ) : (
          <StashFilesFilterFrame
            repoPath={repoPath}
            sha={effective?.sha ?? null}
            filterScope={stashScope}
            blank={false}
          >
            {(files) =>
              list.length === 0 ? (
                <p className="flex-1 py-8 text-center text-xs text-muted-foreground">
                  No stashes. "Stash all changes" in the branch menu sets the
                  working tree aside here.
                </p>
              ) : (
                <div className="flex min-h-0 flex-1 border">
                  <aside className="flex w-56 shrink-0 flex-col border-r">
                    <ScrollArea className="min-h-0 flex-1">
                      <div onKeyDown={onStashesKeyDown}>
                        {list.map((stash, i) => (
                          <button
                            type="button"
                            key={rowReactKeys[i]}
                            data-stash={stashRowKey(stash)}
                            aria-current={
                              effectiveKey === stashRowKey(stash) || undefined
                            }
                            className={cn(
                              "block w-full border-b px-3 py-2 text-left",
                              effectiveKey === stashRowKey(stash)
                                ? "bg-accent text-accent-foreground"
                                : "hover:bg-muted/60",
                            )}
                            onClick={() =>
                              setSelected({
                                sha: stash.sha,
                                index: stash.index,
                              })
                            }
                          >
                            <p className="truncate text-xs font-medium">
                              {stash.message}
                            </p>
                            <p className="mt-0.5 text-[11px] text-muted-foreground">
                              stash@{"{"}
                              {stash.index}
                              {"}"} · <RelativeTime date={stash.date} />
                            </p>
                          </button>
                        ))}
                      </div>
                    </ScrollArea>
                    {effective !== null && (
                      <div className="flex items-center gap-1.5 border-t p-2">
                        {busy && <Spinner className="size-3" />}
                        <span className="flex-1" />
                        {/* Held, not natively disabled, so focus stays through the
                            write; a held Enter then repeats onto them. */}
                        <DisabledReasonButton
                          variant="ghost"
                          size="xs"
                          className="text-destructive"
                          aria-label={`Drop stash@{${effective.index}}`}
                          disabled={busy}
                          reason={busyReason}
                          onKeyDown={ignoreHeldEnter}
                          onClick={() => askDrop(effective)}
                        >
                          <TrashIcon data-icon="inline-start" />
                          Drop…
                        </DisabledReasonButton>
                        <DisabledReasonButton
                          variant="outline"
                          size="xs"
                          aria-label={`Apply stash@{${effective.index}}`}
                          disabled={busy}
                          reason={busyReason}
                          onKeyDown={ignoreHeldEnter}
                          onClick={() => askApply(effective.index, false)}
                        >
                          Apply
                        </DisabledReasonButton>
                        <DisabledReasonButton
                          size="xs"
                          aria-label={`Pop stash@{${effective.index}}`}
                          disabled={busy}
                          reason={busyReason}
                          onKeyDown={ignoreHeldEnter}
                          onClick={() => askApply(effective.index, true)}
                        >
                          Pop
                        </DisabledReasonButton>
                      </div>
                    )}
                  </aside>
                  {effective !== null ? (
                    <StashFiles
                      key={effective.sha}
                      repoPath={repoPath}
                      source={{ kind: "stash", sha: effective.sha }}
                      {...files}
                    />
                  ) : null}
                </div>
              )
            }
          </StashFilesFilterFrame>
        )}

        {applyPrompt && (
          <ConfirmDialog
            open={confirmApply !== null}
            onCancel={() => setConfirmApply(null)}
            title={applyPrompt.title}
            body={applyPrompt.body}
            confirmLabel={applyPrompt.confirmLabel}
            onConfirm={runApply}
          />
        )}

        <Dialog
          open={confirmDrop !== null}
          onOpenChange={(o) => {
            if (!o) setConfirmDrop(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Drop this stash?</DialogTitle>
              <DialogDescription className="wrap-anywhere">
                Permanently deletes the stash "{shownDrop?.message}"
                {shownDrop && parseableDate(shownDrop.date) && (
                  <>
                    , saved <RelativeTime date={shownDrop.date} />,
                  </>
                )}{" "}
                and the changes it holds. This cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmDrop(null)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={drop.isPending}
                onClick={runDrop}
              >
                {drop.isPending && <Spinner data-icon="inline-start" />}
                Drop stash
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  );
}

/** The "Recoverable" view: the branches deleted in this app above the lost
 *  stashes. Each section renders on its own reads, so the slow fsck scan never
 *  hides the deleted list, and the stash pane's state never re-keys with it. */
function RecoverableView({
  repoPath,
  open,
  filterScope,
}: {
  repoPath: string;
  open: boolean;
  filterScope: StashFilterScope;
}) {
  const stashesCaption = useId();
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <DeletedBranchesSection repoPath={repoPath} open={open} />
      <section
        aria-labelledby={stashesCaption}
        className="flex min-h-0 flex-1 flex-col"
      >
        <h3
          id={stashesCaption}
          className="pb-1 text-xs font-medium text-muted-foreground"
        >
          {LOST_STASHES_CAPTION}
        </h3>
        <LostStashesPane
          repoPath={repoPath}
          open={open}
          filterScope={filterScope}
        />
      </section>
    </div>
  );
}

/** A deleted-branch row's state; the footer's one button reads it. */
type RowState =
  | "restorable"
  | "pruned"
  | "nameExists"
  | "nameCheckFailed"
  | "alreadyBack"
  | "restoring"
  | "removing";

/** What the footer button says and does per selected row state; a non-null
 *  reason holds it. Pruned rows offer only removal: their commit is gone. An
 *  already-back row, and a taken name whose tips read failed, restore through
 *  the same path, which re-reads git, so a stale or failed read ends in
 *  whatever that read finds (a restore, the name-exists answer, or a failure
 *  that creates nothing). */
const ROW_FOOTER: Record<
  RowState,
  {
    label: string;
    held: (name: string) => string | null;
    action: "restore" | "forget" | null;
  }
> = {
  restorable: {
    label: RESTORE_BRANCH_LABEL,
    held: () => null,
    action: "restore",
  },
  pruned: { label: REMOVE_FROM_LIST_LABEL, held: () => null, action: "forget" },
  nameExists: {
    label: RESTORE_BRANCH_LABEL,
    held: nameExistsHeld,
    action: null,
  },
  nameCheckFailed: {
    label: RESTORE_BRANCH_LABEL,
    held: () => null,
    action: "restore",
  },
  alreadyBack: {
    label: RESTORE_BRANCH_LABEL,
    held: () => null,
    action: "restore",
  },
  restoring: {
    label: RESTORE_BRANCH_LABEL,
    held: () => RESTORE_RUNNING_HELD,
    action: null,
  },
  removing: {
    label: REMOVE_FROM_LIST_LABEL,
    held: () => REMOVING_HELD,
    action: null,
  },
};

/** The note under a row whose state needs one. */
const ROW_NOTE: Partial<
  Record<RowState, { className: string; text: (name: string) => string }>
> = {
  pruned: { className: "text-destructive", text: () => PRUNED_ROW_NOTE },
  nameCheckFailed: {
    className: "text-muted-foreground",
    text: () => NAME_CHECK_FAILED_NOTE,
  },
  alreadyBack: { className: "text-muted-foreground", text: alreadyBackNote },
};

/** Why a pruned row's Remove from list holds while its verdict comes from the
 *  previous list's tip answers. */
const PRUNED_RECHECK_HELD = "Checking this commit again…";

/** The deleted branches recorded for this repository, newest first, with one
 *  footer button acting on the selected row. */
function DeletedBranchesSection({
  repoPath,
  open,
}: {
  repoPath: string;
  open: boolean;
}) {
  const queryClient = useQueryClient();
  const deleted = useDeletedBranches(repoPath, open);
  const rows = deleted.data ?? [];
  const tipStates = useDeletedTipStates(
    repoPath,
    rows.map((e) => e.tip),
    open,
  );
  const branches = useBranches(repoPath);
  const takenNames = rows
    .map((e) => e.name)
    .filter((name) => branches.data?.some((b) => b.name === name));
  const nameTips = useDeletedNameTips(repoPath, takenNames, open);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The hold is keyed like the list: every mount and checkout of the
  // repository sees one running press.
  const identity = useRepoIdentity(repoPath).data;
  const pathKey = normPath(repoPath);
  const flightKey = identity ?? pathKey;
  // A press claimed under the path before the identity resolved keeps holding
  // once it resolves.
  const inFlight =
    useDeletedBranchFlights(
      (s) => s.flights.get(flightKey) ?? s.flights.get(pathKey),
    ) ?? null;
  // Written in the commit, so a settle right after a switch reads the new key.
  // The path rides beside it: the key turning from path to identity is the
  // same list.
  const liveRef = useRef({ key: flightKey, path: pathKey });
  useLayoutEffect(() => {
    liveRef.current = { key: flightKey, path: pathKey };
  }, [flightKey, pathKey]);
  const caption = useId();

  const selected = rows.find((e) => e.id === selectedId) ?? rows[0] ?? null;

  // "pruned" only from a confirmed read; a pending, unknown or unloaded answer
  // stays restorable and the press decides. A taken name clears only on a tip
  // read that answered with the recorded commit, turns pressable on a failed
  // read (the press checks again), and otherwise stays held.
  const rowState = (entry: DeletedBranchEntry): RowState => {
    if (tipStates.data?.get(entry.tip) === "pruned") return "pruned";
    if (!branches.data?.some((b) => b.name === entry.name)) return "restorable";
    if (nameTips.isError) return "nameCheckFailed";
    return nameTips.isSuccess &&
      tipInPairs(nameTips.data, entry.name)?.toLowerCase() ===
        entry.tip.toLowerCase()
      ? "alreadyBack"
      : "nameExists";
  };
  // A pruned verdict read from the previous list's answers still renders, but
  // acts only once this list's own read lands.
  const prunedRecheck = (entry: DeletedBranchEntry) =>
    tipStates.isPlaceholderData && rowState(entry) === "pruned";

  async function press(entry: DeletedBranchEntry) {
    // Pinned at the press: the settle acts on this repository whatever is open.
    const repo = repoPath;
    const key = flightKey;
    const path = pathKey;
    const action = prunedRecheck(entry)
      ? null
      : ROW_FOOTER[rowState(entry)].action;
    if (action === null) return;
    const token = claimDeletedBranchFlight(
      key,
      action === "restore" ? "restoring" : "removing",
      path,
    );
    if (token === null) return;
    const at = rows.indexOf(entry);
    const next = rows[at + 1] ?? rows[at - 1] ?? null;
    try {
      let left: boolean;
      if (action === "restore") {
        const outcome = await restoreAndReport(queryClient, repo, entry);
        // A record that couldn't be removed keeps its row listed.
        left = outcome.status === "restored" && !outcome.recordKept;
      } else {
        left = await forgetDeletedBranch(repo, entry.id);
        if (!left) toast.error(removeFailedTitle(entry.name));
      }
      if (left) {
        // A pick made during the wait stands; only the pressed row or the
        // unpicked fallback moves on, and only in the list the press began on.
        const live = liveRef.current;
        if (live.key === key || live.path === path)
          setSelectedId((cur) =>
            cur === null || cur === entry.id ? (next?.id ?? null) : cur,
          );
        // Held until the list re-reads, so the row that left can't be pressed.
        await queryClient.invalidateQueries({ queryKey: DELETED_BRANCHES_KEY });
      }
    } finally {
      releaseDeletedBranchFlight(key, token);
    }
  }

  const onListKeyDown = listKeyboardNav({
    items: rows,
    activeIndex: selected ? rows.indexOf(selected) : -1,
    onActivate: (e) => setSelectedId(e.id),
    rowKey: (e) => e.id,
    rowAttr: "data-deleted-branch",
  });

  const showRetry = deleted.isError && deleted.data === undefined;
  // Rows already on screen stay under a notice when a refresh fails.
  const degraded = deleted.data !== undefined && refreshFailed(deleted);
  const { hostRef, retryRef } = useRetryFocusRescue(showRetry);
  // A restored or removed row, or an arm swap, can unmount the focused node and
  // drop focus to <body>; land it on the section. Change-only, so a mount never
  // takes focus from elsewhere.
  const sectionRef = useRef<HTMLElement | null>(null);
  const frame = `${deleted.data === undefined ? "none" : rows.length}:${selected?.id ?? ""}`;
  const lastFrame = useRef(frame);
  useLayoutEffect(() => {
    if (lastFrame.current === frame) return;
    lastFrame.current = frame;
    if (document.activeElement === document.body)
      sectionRef.current?.focus({ preventScroll: true });
  }, [frame]);

  const body = (() => {
    if (deleted.data === undefined) {
      if (deleted.isError)
        return (
          <div className="flex flex-col items-start gap-1.5 px-3 py-2 text-xs">
            <p>{DELETED_BRANCHES_READ_FAILED}</p>
            <p className="text-muted-foreground">
              {presentError(deleted.error).summary}
            </p>
            <Button
              ref={retryRef}
              variant="outline"
              size="xs"
              onClick={() => void deleted.refetch()}
            >
              Retry
            </Button>
          </div>
        );
      return (
        <ListRowSkeletons
          rows={2}
          lines={2}
          name={DELETED_BRANCHES_LOADING_NAME}
        />
      );
    }
    if (rows.length === 0)
      return (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {DELETED_BRANCHES_EMPTY}
        </p>
      );
    return null;
  })();

  // The label follows the selected row; only the hold follows a running press.
  const footer = selected === null ? null : ROW_FOOTER[rowState(selected)];
  const heldReason = (() => {
    switch (true) {
      case selected === null:
        return null;
      case inFlight !== null:
        return ROW_FOOTER[inFlight.kind].held(selected.name);
      case prunedRecheck(selected):
        return PRUNED_RECHECK_HELD;
      default:
        return ROW_FOOTER[rowState(selected)].held(selected.name);
    }
  })();

  return (
    <section
      ref={(node) => {
        hostRef(node);
        sectionRef.current = node;
      }}
      tabIndex={-1}
      aria-labelledby={caption}
      className="flex shrink-0 flex-col outline-none"
    >
      <h3
        id={caption}
        className="pb-1 text-xs font-medium text-muted-foreground"
      >
        {DELETED_BRANCHES_CAPTION}
      </h3>
      <DegradedListNotice
        noun="deleted branches"
        degraded={degraded}
        onRetry={() => void deleted.refetch()}
      />
      <div className="flex flex-col border">
        {body ?? (
          <>
            {/* A plain scroller: ScrollArea's viewport is size-full, which a
                max-height parent never bounds. */}
            <div className="max-h-44 overflow-y-auto">
              <div onKeyDown={onListKeyDown}>
                {rows.map((entry) => {
                  const isSelected = selected?.id === entry.id;
                  const note = ROW_NOTE[rowState(entry)];
                  return (
                    <button
                      type="button"
                      key={entry.id}
                      data-deleted-branch={entry.id}
                      aria-current={isSelected || undefined}
                      // One tab stop for the list; arrows move between rows.
                      tabIndex={isSelected ? 0 : -1}
                      className={cn(
                        "block w-full border-b px-3 py-2 text-left",
                        isSelected
                          ? "bg-accent text-accent-foreground"
                          : "hover:bg-muted/60",
                      )}
                      onClick={() => setSelectedId(entry.id)}
                    >
                      <p
                        className="truncate font-mono text-xs font-medium"
                        onMouseEnter={clipTitleFromText}
                      >
                        {entry.name}
                      </p>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        {shortTip(entry.tip)}
                        {validEpochMs(entry.deletedAt) && (
                          <>
                            {" · deleted "}
                            <RelativeTime
                              date={new Date(entry.deletedAt).toISOString()}
                            />
                          </>
                        )}
                        {entry.keptLocal && " · Keep local"}
                      </p>
                      {note && (
                        <p className={cn("mt-0.5 text-[11px]", note.className)}>
                          {note.text(entry.name)}
                        </p>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
            {selected !== null && footer !== null && (
              <div className="flex items-center gap-1.5 p-2">
                {inFlight && <Spinner className="size-3" />}
                <span className="flex-1" />
                {/* One mounted button whose label follows the selected row, so
                    focus never moves with it; a held Enter repeats onto the
                    next row and must not act on it. */}
                <DisabledReasonButton
                  size="xs"
                  aria-label={`${footer.label}: ${selected.name}`}
                  disabled={heldReason !== null}
                  reason={heldReason}
                  onKeyDown={ignoreHeldEnter}
                  onClick={() => void press(selected)}
                >
                  {footer.label}
                </DisabledReasonButton>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/** Rescan's hold; worded apart from the visible scanning line. */
const SCAN_RUNNING_HELD = "A scan is already running.";
/** The lost-stash Restore's hold; names no stash, since the write's observer
 *  follows the dialog into another repository. */
const RESTORE_ORPHANED_HELD = "Restoring a stash…";

/** The lost stashes: auto-scans (fsck) for orphaned stashes, lists them,
 *  browses their files/diffs, and restores non-destructively. */
function LostStashesPane({
  repoPath,
  open,
  filterScope,
}: {
  repoPath: string;
  open: boolean;
  filterScope: StashFilterScope;
}) {
  // Auto-scan whenever this view is shown; `enabled` gates the slow fsck so it
  // never runs on the Stashes view.
  const orphaned = useOrphanedStashes(repoPath, open);
  const status = useRepoStatus(repoPath);
  const restore = useRestoreOrphaned(repoPath);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);

  const list = orphaned.data ?? [];
  const effectiveSha =
    selectedSha && list.some((s) => s.sha === selectedSha)
      ? selectedSha
      : (list[0]?.sha ?? null);

  const onError = (e: unknown) => toastError(e);
  // A dirty tree means restoring can conflict — confirm first. Until status has
  // loaded, assume dirty so the confirm is never skipped by a first-paint race.
  const dirty = status.data ? status.data.entries.length > 0 : true;

  // Awaited: a view swap or a dialog close unmounts this mid-restore, and
  // per-call mutation callbacks don't survive that — the outcome would be lost.
  async function restoreSha(sha: string) {
    // Restore applies the commit, so it can conflict like any reapply.
    useStashReapplyMarker.getState().clearFor(repoPath);
    try {
      await restore.mutateAsync(sha);
      toast.success("Restored to working tree");
    } catch (e) {
      onError(e);
    }
  }

  function onRestoreClick(sha: string) {
    if (dirty) {
      setConfirmRestore(sha);
    } else {
      void restoreSha(sha);
    }
  }

  // Arrow keys walk the recoverable list, mirroring the app's other lists.
  const onListKeyDown = listKeyboardNav({
    items: list,
    activeIndex: list.findIndex((s) => s.sha === effectiveSha),
    onActivate: (o) => setSelectedSha(o.sha),
    rowKey: (o) => o.sha,
    rowAttr: "data-orphaned",
  });

  const scanning = orphaned.isPending || orphaned.isFetching;
  // Scanning and empty share one box, so Rescan stays mounted through its scan.
  const arm: "box" | "list" = scanning || list.length === 0 ? "box" : "list";
  const selectedMessage = list.find((s) => s.sha === effectiveSha)?.message;

  // A swap unmounts the focused control and drops focus to <body>: land it on
  // the selected row (box -> list) or Rescan (list -> box), the wrapper only
  // when that is missing. Change-only, so a mount never takes focus.
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const rescanRef = useRef<HTMLButtonElement | null>(null);
  const lastArm = useRef(arm);
  const landSwapFocus = useEffectEvent((to: "box" | "list") => {
    const wrapper = wrapperRef.current;
    const active = document.activeElement;
    if (active !== document.body && active !== wrapper) return;
    let target: HTMLElement | null | undefined = rescanRef.current;
    if (to === "list")
      target =
        effectiveSha === null
          ? null
          : wrapper?.querySelector<HTMLElement>(
              `[data-orphaned="${CSS.escape(effectiveSha)}"]`,
            );
    (target?.isConnected ? target : wrapper)?.focus({ preventScroll: true });
    // The list remounts scrolled to the top, so a landed row brings itself
    // into view the way the arrow keys do.
    if (to === "list" && target?.isConnected)
      target.scrollIntoView({ block: "nearest" });
  });
  useLayoutEffect(() => {
    if (lastArm.current === arm) return;
    lastArm.current = arm;
    landSwapFocus(arm);
  }, [arm]);

  return (
    <div
      ref={wrapperRef}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      <StashFilesFilterFrame
        repoPath={repoPath}
        sha={effectiveSha}
        filterScope={filterScope}
        blank={arm === "box"}
      >
        {(files) =>
          arm === "box" ? (
            <div className="flex flex-col items-start gap-1.5 border px-3 py-2 text-xs">
              <p className="flex items-center gap-2 text-muted-foreground">
                {scanning ? (
                  <>
                    <Spinner className="size-4" />
                    Scanning for lost stashes…
                  </>
                ) : (
                  "No lost stashes found."
                )}
              </p>
              <DisabledReasonButton
                ref={rescanRef}
                variant="outline"
                size="xs"
                disabled={scanning}
                reason={scanning ? SCAN_RUNNING_HELD : null}
                onKeyDown={ignoreHeldEnter}
                onClick={() => void orphaned.refetch()}
              >
                Rescan
              </DisabledReasonButton>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 border">
              <aside className="flex w-56 shrink-0 flex-col border-r">
                <ScrollArea className="min-h-0 flex-1">
                  <div onKeyDown={onListKeyDown}>
                    {list.map((o) => (
                      <button
                        type="button"
                        key={o.sha}
                        data-orphaned={o.sha}
                        aria-current={effectiveSha === o.sha || undefined}
                        className={cn(
                          "block w-full border-b px-3 py-2 text-left",
                          effectiveSha === o.sha
                            ? "bg-accent text-accent-foreground"
                            : "hover:bg-muted/60",
                        )}
                        onClick={() => setSelectedSha(o.sha)}
                      >
                        <p className="truncate text-xs font-medium">
                          {o.message}
                        </p>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          <RelativeTime date={o.date} /> · {o.fileCount} file
                          {o.fileCount === 1 ? "" : "s"}
                        </p>
                      </button>
                    ))}
                  </div>
                </ScrollArea>
                {effectiveSha !== null && (
                  <div className="flex items-center gap-1.5 border-t p-2">
                    {restore.isPending && <Spinner className="size-3" />}
                    <span className="flex-1" />
                    <DisabledReasonButton
                      size="xs"
                      aria-label={`Restore to working tree: ${selectedMessage ?? ""}`}
                      disabled={restore.isPending}
                      reason={RESTORE_ORPHANED_HELD}
                      onKeyDown={ignoreHeldEnter}
                      onClick={() => onRestoreClick(effectiveSha)}
                    >
                      Restore to working tree
                    </DisabledReasonButton>
                  </div>
                )}
              </aside>
              {effectiveSha !== null ? (
                <StashFiles
                  key={effectiveSha}
                  repoPath={repoPath}
                  source={{ kind: "orphaned", sha: effectiveSha }}
                  {...files}
                />
              ) : null}

              <ConfirmDialog
                open={confirmRestore !== null}
                onCancel={() => setConfirmRestore(null)}
                title="Restore over your changes?"
                body="You have uncommitted changes — restoring may conflict. Continue?"
                confirmLabel="Restore"
                pending={restore.isPending}
                onConfirm={() => {
                  if (confirmRestore === null) return;
                  const sha = confirmRestore;
                  setConfirmRestore(null);
                  void restoreSha(sha);
                }}
              />
            </div>
          )
        }
      </StashFilesFilterFrame>
    </div>
  );
}

type StashFilterScope = { scope: string; claimFocusFilter: boolean };

/** One dialog instance's filter scope over a stash surface. */
function stashFilterScope(
  surface: Extract<FileFilterSurface, "stash" | "stash-recoverable">,
  id: string,
): StashFilterScope {
  const base = FILE_FILTER_SURFACES[surface];
  return {
    scope: `${base.scope}:${id}`,
    claimFocusFilter: base.claimFocusFilter,
  };
}

/** Removes these scopes' texts and folds from their stores; a no-op when none
 *  is stored. */
function clearStashFilters(scopes: readonly string[]) {
  clearFileTreeScopes(scopes);
  const { texts } = useFileFilterStore.getState();
  if (!scopes.some((scope) => Object.hasOwn(texts, scope))) return;
  useFileFilterStore.setState({
    texts: Object.fromEntries(
      Object.entries(texts).filter(([scope]) => !scopes.includes(scope)),
    ),
  });
}

/** What a stash view hands its keyed `StashFiles`. */
type StashFilesFilter = {
  filter: FileListFilter<StashFile>;
  onSelectPath: (path: string) => void;
};

/** A stash view's filter over the selected stash's files, and its one status.
 *  It wraps every arm of the view, so a stash switch, a rescan or an emptied
 *  list updates the mounted live region instead of mounting one that already
 *  holds text; the keyed rows and diff below it remount per stash. */
function StashFilesFilterFrame({
  repoPath,
  sha,
  filterScope,
  blank,
  children,
}: {
  repoPath: string;
  /** The selected stash; null while none is (an empty list included). */
  sha: string | null;
  /** Required: each view keeps its own filter text, and a default would let a
   *  new mount silently share another view's. */
  filterScope: StashFilterScope;
  /** The view shows no file rail for a reason of its own (a scan's box). */
  blank: boolean;
  children: (files: StashFilesFilter) => ReactNode;
}) {
  const files = useOrphanedStashFiles(repoPath, sha);
  // The user's pick while it is listed, else on a settled list the first match
  // under a filter or, with no filter text, the first file the tree's kept
  // folds leave showing, else the first file.
  // The pick belongs to one stash, so it resets in the render that switches;
  // the text persists in its store.
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [pickedIn, setPickedIn] = useState(sha);
  if (pickedIn !== sha) {
    setPickedIn(sha);
    setSelectedPath(null);
  }
  // Another stash's rows never reach the filter: their first path would open
  // as this stash's file, and its diff would be read under this stash's sha.
  const orderedFiles = useFileListOrder(
    files.isPlaceholderData ? [] : (files.data ?? []),
  );
  const foldHidden = useFoldHidden("stash", filterScope.scope, sha ?? "");
  const filter = useFileListFilter({
    ...filterScope,
    files: orderedFiles,
    settled: files.data !== undefined && !files.isPlaceholderData,
    picked: selectedPath,
    onPick: setSelectedPath,
    defaultHidden: foldHidden,
  });
  const pane = resolveDetailPane({
    pending: files.isPending,
    error: files.isError,
    hasData: files.data !== undefined,
    paused: files.isPaused,
    fetching: files.isFetching,
  });
  // Blank wherever no file rail shows: no stash, the view's own box, the
  // files read's error arm.
  return (
    <>
      <DetailRailFilterStatus
        filter={filter.rail}
        blank={blank || sha === null || pane === "error"}
      />
      {children({ filter, onSelectPath: setSelectedPath })}
    </>
  );
}

/** File list + selected file diff for one stash (live or orphaned), both read
 *  by the stash commit's sha; the `^1`/`^3` structure is identical. */
function StashFiles({
  repoPath,
  source,
  filter,
  onSelectPath,
}: {
  repoPath: string;
  source: FileSource;
  /** The view's filter over this stash's files (`StashFilesFilterFrame`). */
  filter: FileListFilter<StashFile>;
  onSelectPath: (path: string) => void;
}) {
  // The commit-ish the file lives under.
  const base = source.sha;

  const files = useOrphanedStashFiles(repoPath, base);
  const effectivePath = filter.openPath;
  const tree = useFileListTree({
    filter,
    kind: "stash",
    entity: base,
    onPick: onSelectPath,
  });
  // Diff off a deferred path so rapid file arrowing only fetches the landed-on
  // file; the highlight stays on effectivePath.
  const deferredPath = useDeferredValue(effectivePath);
  // The file's diff swaps through the pane's two-slot hold. Its entity is the
  // stash's sha, so a drop or pop elsewhere in the stack never re-targets it.
  const diffTarget = deferredPath
    ? keyedPaneView(repoPath, base, deferredPath, deferredPath)
    : placeholderPaneView(base);
  const diffSlots = useFileSlots(diffTarget);

  // A failed refresh keeps the loaded file list under a notice; only a read with
  // nothing loaded replaces it.
  const pane = resolveDetailPane({
    pending: files.isPending,
    error: files.isError,
    hasData: files.data !== undefined,
    paused: files.isPaused,
    fetching: files.isFetching,
  });
  const failed = refreshFailed(files);
  // Retry resets the read to pending, swapping the error arm for the empty
  // pending arm; every arm renders in the same column, so focus lands there.
  const { hostRef, retryRef } = useRetryFocusRescue(
    pane === "error" && files.isError,
  );
  // Degraded content is the same arm, so a failed or recovered refresh never
  // moves focus.
  const arm = pane === "content-degraded" ? "content" : pane;
  // An arm swap or record switch that unmounts the focused node would drop
  // focus to <body>; land it on the host. Change-only, so a mount never takes
  // focus from elsewhere.
  const focusHost = useRef<HTMLDivElement | null>(null);
  const viewFrame = `${arm}:${source.kind}:${base}`;
  const lastViewFrame = useRef(viewFrame);
  useLayoutEffect(() => {
    if (lastViewFrame.current === viewFrame) return;
    lastViewFrame.current = viewFrame;
    if (document.activeElement === document.body)
      focusHost.current?.focus({ preventScroll: true });
  }, [viewFrame]);
  const shell = (content: ReactNode) => (
    <div
      ref={(node) => {
        hostRef(node);
        focusHost.current = node;
      }}
      tabIndex={-1}
      className="flex min-w-0 flex-1 flex-col outline-none"
    >
      <DegradedListNotice
        noun="this stash"
        degraded={pane === "content-degraded"}
        message={detailNoticeMessage({
          noun: "stash",
          isError: failed,
          stale: files.isPlaceholderData,
        })}
        onRetry={failed ? () => void files.refetch() : undefined}
        className="shrink-0 border-b px-3 py-1.5"
      />
      <div className="flex min-h-0 flex-1">{content}</div>
    </div>
  );

  // The read is local, so it never parks offline: that arm loads too.
  if (pane === "skeleton" || pane === "offline") {
    return shell(null);
  }
  if (pane === "error" || !files.data) {
    return shell(
      <div className="flex-1">
        <DiffPlaceholder
          message="Could not load this stash"
          action={
            files.isError ? (
              <div className="flex flex-col items-center gap-2">
                <p className="max-w-md text-center text-xs">
                  {presentError(files.error).summary}
                </p>
                <Button
                  ref={retryRef}
                  variant="outline"
                  size="sm"
                  className="cursor-pointer"
                  onClick={() => void files.refetch()}
                >
                  Retry
                </Button>
              </div>
            ) : undefined
          }
        />
      </div>,
    );
  }

  const fileList = files.data;
  // Arrow keys walk the file list (and, in tree mode, fold its folders).
  const onFilesKeyDown = tree.onKeyDown;

  return shell(
    <DetailRailRow>
      <DetailRail ariaLabel="Changed files" filter={tree.rail}>
        {/* overflow-hidden contains the list's natural height (vendored Root
            is `relative`-only) so a long file list can't leak a window scrollbar. */}
        <ScrollArea className="min-h-0 flex-1 overflow-hidden">
          <div onKeyDown={onFilesKeyDown}>
            <FileTreeRows
              tree={tree}
              renderFile={(file, slot) => (
                <button
                  type="button"
                  data-path={file.path}
                  aria-current={effectivePath === file.path || undefined}
                  className={cn(
                    "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs",
                    effectivePath === file.path
                      ? "bg-accent text-accent-foreground"
                      : "hover:bg-muted/60",
                  )}
                  style={slot.style}
                  onClick={() => onSelectPath(file.path)}
                >
                  <FileRowPath
                    path={file.path}
                    tree={slot.tree}
                    className="flex-1 font-mono"
                  />
                  <DiffStat
                    added={file.added}
                    deleted={file.deleted}
                    isBinary={file.isBinary}
                    binaryKind={file.binaryKind}
                  />
                </button>
              )}
            />
          </div>
        </ScrollArea>
      </DetailRail>
      <main className="min-w-0 flex-1">
        <FileSlots
          slots={diffSlots}
          target={diffTarget}
          busy={diffSlots.holding || diffSlots.read.loading}
        >
          {(view) =>
            view.kind === "file" ? (
              <StashFileDiffSlot
                repoPath={repoPath}
                base={base}
                path={view.file}
                untracked={
                  fileList.find((f) => f.path === view.file)?.untracked
                }
                reportRead={diffSlots.reportRead}
              />
            ) : (
              <DiffPlaceholder message="This stash has no files" />
            )
          }
        </FileSlots>
      </main>
    </DetailRailRow>,
  );
}

/** One stashed file's diff in the pane's slot, on its own read. */
function StashFileDiffSlot({
  repoPath,
  base,
  path,
  untracked,
  reportRead,
}: {
  repoPath: string;
  /** The stash commit's sha: the diff reads by it, and the revs hang off it. */
  base: string;
  path: string;
  /** The file list's flag for this path; absent while the list lacks it. */
  untracked: boolean | undefined;
  reportRead: (read: SlotRead) => void;
}) {
  const diff = useOrphanedStashFileDiff(repoPath, base, path);
  useSlotRead(reportRead, diff);
  // Image/SVG previews need the file's content on each side. Tracked changes
  // read from the stash commit; untracked files from its ^3 parent.
  const imageRevs: ImageRevs | undefined =
    untracked === undefined
      ? undefined
      : { old: `${base}^1`, new: untracked ? `${base}^3` : base };
  return (
    <DiffSurface
      filePath={path}
      diff={diff}
      repoPath={repoPath}
      imageRevs={imageRevs}
      // Stash revs already match the diff's sides (^1↔stash, ^1↔^3 for
      // untracked), so reuse them for whole-file highlight context.
      contentRevs={
        imageRevs ? { oldRev: imageRevs.old, newRev: imageRevs.new } : undefined
      }
    />
  );
}
