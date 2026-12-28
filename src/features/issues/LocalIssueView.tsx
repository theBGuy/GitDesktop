import { Popover } from "@base-ui/react/popover";
import {
  ArchiveIcon,
  ArrowCounterClockwiseIcon,
  DotsThreeIcon,
  GithubLogoIcon,
  GitlabLogoIcon,
  KanbanIcon,
  PencilSimpleIcon,
  TagIcon,
  TrashIcon,
  UploadSimpleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useLayoutEffect, useRef, useState } from "react";
import { keepFocusInView } from "@/components/confirm-swap-focus";
import { DetailTitleRow } from "@/components/detail-title-row";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LoadFailed } from "@/components/load-failed";
import { Markdown } from "@/components/markdown/markdown";
import { usePanelPortalContainer } from "@/components/panel-portal";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  PlanIssueButton,
  SolveIssueButton,
} from "@/features/agent/entry/IssueButtons";
import { CommentComposer } from "@/features/conversations/CommentComposer";
import { ConversationScrollArea } from "@/features/conversations/ConversationScrollArea";
import { DeleteCommentDialog } from "@/features/conversations/DeleteCommentDialog";
import {
  EditTitleBodyDialog,
  useEditTitleBody,
} from "@/features/conversations/EditTitleBodyDialog";
import { LocalComment } from "@/features/conversations/LocalComment";
import { useLocalConversation } from "@/features/conversations/useLocalConversation";
import { useMentionCandidates } from "@/features/conversations/useMentionCandidates";
import { useThreadJumpHotkeys } from "@/features/conversations/useThreadJumpHotkeys";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { useFindScope } from "@/features/find/use-find-scope";
import { copyText } from "@/lib/clipboard";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
  resetDetailColumn,
} from "@/lib/detail-column";
import { focusIsLost } from "@/lib/focus-lost";
import {
  forgeFeatureReady,
  pendingWriteMatching,
  useForgeStatus,
  usePendingRepoWrites,
} from "@/lib/git/queries";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import {
  LOCAL_ISSUE_WRITES_FAMILY,
  useDeleteLocalIssue,
  useLocalIssues,
  useUpdateLocalIssue,
} from "@/lib/issues/queries";
import { useJiraLink, useJiraPermissions } from "@/lib/jira/queries";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { useRepoVisitKey, useRepoVisitReset } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { isUnread } from "@/lib/unread-store";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn } from "@/lib/utils";
import { PromoteLocalIssueDialog } from "./PromoteLocalIssueDialog";

