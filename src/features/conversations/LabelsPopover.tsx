import { TagIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MetaValueCell } from "@/components/meta-field-cells";
import { Spinner } from "@/components/ui/spinner";
import { PICKER_APPLY_NOTE } from "@/components/user-picker-model";
import {
  remoteEpochOf,
  remoteUnchangedSince,
  useEditPrLabels,
  useForgeStatus,
  usePendingLabelEdit,
  useRepoLabels,
  useRepoWriteAccess,
} from "@/lib/git/queries";
import type { RemoteLens, RepoLabel } from "@/lib/git/types";
import {
  pendingWriteReason,
  SAVING_LAST_CHANGE_REASON,
} from "@/lib/offline-writes";
import { LabelPicker } from "./LabelPicker";
import {
  LABEL_CREATE_NEEDS_WRITE,
  LABELS_REMOTE_CHANGED_NOTE,
  labelForgeRule,
  labelIdsToSend,
  labelsNotAddedLine,
  labelsNotRemovedLine,
  removesOfGoneLabels,
} from "./label-picker-model";
import { LabelChip } from "./Thread";

/**
 * Labels editor + chips, shared by the issue, PR and discussion views (labels
 * are a Labelable, so the same `labelableId`-keyed mutation works for all).
 * Edits are drafted while the popover is open and committed as one batched
 * mutation on close — instant checkboxes, one network call.
 */
