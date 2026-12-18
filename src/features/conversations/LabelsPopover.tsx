import { TagIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MetaValueCell } from "@/components/meta-field-cells";
import { Spinner } from "@/components/ui/spinner";
import { PICKER_APPLY_NOTE } from "@/components/user-picker-model";
import {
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
import { LABEL_CREATE_NEEDS_WRITE, labelForgeRule } from "./label-picker-model";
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

  function toggleDraft(name: string, on: boolean) {
    setDraft((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  }

  function handleOpenChange(o: boolean) {
    if (o) {
      setDraft(new Set(labels.map((l) => l.name)));
      setOpen(true);
      return;
    }
    setOpen(false);
    const applied = new Set(labels.map((l) => l.name));
    const idByName = new Map(
      (repoLabels.data ?? []).map((l) => [l.name, l.id]),
    );
    const ids = (names: string[]) =>
      names.map((n) => idByName.get(n)).filter((id): id is string => !!id);
    const addNames = [...draft].filter((n) => !applied.has(n));
    const removeNames = [...applied].filter((n) => !draft.has(n));
    // Guard on NAMES, not ids: GitLab labels carry no node id, so an id-based guard
    // would skip every GitLab edit. GitHub keys on the ids derived here; GitLab on
    // the names — the forge command takes whichever pair its provider addresses by.
    if (addNames.length > 0 || removeNames.length > 0) {
      editLabels.mutate({
        // `target` is this popover's surface; it doubles as the reconcile `kind`,
        // which is what picks the wire shape and the caches to invalidate.
        kind: target,
        number,
        labelableId,
        addIds: ids(addNames),
        removeIds: ids(removeNames),
        addNames,
        removeNames,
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
