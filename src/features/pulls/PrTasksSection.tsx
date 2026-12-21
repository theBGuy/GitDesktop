import {
  ChatCircleIcon,
  CheckSquareIcon,
  CheckSquareOffsetIcon,
  DotsThreeIcon,
  PlusIcon,
  SquareIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  ignoreHeldEnter,
  NEW_FORM_SWAP_KEY,
  rowFormSwapKey,
  type SwapFocusRef,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { DegradedListNotice } from "@/features/conversations/ConversationListPanel";
import { DeleteCommentDialog } from "@/features/conversations/DeleteCommentDialog";
import { sectionReadNotice } from "@/features/conversations/remote-section-state";
import { useCloseSettled } from "@/features/repository/publish-confirm";
import {
  prTasksKey,
  useCreatePrTask,
  useDeletePrTask,
  useEditPrTask,
  usePrTasks,
  useSetPrTaskState,
} from "@/lib/git/queries";
import type { PrTask } from "@/lib/git/types";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import {
  ACT_PENDING_REASON,
  pendingItemReason,
  pendingWriteReason,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";

/** The edit prompt's body while it is certainly true: no save of the open edit
 *  has failed (a failed save may still have landed). */
const TASK_KEEPS_TEXT = "The task keeps its current text.";

/** Count of unresolved tasks — shared by the section and the header chip. */
function unresolved(tasks: PrTask[]): number {
  return tasks.filter((t) => t.state !== "RESOLVED").length;
}

/**
 * Scroll to (or open) the PR comment a task is attached to. Prefers the in-DOM
 * comment mount (`[data-comment-id]`, annotated by PrActivityFeed on the comment
 * Threads); falls back to the task's web URL when the comment isn't rendered.
 */
function viewComment(commentId: string, url: string) {
  const el = document.querySelector<HTMLElement>(
    `[data-comment-id~="${CSS.escape(commentId)}"]`,
  );
  if (el) {
    // behavior:"auto" — the app's other list scrolls (listKeyboardNav,
    // CommandPalette) all use the instant default rather than smooth, which
    // also respects a reduced-motion preference by never animating.
    el.scrollIntoView({ block: "nearest", behavior: "auto" });
    return;
  }
  if (url) void openExternalUrl(url);
}

/** One task row: checkbox affordance + text + (editable) a view-comment button
 *  and an always-visible kebab menu. Resolved state is carried by the checkbox
 *  glyph AND the strikethrough, never color alone. */
function TaskRow({
  task,
  editable,
  editHeld,
  swapFocusRef,
  onToggle,
  onStartEdit,
  onDelete,
  onFocus,
}: {
  task: PrTask;
  editable: boolean;
  /** Why "Edit…" is held (another edit is saving), carried in its label; null
   *  while it is free. */
  editHeld: string | null;
  /** The swap this row shares with its own edit row, so focus lands here when
   *  that editor closes holding it. */
  swapFocusRef: SwapFocusRef;
  onToggle: () => void;
  /** Gets the menu's close wait, for a prompt that must ask after it. */
  onStartEdit: (waitClosed: () => Promise<void>) => void;
  onDelete: () => void;
  onFocus: () => void;
}) {
  const resolved = task.state === "RESOLVED";
  const CheckIcon = resolved ? CheckSquareIcon : SquareIcon;
  const label = `${task.text} — ${resolved ? "resolved" : "unresolved"}`;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuClose = useCloseSettled(menuOpen);

  return (
    <div
      ref={swapFocusRef}
      data-row={task.id}
      // A checkbox row that also hosts its own action buttons (view-comment,
      // kebab) can't be a native <input>; role="checkbox" + aria-checked is the
      // standard ARIA composite here.
      role="checkbox"
      aria-checked={resolved}
      aria-disabled={!editable}
      aria-label={label}
      tabIndex={0}
      onFocus={onFocus}
      onClick={editable ? onToggle : undefined}
      onKeyDown={(e) => {
        // Keys from the nested action buttons pass through untouched, or the
        // preventDefault below would cancel their native Enter/Space activation.
        if (e.target !== e.currentTarget) return;
        if (hasChordModifier(e)) return;
        if (!editable) return;
        // A held Enter is the one that closed this task's editor and landed
        // focus here; it must not also toggle the task.
        if (e.key === "Enter" && e.repeat) return;
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          onToggle();
        }
      }}
      className={cn(
        "group flex items-center gap-1.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring/50",
        editable && "cursor-pointer",
      )}
    >
      <CheckIcon
        className={cn(
          "size-4 shrink-0",
          resolved ? "text-primary" : "text-muted-foreground",
        )}
        aria-hidden
      />
      <span
        className={cn(
          "min-w-0 flex-1 whitespace-pre-wrap break-words",
          resolved && "text-muted-foreground line-through",
        )}
      >
        {task.text}
      </span>
      {task.commentId !== null && (
        <Button
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-label="View the comment this task is on"
          title="View the comment this task is on"
          onClick={(e) => {
            e.stopPropagation();
            viewComment(task.commentId as string, task.url);
          }}
        >
          <ChatCircleIcon />
        </Button>
      )}
      {editable && (
        <DropdownMenu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onOpenChangeComplete={menuClose.onOpenChangeComplete}
        >
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Task actions for “${task.text}”`}
                className="shrink-0 text-muted-foreground hover:text-foreground data-popup-open:text-foreground"
                onClick={(e) => e.stopPropagation()}
              />
            }
          >
            <DotsThreeIcon className="size-4" weight="bold" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-36">
            {/* The menu is portaled, but React events bubble through the React
                tree — so a bare item click would reach the row's onClick and
                fire the resolve toggle. stopPropagation keeps Edit/Delete from
                toggling the task. */}
            <DropdownMenuItem
              className={MENU_HELD_ROW_CLASS}
              disabled={editHeld !== null}
              onClick={(e) => {
                e.stopPropagation();
                if (editHeld !== null) return;
                onStartEdit(menuClose.waitClosed);
              }}
            >
              Edit…{editHeld !== null && ` (${editHeld})`}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
            >
              Delete…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

/** Inline single-line editor (add + edit share it): Enter submits, Escape
 *  cancels, whitespace-only disables the submit. Fully controlled — the parent
 *  owns `value`, so clearing after a create is a plain `setValue("")` (never a
 *  remount-toggle, which React 19 batches into a no-op). While its own send
 *  runs (`pending`) the field is read-only and Cancel and Escape hold; the
 *  parent decides what the settle does with the row. */
function TaskInput({
  value,
  onChange,
  placeholder,
  submitLabel,
  pending,
  pendingReason,
  swapFocusRef,
  onSubmit,
  onCancel,
}: {
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  submitLabel: string;
  pending: boolean;
  /** Why Cancel holds while `pending`. */
  pendingReason: string;
  /** The swap this row shares with the control that opened it. */
  swapFocusRef: SwapFocusRef;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const canSubmit = value.trim().length > 0 && !pending;
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div ref={swapFocusRef} className="flex items-center gap-1.5">
      <Input
        ref={inputRef}
        autoFocus
        value={value}
        placeholder={placeholder}
        readOnly={pending}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            // A held Enter's repeats (one from Add or Save lands here) never
            // send: after a failed send they would send again.
            if (!e.repeat && canSubmit) onSubmit(value.trim());
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            // A held key's repeat, or a press during the send, closes nothing.
            if (e.repeat || pending) return;
            onCancel();
          }
        }}
        className="min-w-0 flex-1"
      />
      {/* Held focusable with its reason through the send; native-disabled only
          for empty text. A press hands focus to the field first: a successful
          add clears the text, which disables this button, and the field is
          where the next task is typed. */}
      <DisabledReasonButton
        size="xs"
        disabled={!canSubmit}
        reason={pending ? pendingReason : null}
        onClick={() => {
          if (!canSubmit) return;
          inputRef.current?.focus();
          onSubmit(value.trim());
        }}
      >
        {submitLabel}
      </DisabledReasonButton>
      <DisabledReasonButton
        variant="ghost"
        size="xs"
        disabled={pending}
        reason={pendingReason}
        onClick={onCancel}
      >
        Cancel
      </DisabledReasonButton>
    </div>
  );
}

/**
 * The Bitbucket PR tasks checklist — a conversation-column section between the
 * PR description and the review Threads. Lists tasks with a resolve/unresolve
 * checkbox affordance, a completion progress bar, and (for an open PR) inline
 * add/edit + a per-row kebab (Edit / Delete). The resolve toggle is optimistic
 * (patch the cache, roll back on error); the mutation's own invalidation
 * reconciles. Mounted only for a ready Bitbucket repo (`forgeFeatureReady`).
 */
export function PrTasksSection({
  repoPath,
  number,
  editable,
}: {
  repoPath: string;
  number: number;
  /** Whether the PR is open — a closed/merged PR shows a read-only list. */
  editable: boolean;
}) {
  const queryClient = useQueryClient();
  const tasksQuery = usePrTasks(repoPath, number, { retryOnMount: false });
  const createTask = useCreatePrTask(repoPath);
  const editTask = useEditPrTask(repoPath);
  const setState = useSetPrTaskState(repoPath);
  const deleteTask = useDeletePrTask(repoPath);

  const [adding, setAdding] = useState(false);
  // The add-input's text lives here (controlled), so clearing it after a
  // successful create is a plain setState — remount-toggling `adding` in the
  // same tick is a React 19 no-op and never actually resets the field.
  const [addText, setAddText] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  // The edit-input's text, seeded when a row's Edit is opened (see startEdit).
  const [editText, setEditText] = useState("");
  // The open edit's session: minted by startEdit, dropped by every close. Cancel
  // holds during a save; the session still keeps a settle (or a menu wait)
  // from acting on a newer edit.
  const editSessionRef = useRef<object | null>(null);
  // Set once a save of the open edit failed: its outcome is unknown, so the
  // discard prompt no longer says the task keeps its text. A new edit clears it.
  const [editSaveFailed, setEditSaveFailed] = useState(false);
  // Each send holds its row from the press: the observers' `isPending` lands a
  // notification later. Compare-and-clear tokens, scoped to their PR and task.
  const [addSendFor, setAddSendFor] = useState<{ pr: string } | null>(null);
  const [editSendFor, setEditSendFor] = useState<{
    pr: string;
    taskId: string;
  } | null>(null);
  const editSendForRef = useLatestRef(editSendFor);
  // The action a guarded edit close runs after it closes (another row's Edit);
  // consumed only by the edit guard's close.
  const afterEditClose = useRef<(() => void) | null>(null);
  const editBaseline = useTextBaseline<"text">();
  const swapFocus = useConfirmSwapFocus();
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // The row the arrow-key nav walks from — updated as focus moves between rows.
  const [focusedId, setFocusedId] = useState<string | null>(null);

  // Reset all PR-scoped UI state when the PR changes, or an open add/edit row
  // would submit the prior PR's text to the new one. Only on a real change: an
  // `<Activity>` re-show replays this setup and must keep the user's draft.
  const resetFor = useRef(number);
  useEffect(() => {
    if (resetFor.current === number) return;
    resetFor.current = number;
    setAdding(false);
    setAddText("");
    setEditingId(null);
    editSessionRef.current = null;
    afterEditClose.current = null;
    setEditText("");
    setEditSaveFailed(false);
    setAddSendFor(null);
    setEditSendFor(null);
    setDeletingId(null);
    setFocusedId(null);
  }, [number]);
  // A pull request that stops being open (merged or declined, seen or hidden)
  // closes both editors with their text and the delete confirm, with no prompt,
  // so nothing on the read-only list can send; all stay closed if it turns
  // editable again. Render-time, so a hidden tab's re-show paints none of them.
  const [wasEditable, setWasEditable] = useState(editable);
  if (editable !== wasEditable) {
    setWasEditable(editable);
    if (!editable) {
      setAdding(false);
      setAddText("");
      setEditingId(null);
      setEditText("");
      setDeletingId(null);
    }
  }
  const prKey = `${repoPath}#${number}`;
  const prKeyRef = useLatestRef(prKey);
  const editableRef = useLatestRef(editable);

  function startEdit(task: PrTask) {
    editSessionRef.current = {};
    // The seed, never the live text a refetch can change.
    editBaseline.mark({ text: task.text });
    setEditSaveFailed(false);
    setEditText(task.text);
    setEditingId(task.id);
  }

  function closeEdit() {
    editSessionRef.current = null;
    afterEditClose.current = null;
    setEditingId(null);
  }

  const addSending = createTask.isPending || addSendFor?.pr === prKey;
  const editSending =
    editTask.isPending ||
    (editSendFor !== null &&
      editSendFor.pr === prKey &&
      editSendFor.taskId === editingId);
  // An editor whose task left the list renders nothing, so it never asks.
  const editShowing =
    editingId !== null &&
    (tasksQuery.data ?? []).some((t) => t.id === editingId);
  const addGuard = useDiscardGuard({
    open: adding,
    isDirty: () => addText.trim() !== "",
    prompt: { kind: "draft" },
    onOpenChange: (next) => {
      if (!next) setAdding(false);
    },
  });
  const editGuard = useDiscardGuard({
    open: editShowing,
    isDirty: () => editBaseline.changed({ text: editText }),
    prompt: { kind: "changes", body: editSaveFailed ? "" : TASK_KEEPS_TEXT },
    onOpenChange: (next) => {
      if (next) return;
      // Read before closeEdit clears it.
      const then = afterEditClose.current;
      closeEdit();
      then?.();
    },
  });

  const onError = (e: unknown) => toastError(e);
  const tasks = tasksQuery.data;

  // Wait for the first load so a PR with no tasks doesn't flash an empty section
  // before it resolves (no slot is reserved). A first load parked offline shows
  // instead: it has no timeout, so hiding it would hide the section until the
  // connection returns with nothing saying why. A section that has already
  // failed stays mounted through its Retry: the refetch resets a no-data read to
  // pending, and unmounting then would drop focus with no wrapper to catch it.
  if (
    !tasks &&
    !tasksQuery.isError &&
    !tasksQuery.isPaused &&
    tasksQuery.errorUpdateCount === 0
  )
    return null;

  const notice = sectionReadNotice({
    noun: "tasks",
    loadFailed: "Couldn't load tasks.",
    rowCount: tasks?.length,
    isError: tasksQuery.isError,
    isPaused: tasksQuery.isPaused,
    isFetching: tasksQuery.isFetching,
  });
  const list = tasks ?? [];
  const total = list.length;
  const resolvedCount = total - unresolved(list);

  // Every continuation in the helpers below rides the awaited promise, never
  // per-call mutate callbacks: an `<Activity>` tab hide tears this observer's
  // subscription down mid-write, and react-query drops per-call callbacks once
  // an observer has no listeners — the rollback, the field clears, and the
  // dialog close would silently never run.

  // Resolve toggle is optimistic: patch the one task's state in the cache, then
  // mutate with rollback on error (mirrors RemotePrView's toggleApproval). The
  // mutation's onSettled invalidation reconciles the real state.
  async function toggle(task: PrTask) {
    const key = prTasksKey(repoPath, number);
    const prev = queryClient.getQueryData<PrTask[]>(key);
    const nextResolved = task.state !== "RESOLVED";
    if (prev) {
      queryClient.setQueryData<PrTask[]>(
        key,
        prev.map((t) =>
          t.id === task.id
            ? { ...t, state: nextResolved ? "RESOLVED" : "UNRESOLVED" }
            : t,
        ),
      );
    }
    try {
      await setState.mutateAsync({
        number,
        taskId: task.id,
        resolved: nextResolved,
      });
    } catch (e) {
      if (prev) queryClient.setQueryData(key, prev);
      onError(e);
    }
  }

  function openAdd() {
    setAddText("");
    setAdding(true);
  }

  // The settles below can land after a switch to another pull request (this
  // section isn't remounted per PR) or after the user moved on, so each clears
  // only what it was fired from: the add field while its PR is on screen and it
  // still holds the submitted text, the edit by its session, the delete id
  // functionally.
  async function submitAdd(text: string) {
    const startedFor = prKey;
    const submittedText = addText;
    const mine = { pr: prKey };
    setAddSendFor(mine);
    try {
      await createTask.mutateAsync({ number, text });
      // Clear the controlled field but keep the row open for rapid entry.
      if (startedFor === prKeyRef.current)
        setAddText((cur) => (cur === submittedText ? "" : cur));
    } catch (e) {
      onError(e);
    } finally {
      setAddSendFor((cur) => (cur === mine ? null : cur));
    }
  }

  async function submitEdit(taskId: string, text: string) {
    const session = editSessionRef.current;
    const mine = { pr: prKey, taskId };
    setEditSendFor(mine);
    try {
      await editTask.mutateAsync({ number, taskId, text });
      if (editSessionRef.current === session) closeEdit();
    } catch (e) {
      if (editSessionRef.current === session) setEditSaveFailed(true);
      onError(e);
    } finally {
      setEditSendFor((cur) => (cur === mine ? null : cur));
    }
  }

  function requestEditClose(then: (() => void) | null) {
    afterEditClose.current = then;
    editGuard.requestClose();
  }

  // "Edit…" over a dirty editor asks only once its menu has closed (the menu's
  // focus return would take the prompt's focus), and the press then counts only
  // for the pull request and edit it was made over, while no save runs. After
  // Discard it opens only while "Edit…" would still be offered.
  function requestStartEdit(task: PrTask, waitClosed: () => Promise<void>) {
    if (editSending) return;
    if (!editShowing || !editBaseline.changed({ text: editText })) {
      startEdit(task);
      return;
    }
    const at = prKey;
    const session = editSessionRef.current;
    void waitClosed().then(() => {
      if (
        !mountedRef.current ||
        prKeyRef.current !== at ||
        editSessionRef.current !== session ||
        editSendForRef.current !== null
      )
        return;
      requestEditClose(() => {
        if (!editableRef.current || editSendForRef.current !== null) return;
        const fresh = queryClient
          .getQueryData<PrTask[]>(prTasksKey(repoPath, number))
          ?.find((t) => t.id === task.id);
        if (fresh) startEdit(fresh);
      });
    });
  }

  async function confirmDelete(taskId: string) {
    try {
      await deleteTask.mutateAsync({ number, taskId });
    } catch (e) {
      onError(e);
    } finally {
      setDeletingId((cur) => (cur === taskId ? null : cur));
    }
  }

  // Arrow keys walk the task rows (the helper moves DOM focus via rowKey);
  // `focusedId` tracks where to walk from, updated as rows gain focus.
  const onKeyDown = listKeyboardNav({
    items: list,
    activeIndex: list.findIndex((t) => t.id === focusedId),
    onActivate: (t) => setFocusedId(t.id),
    rowKey: (t) => t.id,
    rowAttr: "data-row",
    ignoreTextEntry: true,
  });

  return (
    // Focusable but not tabbable: the header's Tasks chip hands focus here when
    // its jump scrolls the chip out of view.
    <div
      id="pr-tasks-section"
      tabIndex={-1}
      className="space-y-2 border-y py-3 outline-none"
    >
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium">Tasks</span>
        {total > 0 && (
          <span className="text-[11px] text-muted-foreground tabular-nums">
            {resolvedCount}/{total}
          </span>
        )}
        <span className="flex-1" />
        {/* The add input lives with the loaded rows, so an unloaded list offers
            no Add: its notice already says why the section is empty. */}
        {editable && !adding && tasks !== undefined && (
          <Button
            ref={swapFocus(NEW_FORM_SWAP_KEY)}
            variant="ghost"
            size="xs"
            aria-label="Add a task"
            onKeyDown={ignoreHeldEnter}
            onClick={openAdd}
          >
            <PlusIcon data-icon="inline-start" />
            Add task
          </Button>
        )}
      </div>

      {total > 0 && (
        <div className="h-1 w-full bg-muted" aria-hidden>
          <div
            className="h-full bg-primary transition-[width]"
            style={{ width: `${(resolvedCount / total) * 100}%` }}
          />
        </div>
      )}

      <DegradedListNotice
        noun="tasks"
        degraded={notice !== null}
        message={notice?.message}
        retryLabel={notice?.retryLabel}
        onRetry={notice?.retry ? () => void tasksQuery.refetch() : undefined}
        className="px-0 pb-0"
      />

      {tasks && (
        <div className="space-y-1.5" onKeyDown={onKeyDown}>
          {list.map((task) =>
            editingId === task.id ? (
              <TaskInput
                key={task.id}
                value={editText}
                onChange={setEditText}
                placeholder="Task text…"
                submitLabel="Save"
                pending={editSending}
                pendingReason={pendingWriteReason(
                  editTask.isPaused,
                  ACT_PENDING_REASON,
                )}
                swapFocusRef={swapFocus(rowFormSwapKey("edit", task.id))}
                onSubmit={(text) => void submitEdit(task.id, text)}
                onCancel={() => requestEditClose(null)}
              />
            ) : (
              <TaskRow
                key={task.id}
                task={task}
                editable={editable}
                editHeld={
                  editSending
                    ? pendingItemReason(editTask.isPaused, "saving…")
                    : null
                }
                swapFocusRef={swapFocus(rowFormSwapKey("edit", task.id))}
                onToggle={() => void toggle(task)}
                onStartEdit={(waitClosed) => requestStartEdit(task, waitClosed)}
                onDelete={() => setDeletingId(task.id)}
                onFocus={() => setFocusedId(task.id)}
              />
            ),
          )}

          {total === 0 && !adding && (
            <p className="text-[11px] text-muted-foreground">
              {editable
                ? "No tasks yet — use Add task to keep a checklist of follow-ups to resolve before merging."
                : "No tasks."}
            </p>
          )}

          {adding && (
            <TaskInput
              value={addText}
              onChange={setAddText}
              placeholder="Add a task…"
              submitLabel="Add"
              pending={addSending}
              pendingReason={pendingWriteReason(
                createTask.isPaused,
                ACT_PENDING_REASON,
              )}
              swapFocusRef={swapFocus(NEW_FORM_SWAP_KEY)}
              onSubmit={(text) => void submitAdd(text)}
              onCancel={addGuard.requestClose}
            />
          )}
        </div>
      )}

      <DeleteCommentDialog
        commentId={deletingId}
        onClose={() => setDeletingId(null)}
        pending={deleteTask.isPending}
        reason={pendingWriteReason(deleteTask.isPaused, "Deleting a task…")}
        title="Delete task?"
        description="This permanently deletes the task on Bitbucket. This cannot be undone."
        onConfirm={(taskId) => void confirmDelete(taskId)}
      />
    </div>
  );
}

/**
 * The PR-header chip: "{n} open task{s}", shown when there are unresolved
 * tasks. Clicking runs `onView` (the parent switches to the conversation
 * section and scrolls the tasks section into view). Reads the same
 * `usePrTasks` query as the section — the cache dedupes.
 */
export function PrTasksChip({
  repoPath,
  number,
  onView,
}: {
  repoPath: string;
  number: number;
  onView: () => void;
}) {
  const tasksQuery = usePrTasks(repoPath, number);
  const count = unresolved(tasksQuery.data ?? []);
  if (count === 0) return null;

  const noun = count === 1 ? "open task" : "open tasks";
  return (
    <button
      type="button"
      onClick={onView}
      aria-label={`${count} ${noun} — view`}
      className="flex cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
    >
      <CheckSquareOffsetIcon className="size-3.5 shrink-0" aria-hidden />
      {count} {noun}
    </button>
  );
}