export function LabelsPopover({
  repoPath,
  enabled,
  number,
  target,
  labelableId,
  labels,
  lens,
  disabledReason,
  cells = false,
}: {
  repoPath: string;
  enabled: boolean;
  /** The issue/MR number — GitLab keys the write on it (GitHub uses `labelableId`). */
  number: number;
  /** Which surface these labels live on — GitLab's endpoint differs (issues vs MRs). */
  target: "issue" | "mr" | "discussion";
  labelableId: string;
  labels: RepoLabel[];
  /** The origin|upstream lens the parent PR/issue surface resolved. */
  lens: RemoteLens;
  /** Set when this picker can't be edited right now — the viewer lacks the access
   *  its action needs, or the surface is still loading the entity. The trigger
   *  stays visible but disabled and this text explains why. Absent = editable. */
  disabledReason?: string;
  /** Emit the trigger and the chips as two SIBLING elements rather than one
   *  inline row, so a caller's label/value grid can place each in its own
   *  column. Default renders the inline row. */
  cells?: boolean;
}) {
  const repoLabels = useRepoLabels(repoPath, enabled, lens);
  const editLabels = useEditPrLabels(repoPath, lens);
  // The cache, not `editLabels`: a remount on this entity would read its own fresh
  // observer as idle while an earlier mount's edit is still saving.
  const labelEdit = usePendingLabelEdit(repoPath, target, number);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Set<string>>(new Set());
  // Read only at close: the rows the picker handed over this open session
  // (their ids address a label the live list lost), the remote epoch at open,
  // and the applied names the draft was seeded from (null once a close has
  // consumed them). The hosts key this popover per item, so a seed never
  // outlives the item it was taken from.
  const handed = useRef(new Map<string, RepoLabel>());
  const openEpoch = useRef(0);
  const seeded = useRef<ReadonlySet<string> | null>(null);
  const queryClient = useQueryClient();
  // Creating a label on GitHub needs write access, held only on the probe's
  // explicit denial. The probe runs while the picker is open under GitHub's
  // rule, sharing the detail views' cache entry; pending or failed, the row
  // stays enabled.
  const rule = labelForgeRule(useForgeStatus(repoPath).data);
  const writeAccess = useRepoWriteAccess(
    repoPath,
    lens,
    open && rule === "github",
  );
  const createDisabledReason =
    rule === "github" && writeAccess.data?.canPush === false
      ? LABEL_CREATE_NEEDS_WRITE
      : undefined;
  // Ranked: the caller's reason outranks a write the viewer started.
  const heldReason = (() => {
    switch (true) {
      case disabledReason !== undefined:
        return disabledReason;
      // No second edit may be drafted while one is in flight: nothing patches
      // the labels optimistically, so a draft opened now would seed from the
      // pre-write labels. The hook's `onSettled` returns its invalidation, so
      // this hold lasts until the invalidated reads have refetched.
      case labelEdit.pending:
        return pendingWriteReason(labelEdit.paused, SAVING_LAST_CHANGE_REASON);
      default:
        return undefined;
    }
  })();

  function toggleDraft(name: string, on: boolean, label: RepoLabel) {
    handed.current.set(name, label);
    setDraft((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  function handleOpenChange(o: boolean) {
    if (o) {
      const applied = new Set(labels.map((l) => l.name));
      seeded.current = applied;
      setDraft(new Set(applied));
      handed.current = new Map();
      openEpoch.current = remoteEpochOf(queryClient, repoPath);
      setOpen(true);
      return;
    }
    setOpen(false);
    const seed = seeded.current;
    seeded.current = null;
    if (seed === null) return;
    // Only what the user toggled since the open goes out, so a label someone
    // else added or removed meanwhile is left alone; a toggle the live labels
    // already show done is dropped.
    const live = new Set(labels.map((l) => l.name));
    const addNames = [...draft].filter((n) => !seed.has(n) && !live.has(n));
    const removeNames = [...seed].filter((n) => !draft.has(n) && live.has(n));
    if (addNames.length === 0 && removeNames.length === 0) return;
    // The draft, its ids and the item number belong to the remote the picker
    // opened on, which a remote write still running at the close may be
    // changing.
    if (!remoteUnchangedSince(queryClient, repoPath, openEpoch.current)) {
      toast.info(LABELS_REMOTE_CHANGED_NOTE);
      return;
    }
    // An empty id counts as none; an id-less add goes out only when the list
    // holds its name, since a name-only add can create a label. Neither an add
    // nor a remove goes out under a held id the list now gives another name.
    const gone =
      rule === "github"
        ? removesOfGoneLabels(removeNames, repoLabels.data)
        : [];
    const idByName = new Map(
      (repoLabels.data ?? []).map((l) => [l.name, l.id]),
    );
    const appliedIds = new Map(labels.map((l) => [l.name, l.id]));
    const fallbackIdOf = (n: string) =>
      handed.current.get(n)?.id || appliedIds.get(n) || "";
    const unlisted = addNames.filter(
      (n) => !idByName.has(n) && !fallbackIdOf(n),
    );
    const adds = labelIdsToSend(
      addNames.filter((n) => !unlisted.includes(n)),
      repoLabels.data,
      fallbackIdOf,
      rule,
    );
    const removes = labelIdsToSend(
      removeNames.filter((n) => !gone.includes(n)),
      repoLabels.data,
      fallbackIdOf,
      rule,
    );
    const notAdded = addNames.filter(
      (n) => unlisted.includes(n) || adds.withheld.includes(n),
    );
    const sentAdds = addNames.filter((n) => !notAdded.includes(n));
    const sentRemoves = removeNames.filter(
      (n) => !gone.includes(n) && !removes.withheld.includes(n),
    );
    if (notAdded.length > 0) toast.info(labelsNotAddedLine(notAdded));
    if (removes.withheld.length > 0)
      toast.info(labelsNotRemovedLine(removes.withheld));
    // Guard on NAMES, not ids: GitLab labels carry no node id, so an id-based guard
    // would skip every GitLab edit. GitHub keys on the ids derived here; GitLab on
    // the names — the forge command takes whichever pair its provider addresses by.
    if (sentAdds.length > 0 || sentRemoves.length > 0) {
      editLabels.mutate({
        // `target` is this popover's surface; it doubles as the reconcile `kind`,
        // which is what picks the wire shape and the caches to invalidate.
        kind: target,
        number,
        labelableId,
        addIds: adds.ids,
        removeIds: removes.ids,
        addNames: sentAdds,
        removeNames: sentRemoves,
        epoch: openEpoch.current,
      });
    }
  }

  // Trigger first, so it never shifts as chips come and go. While open the
  // picker shows the draft; its open-time snapshot reads the applied names,
  // which the draft is seeded from in the same batch.
  const trigger = (
    <LabelPicker
      repoPath={repoPath}
      lens={lens}
      enabled={enabled}
      selected={open ? draft : new Set(labels.map((l) => l.name))}
      onToggle={toggleDraft}
      onOpenChange={handleOpenChange}
      note={PICKER_APPLY_NOTE}
      createDisabledReason={createDisabledReason}
      // A key typed into the closing popup opens it without the trigger, and
      // the draft would seed from the labels the pending edit is changing. The
      // edit is pending in the cache from `mutate` on, and the close's own
      // render reads it, so the hold is set before any later key.
      openHeld={heldReason !== undefined}
      trigger={
        <DisabledReasonButton
          variant="ghost"
          size="xs"
          aria-label="Edit labels"
          disabled={!!heldReason}
          reason={heldReason}
        />
      }
      triggerChildren={
        <>
          {/* size-3 explicitly: the Button's own icon rule skips a sized
              element, and a 16px swap would widen the label column mid-write. */}
          {labelEdit.pending && !labelEdit.paused ? (
            <Spinner className="size-3" data-icon="inline-start" />
          ) : (
            <TagIcon data-icon="inline-start" />
          )}
          Labels
        </>
      }
    />
  );
  const chips = labels.map((label) => (
    <LabelChip key={label.name} label={label} />
  ));

  if (cells) {
    return (
      <>
        {trigger}
        <MetaValueCell label="Labels" empty={labels.length === 0}>
          {chips}
        </MetaValueCell>
      </>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {trigger}
      {chips}
    </div>
  );
}