export function LocalIssueView({
  repoPath,
  id,
}: {
  repoPath: string;
  id: string;
}) {
  const issues = useLocalIssues(repoPath);
  const issue = issues.data?.find((i) => i.id === id);
  const update = useUpdateLocalIssue(repoPath);
  const del = useDeleteLocalIssue(repoPath);
  // Every local-issue write in flight, read per issue below: this view outlives an
  // issue switch, and its observers would hold whichever issue is shown next.
  const localWrites = usePendingRepoWrites(LOCAL_ISSUE_WRITES_FAMILY, repoPath);
  const selectIssue = useUiStore((s) => s.selectIssue);
  const selectedIssue = useUiStore((s) => s.selectedIssue);
  const ghStatus = useForgeStatus(repoPath);
  const provider = ghStatus.data?.provider;
  // A local issue's body and comments autolink the forge's references like any
  // other body, and its editors complete them. Local issues have no lens, so
  // the candidate lists come off "origin".
  const mentions = useMentionCandidates({ repoPath, lens: "origin", provider });
  // Two independent publish gates: the forge's static issue-create capability
  // and a live per-user Jira permission probe. The Publish affordance shows when
  // EITHER is available; the dialog itself parameterizes / offers a choice.
  const canPublishForge = forgeFeatureReady(ghStatus.data, "issueCreate");
  const jiraLink = useJiraLink(repoPath).data;
  const jiraPerms = useJiraPermissions(repoPath, jiraLink);
  const canPublishJira = !!jiraLink && (jiraPerms.data?.createIssues ?? false);
  const canPublish = canPublishForge || canPublishJira;
  const {
    comment,
    setComment,
    labelInput,
    setLabelInput,
    deletingCommentId,
    setDeletingCommentId,
    composerRef,
    quoteReply,
    addComment,
    editComment,
    deleteComment,
    setCommentHidden,
    addLabel,
    removeLabel,
  } = useLocalConversation(id, issue, async (mutate) => {
    if (issue) await update.mutateAsync({ id: issue.id, mutate });
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  // Close/Reopen's click-time hold, before the cache notification that feeds
  // `updateHold` lands: the write appends the typed note, so a second press in
  // that window would post it twice. `updateHold` carries the hold across an
  // issue switch; the object token compare-and-clears, so a settle never
  // releases another press's slot.
  const [statusSavingFor, setStatusSavingFor] = useState<{
    repo: string;
    id: string;
  } | null>(null);
  const portalContainer = usePanelPortalContainer();
  const edit = useEditTitleBody({
    onSave: async ({ title, body }) => {
      if (!issue) return;
      await update.mutateAsync({
        id: issue.id,
        mutate: (cur) => ({ ...cur, title, body }),
      });
    },
    item: { key: id, noun: "issue" },
  });
  // A different issue must never inherit this one's half-typed label or open
  // confirm/promote/edit dialogs — a render-time state adjustment, not an effect.
  const [lastId, setLastId] = useState(id);
  if (id !== lastId) {
    setLastId(id);
    setLabelInput("");
    setDeletingCommentId(null);
    setConfirmDelete(false);
    setPromoteOpen(false);
    edit.setOpen(false);
  }
  // Another checkout of the repository shows the same issue id, and would show the dialog.
  useRepoVisitReset(repoPath, () => setPromoteOpen(false));

  const threadActive =
    selectedIssue?.kind === "local" && selectedIssue.id === id && !!issue;
  const jumpRef = useThreadJumpHotkeys(threadActive);
  const visitKey = useRepoVisitKey(repoPath);
  const find = useFindScope({
    scopeKey: `${visitKey}:local-issue:${id}`,
    available: threadActive,
    rowPad: "px-4",
    revealInScrollHost: true,
  });
  // The palette's route to the comment box. Only the view that owns the
  // selection answers — the mounted one lags it through a switch.
  useHotkeyAction(
    "focus-comment",
    () => composerRef.current?.focus(),
    threadActive,
  );

  const actionBarRef = useRef<HTMLDivElement>(null);
  useToastClearance(actionBarRef, issue !== undefined);
  // A newly shown issue opens the column and its thread at the top.
  // Change-only, so a mount or an `<Activity>` show keeps its place; keyed on
  // the repository too, since worktrees share local records and their ids.
  const detailColumnRef = useRef<HTMLDivElement>(null);
  const focusHost = useRef<HTMLDivElement | null>(null);
  const columnIdentity = `${repoPath}\n${id}`;
  const lastColumnId = useRef(columnIdentity);
  useLayoutEffect(() => {
    if (lastColumnId.current === columnIdentity) return;
    lastColumnId.current = columnIdentity;
    jumpRef.current?.showTop();
    resetDetailColumn(detailColumnRef.current);
    keepFocusInView(detailColumnRef.current);
    // Another id remounts the thread, which drops focus held in it.
    if (focusIsLost()) focusHost.current?.focus({ preventScroll: true });
  }, [columnIdentity, jumpRef]);

  if (!issue) {
    // The same element as the loaded view's root, so it catches the focus of a Retry
    // whatever that finds.
    return (
      <div
        tabIndex={-1}
        data-focus-rescue=""
        className="flex h-full flex-col outline-none"
      >
        {isUnread(issues) ? (
          <div className="p-4">
            <LoadFailed
              message="Couldn't load your local issues."
              onRetry={() => void issues.refetch()}
            />
          </div>
        ) : (
          <DiffPlaceholder
            message={
              issues.data === undefined
                ? "Loading…"
                : "This local issue no longer exists"
            }
          />
        )}
      </div>
    );
  }

  const isOpen = issue.status === "open";
  const updateHold = pendingWriteMatching(
    localWrites,
    "update",
    (v: { id: string }) => v.id === issue.id,
  );
  const deleteHold = pendingWriteMatching(
    localWrites,
    "delete",
    (v: string) => v === issue.id,
  );
  const savingStatus =
    statusSavingFor?.repo === repoPath && statusSavingFor.id === issue.id;
  const statusHeld = updateHold !== undefined || savingStatus;
  // A typed note rides Close/Reopen rather than being discarded by them.
  const draftRidesStateChange = !!comment.trim();

  function openEdit() {
    if (!issue) return;
    edit.openEdit({ title: issue.title, body: issue.body });
  }

  /** Close/Reopen, carrying any typed note. The note is appended in the SAME
   *  record mutation as the status flip, so the store can never persist one
   *  without the other; the draft clears only once that write lands. */
  async function setStatus(next: "open" | "closed") {
    // Appending the note makes this non-idempotent, and the mutate callback
    // re-reads the record from disk — so a second click lands after the first
    // note is already stored and would post it twice.
    if (!issue || statusHeld) return;
    const note = comment.trim();
    const mine = { repo: repoPath, id: issue.id };
    setStatusSavingFor(mine);
    try {
      await update.mutateAsync({
        id: issue.id,
        mutate: (cur) => ({
          ...cur,
          comments: note
            ? [
                ...cur.comments,
                {
                  id: crypto.randomUUID(),
                  body: note,
                  createdAt: new Date().toISOString(),
                },
              ]
            : cur.comments,
          status: next,
          closedAt: next === "closed" ? new Date().toISOString() : undefined,
        }),
      });
    } catch (e) {
      // Nothing was written, the note included — say so rather than leave a
      // silent no-op behind a button that promised to post it.
      toastError(e);
      return;
    } finally {
      setStatusSavingFor((cur) => (cur === mine ? null : cur));
    }
    setComment("");
  }

  /** Whether the live UI still shows this issue in THIS repo. A write can settle
   *  after the user has moved on, and its follow-up (closing the confirm,
   *  deselecting) must not land on whatever they moved to. */
  function stillShowing(issueId: string) {
    const { selectedIssue: sel, repoPath: liveRepo } = useUiStore.getState();
    return liveRepo === repoPath && sel?.kind === "local" && sel.id === issueId;
  }

  async function deleteIssue(issueId: string) {
    // A press on a dialog still animating out after a switch to another issue
    // would delete that issue: only an open dialog deletes.
    if (!confirmDelete) return;
    try {
      await del.mutateAsync(issueId);
    } catch (e) {
      toastError(e);
      return;
    }
    if (!stillShowing(issueId)) return;
    setConfirmDelete(false);
    selectIssue(null);
  }

  async function setArchived(issueId: string, archived: boolean) {
    try {
      await update.mutateAsync({
        id: issueId,
        mutate: (cur) => ({ ...cur, archived }),
      });
    } catch (e) {
      // The issue stays selected: nothing was archived.
      toastError(e);
      return;
    }
    if (archived && stillShowing(issueId)) selectIssue(null);
  }

  const forAgent = {
    title: issue.title,
    body: issue.body,
    // The store keeps no name with them.
    comments: issue.comments.map(({ body }) => ({ author: "Comment", body })),
  };
  return (
    <div
      ref={(node) => {
        focusHost.current = node;
        find.paneRef(node);
      }}
      tabIndex={-1}
      data-focus-rescue=""
      className="flex h-full flex-col outline-none"
      onKeyDown={find.onPaneKeyDown}
    >
      <div ref={detailColumnRef} className={DETAIL_SCROLL_CLASS}>
        <header className="space-y-2 border-b px-4 py-3">
          <DetailTitleRow heading={issue.title}>
            <PlanIssueButton {...forAgent} />
            {isOpen && <SolveIssueButton {...forAgent} />}
            {isOpen && (
              <Button
                variant="outline"
                size="xs"
                onClick={openEdit}
                title="Edit the title and description"
              >
                <PencilSimpleIcon data-icon="inline-start" />
                Edit
              </Button>
            )}
            <Badge
              variant={isOpen ? "default" : "secondary"}
              className="capitalize"
            >
              {issue.status}
            </Badge>
            {issue.archived && <Badge variant="secondary">archived</Badge>}
          </DetailTitleRow>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              local · opened <RelativeTime date={issue.createdAt} />
            </span>
          </div>
          {(issue.labels.length > 0 || isOpen) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {/* Trigger first, so it never shifts as chips come and go. */}
              {isOpen && (
                <Popover.Root>
                  <Popover.Trigger
                    render={
                      <Button
                        variant="ghost"
                        size="xs"
                        aria-label="Add label"
                      />
                    }
                  >
                    <TagIcon data-icon="inline-start" />
                    Labels
                  </Popover.Trigger>
                  <Popover.Portal container={portalContainer}>
                    <Popover.Positioner
                      align="start"
                      sideOffset={4}
                      className="isolate z-50"
                    >
                      <Popover.Popup className="w-60 rounded-none bg-popover p-2 text-popover-foreground shadow-md ring-1 ring-foreground/10">
                        <p className="px-1 pb-1.5 text-xs font-medium">
                          Add label
                        </p>
                        <div className="flex gap-2 px-1">
                          <Input
                            value={labelInput}
                            onChange={(e) => setLabelInput(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                addLabel();
                              }
                            }}
                            placeholder="e.g. bug, idea"
                            className="h-7 flex-1"
                            autoComplete="off"
                          />
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!labelInput.trim()}
                            onClick={addLabel}
                          >
                            Add
                          </Button>
                        </div>
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>
              )}
              {issue.labels.map((label) => (
                <span
                  key={label}
                  className="flex items-center gap-1 border px-1.5 py-0.5 text-[11px]"
                >
                  {label}
                  {isOpen && (
                    <button
                      type="button"
                      aria-label={`Remove label ${label}`}
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => removeLabel(label)}
                    >
                      <XIcon className="size-3" />
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
        </header>
        <div className={cn("flex flex-col", DETAIL_BODY_MIN_CLASS)}>
          {find.bar}

          {/* Keyed on the id alone: a remount on a repository switch would drop
              an open comment edit of the same issue. */}
          <ConversationScrollArea key={id} ref={jumpRef} className="flex-1">
            <div ref={find.rootRef} className="space-y-4 p-4">
              <div className="group flex items-start justify-between gap-2 border-b pb-3">
                <div className="min-w-0 flex-1">
                  {issue.body.trim() ? (
                    <Markdown refs={mentions.refs}>{issue.body}</Markdown>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      No description.
                    </p>
                  )}
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Description actions"
                        className="shrink-0 text-muted-foreground hover:text-foreground data-popup-open:text-foreground"
                      />
                    }
                  >
                    <DotsThreeIcon className="size-4" weight="bold" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-44">
                    <DropdownMenuItem onClick={() => quoteReply(issue.body)}>
                      Quote reply
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => copyText(issue.body, "Markdown copied")}
                    >
                      Copy markdown
                    </DropdownMenuItem>
                    {isOpen && (
                      <DropdownMenuItem onClick={openEdit}>
                        Edit
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {issue.comments.map((c) => (
                <LocalComment
                  key={c.id}
                  comment={c}
                  onQuote={() => quoteReply(c.body)}
                  onSaveEdit={(body) => editComment(c.id, body)}
                  onDelete={() => setDeletingCommentId(c.id)}
                  onHide={() => setCommentHidden(c.id, true)}
                  onUnhide={() => setCommentHidden(c.id, false)}
                  mentions={mentions}
                />
              ))}
              {issue.comments.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  No comments yet.
                </p>
              )}
            </div>
          </ConversationScrollArea>
        </div>

        <CommentComposer
          toastClearance
          ref={composerRef}
          ariaLabel="Leave a note"
          placeholder="Leave a note…"
          value={comment}
          onChange={setComment}
          onSubmit={addComment}
          onClear={() => setComment("")}
          submitLabel="Comment"
          mentions={mentions}
        />
      </div>

      <div
        ref={actionBarRef}
        className="flex flex-wrap items-center gap-2 border-t p-3"
      >
        <Button
          variant="outline"
          size="sm"
          className="text-destructive"
          onClick={() => setConfirmDelete(true)}
        >
          <TrashIcon data-icon="inline-start" />
          Delete
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void setArchived(issue.id, !issue.archived)}
        >
          <ArchiveIcon data-icon="inline-start" />
          {issue.archived ? "Unarchive" : "Archive"}
        </Button>
        <span className="flex-1" />
        {isOpen && (
          <>
            {canPublish && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPromoteOpen(true)}
                title={
                  canPublishForge && canPublishJira
                    ? "Publish this issue to your forge or Jira, carrying its comments"
                    : canPublishJira
                      ? "Open this issue in Jira, carrying its comments"
                      : `Open this issue on ${ghStatus.data?.provider === "gitlab" ? "GitLab" : "GitHub"}, carrying its comments`
                }
              >
                {canPublishForge && canPublishJira ? (
                  <UploadSimpleIcon data-icon="inline-start" />
                ) : canPublishJira ? (
                  <KanbanIcon data-icon="inline-start" />
                ) : ghStatus.data?.provider === "gitlab" ? (
                  <GitlabLogoIcon data-icon="inline-start" />
                ) : (
                  <GithubLogoIcon data-icon="inline-start" />
                )}
                {canPublishForge && canPublishJira
                  ? "Publish"
                  : canPublishJira
                    ? "Publish to Jira"
                    : `Publish to ${ghStatus.data?.provider === "gitlab" ? "GitLab" : "GitHub"}`}
              </Button>
            )}
            {/* The label swaps while a note rides along: the action changed
                meaning, and only the label reaches a viewer before the click. */}
            <DisabledReasonButton
              variant="outline"
              size="sm"
              disabled={statusHeld}
              reason="Saving…"
              onClick={() => void setStatus("closed")}
              title={
                draftRidesStateChange
                  ? "Closes and posts your draft as a comment"
                  : undefined
              }
            >
              {draftRidesStateChange ? "Close with comment" : "Close"}
            </DisabledReasonButton>
          </>
        )}
        {!isOpen && (
          <DisabledReasonButton
            variant="outline"
            size="sm"
            disabled={statusHeld}
            reason="Saving…"
            onClick={() => void setStatus("open")}
            title={
              draftRidesStateChange
                ? "Reopens and posts your draft as a comment"
                : undefined
            }
          >
            <ArrowCounterClockwiseIcon data-icon="inline-start" />
            {draftRidesStateChange ? "Reopen with comment" : "Reopen"}
          </DisabledReasonButton>
        )}
      </div>

      {/* Keyed: a run goes on after a switch, and its later writes would otherwise start with
          the other repository's options. */}
      <PromoteLocalIssueDialog
        key={visitKey}
        repoPath={repoPath}
        issue={issue}
        open={promoteOpen}
        onOpenChange={setPromoteOpen}
      />

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this local issue?</DialogTitle>
            <DialogDescription>
              Permanently deletes "{issue.title}"
              {issue.comments.length > 0
                ? ` and its ${issue.comments.length} comment${
                    issue.comments.length === 1 ? "" : "s"
                  }`
                : ""}
              . This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <DisabledReasonButton
              variant="destructive"
              disabled={deleteHold !== undefined}
              reason={deleteHold ? ACT_PENDING_REASON : undefined}
              onClick={() => void deleteIssue(issue.id)}
            >
              {deleteHold && <Spinner data-icon="inline-start" />}
              Delete
            </DisabledReasonButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <EditTitleBodyDialog
        form={edit.form}
        open={edit.open}
        onOpenChange={edit.setOpen}
        title="Edit issue"
        discardNoun="issue"
        description="Updates the title and description of this local issue."
        mentions={mentions}
      />

      <DeleteCommentDialog
        commentId={deletingCommentId}
        onClose={() => setDeletingCommentId(null)}
        description="Removes this comment from the local issue. This cannot be undone."
        onConfirm={(commentId) => {
          deleteComment(commentId);
          setDeletingCommentId(null);
        }}
      />
    </div>
  );
}
