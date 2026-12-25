import {
  ArrowCounterClockwiseIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  PencilSimpleIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LabeledGroup } from "@/components/form/labeled-group";
import {
  FIND_BAR_GAP,
  MERGE_FIND_ROW,
  MERGE_MESSAGE_MAX_H,
} from "@/components/long-form-size";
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
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useDiscardGuard } from "@/components/use-discard-guard";
import {
  type EditorExpand,
  useExpandableEditor,
} from "@/components/use-expandable-editor";
import { SUMMARY_BUDGET } from "@/features/commit/summary-counter";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { closeDialogFindOnEscape } from "@/features/find/dialog-find-escape";
import {
  landOnTextareaMatch,
  SearchableTextarea,
} from "@/features/find/SearchableTextarea";
import { useFindScope } from "@/features/find/use-find-scope";
import { clipTitleFromText } from "@/lib/clip-title";
import { focusIsLost } from "@/lib/focus-lost";
import {
  type MergeCommitKind,
  type MergeMessageCommit,
  type NoMergeMessageReason,
  UNKNOWN_HOST,
} from "@/lib/git/types";
import { eventToBinding, SUBMIT_HINT } from "@/lib/hotkeys/binding";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { type PrNoun, prRefForNoun } from "@/lib/pulls/pr-state";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";
import {
  bodyLineCount,
  type MergeMessageDraft,
  type MergeMessagePlan,
  mergeMessageHold,
  normalizeTitle,
  type RowDraft,
  rowChanged,
  titleLength,
} from "./merge-message";

type MergeTarget =
  | { kind: "remote"; number: number; host: string; prNoun: PrNoun }
  | { kind: "local" };

/** Why the head can't be deleted from the dialog: a branch rule, or an
 *  agent-session branch (reserved for Resume, never deleted). */
export type DeleteBranchBlock = "rule" | "session";

const DELETE_BLOCKED_SUFFIX: Record<DeleteBranchBlock, string> = {
  rule: "protected by a branch rule",
  session: "reserved for agent sessions",
};

interface MergePrDialogProps {
  open: boolean;
  onClose: () => void;
  target: MergeTarget;
  headRefName: string;
  baseRefName: string;
  strategyLabel: string;
  /** Omitted = no delete-branch option (local PRs have none). `headIsDefault`
   *  hides it (every forge refuses that delete); `blocked` names why it shows
   *  disabled, null when it doesn't. */
  deleteBranch?: {
    checked: boolean;
    onChange: (v: boolean) => void;
    headIsDefault: boolean;
    blocked: DeleteBranchBlock | null;
  };
  pending: boolean;
  /** The host's own hold: offline (remote), the merge gate (local). */
  heldReason?: string;
  onConfirm: () => void;
  /** Arms merge-when-pipeline-succeeds instead of merging now (GitLab-only). */
  auto?: boolean;
  /** Extra scope this merge takes with it (a cascading stack), shown above the
   *  options. */
  stackNotice?: string;
  /** Overrides the confirm's label so a stacked merge can name how many PRs it
   *  lands. Absent = the strategy label. */
  confirmLabel?: string;
  /** Its `plan` is the one the dialog renders and holds on, the same object the
   *  host's confirm reads. */
  draft: MergeMessageDraft;
  /** The last attempt's failure text, shown because the text was kept. */
  failure?: string;
  /** Where focus lands when the dialog closes (Base UI's `finalFocus`), given
   *  the dialog's popup; absent = the default return to the element that
   *  opened it. */
  finalFocus?: (popup: HTMLElement | null) => boolean;
}

/** Close-time focus, in order: focus the user moved out of the dialog stays
 *  where it is (`false`); a connected footer takes Base UI's default return
 *  (`true`); with no connected frame, the default return too (`true`); else
 *  focus moves to the frame itself (`false`: Base UI would pick a non-tabbable
 *  target's first tabbable child). */
export function mergeDialogFinalFocus(
  footer: HTMLElement | null,
  frame: HTMLElement | null,
  popup: HTMLElement | null,
  active: Element | null = document.activeElement,
): boolean {
  const moved =
    active !== null &&
    active !== active.ownerDocument.body &&
    !popup?.contains(active);
  if (moved) return false;
  if (footer?.isConnected) return true;
  if (!frame?.isConnected) return true;
  frame.focus({ preventScroll: true });
  return false;
}

/** Marks the message fields: the only targets the Ctrl/Cmd+Enter chord merges
 *  from. */
const FIELD_ATTR = "data-merge-message-field";

const NO_MESSAGE_LINE: Record<
  NoMergeMessageReason,
  (head: string, base: string) => string
> = {
  rebase: () =>
    "Rebase and merge keeps each commit's own message, so there is no merge message to edit.",
  fastForward: () =>
    "A fast-forward moves the branch without writing a commit, so there is no merge message to edit.",
  stacked: () =>
    "A stacked merge can land several pull requests, and one message can't cover them all, so there is no merge message to edit.",
  gitlabFastForward: () =>
    "This project fast-forwards its merges, so GitLab writes no merge commit and there is no merge message to edit.",
  alreadyMerged: (head, base) =>
    `${head} is already part of ${base}, so this merge writes no commit and there is no merge message to edit.`,
};

interface RowNames {
  caption: string;
  edit: string;
  reset: string;
  title: string;
  description: string;
  hold: string;
}

const ONE_ROW: RowNames = {
  caption: "Commit message",
  edit: "Edit commit message",
  reset: "Reset to default",
  title: "Commit title",
  description: "Commit description",
  hold: "Add a title, or reset to the default.",
};

const TWO_ROWS: Record<MergeCommitKind, RowNames> = {
  squash: {
    caption: "Squash commit",
    edit: "Edit squash commit message",
    reset: "Reset to default, squash commit message",
    title: "Squash commit title",
    description: "Squash commit description",
    hold: "Add a title to the squash commit message, or reset it to the default.",
  },
  merge: {
    caption: "Merge commit",
    edit: "Edit merge commit message",
    reset: "Reset to default, merge commit message",
    title: "Merge commit title",
    description: "Merge commit description",
    hold: "Add a title to the merge commit message, or reset it to the default.",
  },
};

/** The host label where it opens a sentence: the unknown-provider fallback is
 *  lowercase for mid-sentence use, so it takes a capital there. */
function hostLead(host: string): string {
  return host === UNKNOWN_HOST
    ? host.charAt(0).toUpperCase() + host.slice(1)
    : host;
}

const UNCHANGED_FOOTER: Record<MergeCommitKind, (host: string) => string> = {
  squash: (host) => `${host}'s default for a squash merge.`,
  merge: (host) => `${host}'s default for a merge commit.`,
};

type TitleInputs = Partial<Record<MergeCommitKind, HTMLElement | null>>;

function linesLabel(n: number): string {
  return n === 1 ? "+1 line" : `+${n} lines`;
}

/** The open row's footer line; the first matching rule wins. */
function rowFooter(
  row: RowDraft,
  commit: MergeMessageCommit,
  ctx: { host: string; local: boolean; auto: boolean },
): { text: string; warn: boolean } {
  const changed = rowChanged(row);
  const title = normalizeTitle(row.title);
  if (changed && title === "")
    return { text: "Add a title, or reset to the default.", warn: true };
  const length = titleLength(row.title);
  if (length > SUMMARY_BUDGET)
    return {
      text: `Title is ${length} characters, over the ${SUMMARY_BUDGET}-character guideline.`,
      warn: true,
    };
  if (changed) {
    if (ctx.local)
      return { text: "Edited. The merge uses this message.", warn: false };
    if (ctx.auto)
      return {
        text: `Edited. ${hostLead(ctx.host)} writes this message when the pipeline passes and the merge lands.`,
        warn: false,
      };
    return {
      text: `Edited. ${hostLead(ctx.host)} writes this message instead of its default.`,
      warn: false,
    };
  }
  if (row.baseline === null)
    return {
      text: `Leave this blank and ${ctx.host} writes its default message.`,
      warn: false,
    };
  if (!commit.exact)
    return {
      text: `A draft in ${ctx.host}'s default format. Leave it unchanged and ${ctx.host} writes its own default.`,
      warn: false,
    };
  if (ctx.local)
    return {
      text: "From the pull request's title and description.",
      warn: false,
    };
  return {
    text: UNCHANGED_FOOTER[commit.kind](hostLead(ctx.host)),
    warn: false,
  };
}

const failedLine = (host: string) =>
  `Couldn't load ${host}'s default message. Without it, ${host} writes its own default.`;
const offlineLine = (host: string) =>
  `You're offline, so ${host}'s default message can't load.`;

const RESET_DONE = "Message reset to the default";

/** The sr-only status line: fixed text per state, so typing never re-announces.
 *  A defaults read that failed or parked offline is announced, not only shown. */
function statusText(s: {
  held: boolean;
  long: boolean;
  resetDone: boolean;
  plan: MergeMessagePlan["state"];
  host: string;
}): string {
  if (s.held) return "The title is empty, so the merge is held";
  // A just-pressed Reset outranks the length line, which an unchanged long
  // default would otherwise hold for good; the next edit brings it back.
  if (s.resetDone) return RESET_DONE;
  if (s.long) return `Title is over ${SUMMARY_BUDGET} characters`;
  if (s.plan === "failed") return failedLine(s.host);
  if (s.plan === "offline") return offlineLine(s.host);
  return "";
}

/** The first commit a ready plan lists whose message is open for editing. */
function firstOpenKind({
  plan,
  rows,
}: MergeMessageDraft): MergeCommitKind | undefined {
  if (plan.state !== "ready") return undefined;
  return plan.defaults.commits.find((c) => rows[c.kind] !== undefined)?.kind;
}

/** Merge-confirm dialog with the commit message the merge writes. Presentational:
 *  the host keeps the merge mutation, the defaults read and the draft. */
export function MergePrDialog(props: MergePrDialogProps) {
  const { open, onClose, pending, heldReason, onConfirm, draft, failure } =
    props;
  const messageHold = mergeMessageHold(draft.rows, draft.plan);
  const held = pending || heldReason !== undefined || messageHold !== null;
  const popupRef = useRef<HTMLDivElement | null>(null);
  const editing = firstOpenKind(draft) !== undefined;
  const grow = useExpandableEditor(open, editing);
  const { finalFocus } = props;
  // Two keep-arms never ask: while the merge runs, and while a kept failure
  // shows; both hosts keep the rows for the same method's reopen either way.
  const guard = useDiscardGuard({
    open,
    isDirty: () =>
      !pending &&
      failure === undefined &&
      Object.values(draft.rows).some(
        (row) => row !== undefined && rowChanged(row),
      ),
    prompt: { kind: "draft" },
    onOpenChange: (next) => {
      if (!next) onClose();
    },
  });
  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      <DialogContent
        // A column capped below the viewport: only the body (message, delete
        // option, failure) scrolls, so the title and the buttons stay in view.
        className={cn(
          "flex max-h-[85vh] flex-col sm:max-w-lg",
          grow.contentClass,
        )}
        ref={popupRef}
        finalFocus={finalFocus && (() => finalFocus(popupRef.current))}
        // The chord merges only from a message field and is swallowed everywhere
        // else in the dialog, so it never reaches the commit action behind it. On
        // DialogContent: the X close is a sibling of the fields. An IME's
        // committing Enter is the composition's, not the chord's: the converter
        // answers null for it, so it keeps its native default here and in the
        // app listener.
        onKeyDown={grow.composeKeyDown((e) => {
          if (closeDialogFindOnEscape(e)) return;
          if (eventToBinding(e) !== "mod+enter") return;
          e.preventDefault();
          if (e.repeat || held) return;
          if (!(e.target instanceof HTMLElement)) return;
          if (!e.target.hasAttribute(FIELD_ATTR)) return;
          onConfirm();
        })}
      >
        <MergeDialogBody
          {...props}
          messageHold={messageHold}
          held={held}
          onCancel={guard.requestClose}
          expand={grow.editor}
          // The top inset keeps a focus ring flush with the top edge unclipped;
          // the bottom pair comes from DIALOG_SCROLL.
          bodyClass={cn(
            DIALOG_SCROLL,
            "-mt-1 min-h-0 min-w-0 flex-1 space-y-4 pt-1",
            grow.bodyClass,
          )}
        />
      </DialogContent>
    </Dialog>
  );
}

function MergeDialogBody({
  open,
  onCancel,
  expand: size,
  bodyClass,
  target,
  headRefName,
  baseRefName,
  strategyLabel,
  deleteBranch,
  pending,
  heldReason,
  onConfirm,
  auto = false,
  stackNotice,
  confirmLabel,
  draft,
  failure,
  messageHold,
  held,
}: MergePrDialogProps & {
  messageHold: MergeCommitKind | null;
  held: boolean;
  /** Cancel's press: the discard guard's close request. */
  onCancel: () => void;
  expand: EditorExpand;
  /** The scroller's classes for the dialog's current size. */
  bodyClass: string;
}) {
  const { plan } = draft;
  const local = target.kind === "local";
  const host = target.kind === "remote" ? target.host : "";
  // The row whose Title takes focus when it mounts: the first open row of a plan
  // ready at the open (a read that lands later never pulls focus), else the row
  // an Edit press opens. Any Title's focus clears it, so a row that leaves the
  // plan and comes back never pulls focus from where the user is typing. Lives
  // with the popup's mount, so each open after the close animation starts
  // afresh; a reopen during it keeps the state.
  const [autoFocusKind, setAutoFocusKind] = useState<MergeCommitKind | null>(
    () => firstOpenKind(draft) ?? null,
  );
  const [resetDone, setResetDone] = useState(false);
  // Keys the status line's text node (RESET_DONE after a Reset), so a second
  // Reset with no edit between re-inserts it and the live region announces it
  // again.
  const [resetCount, setResetCount] = useState(0);
  const titleInputs = useRef<TitleInputs>({});
  // The region never remounts across plan states: it is where focus lands when
  // Retry leaves, pressed or swept away by a refetch.
  const region = useRef<HTMLDivElement | null>(null);
  const { hostRef, retryRef } = useRetryFocusRescue(plan.state === "failed");
  const firstOpen = firstOpenKind(draft);
  // One scope over every open description, so matches run through both in order
  // under one count. This body outlives a close by the exit animation, so the
  // dialog's own open state keeps a reopen inside it from showing the old bar.
  const find = useFindScope({
    scopeKey: target.kind === "remote" ? `remote:${target.number}` : "local",
    available: open && firstOpen !== undefined,
    rowPad: "px-4",
    landing: () => region.current,
    half: () =>
      region.current?.closest<HTMLElement>('[data-slot="dialog-content"]') ??
      null,
    watchProse: true,
    landOnMatch: landOnTextareaMatch,
  });
  const findRootRef = find.rootRef;
  const revealCurrent = find.revealCurrent;
  const regionRef = useCallback(
    (node: HTMLDivElement | null) => {
      region.current = node;
      hostRef(node);
      findRootRef(node);
    },
    [hostRef, findRootRef],
  );
  const sizeToggleRef = useSizeToggleFocus(firstOpen, region);
  useKeepPlaceOnResize(size.expanded, region, revealCurrent);
  // A failure lands at the scroller's end, below the message rows: bring it
  // into view when its text changes after the body mounted, never for one it
  // mounted with (a reopen or a re-shown tab keeps Title in view). jsdom has no
  // scrollIntoView, hence the guard.
  const failureRef = useRef<HTMLDivElement | null>(null);
  const seenFailure = useRef(failure);
  useEffect(() => {
    if (failure === seenFailure.current) return;
    seenFailure.current = failure;
    if (failure === undefined) return;
    const node = failureRef.current;
    if (typeof node?.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [failure]);

  const commits = plan.state === "ready" ? plan.defaults.commits : [];
  const two = commits.length > 1;
  const openCount = commits.filter(
    (c) => draft.rows[c.kind] !== undefined,
  ).length;
  const cap: keyof typeof MERGE_MESSAGE_MAX_H = (() => {
    if (!two) return "single";
    return openCount > 1 ? "both" : "besideClosed";
  })();
  // A blocked head's native disable outranks the pending hold.
  const deleteHold = useDisabledReason({
    disabled: pending && !deleteBranch?.blocked,
    reason: ACT_PENDING_REASON,
  });
  // Base UI toggles a checkbox on a Space KEYUP with no keydown state, so the
  // keyup of the Space that picked a menu item and opened the dialog would
  // toggle the box focus landed on: only a Space pressed on the box toggles it.
  const deleteSpaceDown = useRef(false);
  // The failure's "still here" line is true only while an open row still
  // differs from its default: a Reset makes it false.
  const anyEdited = commits.some((c) => {
    const row = draft.rows[c.kind];
    return row !== undefined && rowChanged(row);
  });
  const anyLong = commits.some((c) => {
    const row = draft.rows[c.kind];
    return row !== undefined && titleLength(row.title) > SUMMARY_BUDGET;
  });

  const holdNames =
    messageHold !== null && two ? TWO_ROWS[messageHold] : ONE_ROW;
  const messageReason = messageHold !== null ? holdNames.hold : undefined;
  const reason = pending ? ACT_PENDING_REASON : (heldReason ?? messageReason);
  const statusLine = statusText({
    held: messageHold !== null,
    long: anyLong,
    resetDone,
    plan: plan.state,
    host,
  });
  const verb = auto ? "Auto-merge" : "Merge";
  const title =
    target.kind === "local"
      ? "Merge local pull request?"
      : `${verb} ${target.prNoun} ${prRefForNoun(target.prNoun, target.number)}?`;
  const head = <span className="font-mono break-all">{headRefName}</span>;
  const base = <span className="font-mono break-all">{baseRefName}</span>;

  const description = (() => {
    if (local)
      return (
        <>
          {strategyLabel} — merges {head} into {base} in this repository.
        </>
      );
    if (auto)
      return (
        <>
          {strategyLabel} when the pipeline passes — merges {head} into {base}{" "}
          on {host} once the running pipeline succeeds. This cannot be easily
          undone once it merges.
        </>
      );
    return (
      <>
        {strategyLabel} — merges {head} into {base} on {host}. This cannot be
        easily undone.
      </>
    );
  })();

  const messageContent = (() => {
    switch (plan.state) {
      case "loading":
        return (
          <LabeledGroup label={ONE_ROW.caption} actions={<CaptionActions />}>
            <div className="flex min-h-6 items-center gap-2">
              <span className="shrink-0 text-xs text-muted-foreground">
                Loading {host}'s default…
              </span>
              <Skeleton className="h-3 min-w-0 flex-1" />
            </div>
          </LabeledGroup>
        );
      case "offline":
        return (
          <LabeledGroup label={ONE_ROW.caption} actions={<CaptionActions />}>
            <p className="flex min-h-6 items-center text-xs text-muted-foreground">
              <span className="min-w-0">{offlineLine(host)}</span>
            </p>
          </LabeledGroup>
        );
      case "failed":
        return (
          <LabeledGroup label={ONE_ROW.caption} actions={<CaptionActions />}>
            <div className="flex items-center gap-2">
              <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                {failedLine(host)}
              </p>
              <DisabledReasonButton
                ref={retryRef}
                variant="outline"
                size="xs"
                disabled={pending}
                reason={ACT_PENDING_REASON}
                onClick={() => {
                  // Focus moves before the read restarts, so a press never
                  // depends on the button's unmount.
                  region.current?.focus({ preventScroll: true });
                  plan.onRetry();
                }}
              >
                Retry
              </DisabledReasonButton>
            </div>
          </LabeledGroup>
        );
      case "ready": {
        if (commits.length === 0) {
          const why = plan.defaults.reason;
          // The text rides a min-w-0 item: as the row's anonymous flex item, a
          // long unbroken branch name would set its min-content width past the
          // scroller.
          return (
            <LabeledGroup label={ONE_ROW.caption} actions={<CaptionActions />}>
              <p className="flex min-h-6 items-center text-xs text-muted-foreground">
                {why !== null ? (
                  <span className="min-w-0">
                    {NO_MESSAGE_LINE[why](headRefName, baseRefName)}
                  </span>
                ) : null}
              </p>
            </LabeledGroup>
          );
        }
        return commits.map((commit) => (
          <MessageRow
            key={commit.kind}
            commit={commit}
            row={draft.rows[commit.kind]}
            names={two ? TWO_ROWS[commit.kind] : ONE_ROW}
            twoRows={two}
            cap={cap}
            expanded={size.expanded}
            sizeToggle={commit.kind === firstOpen ? size : undefined}
            sizeToggleRef={sizeToggleRef}
            host={host}
            local={local}
            auto={auto}
            autoFocus={commit.kind === autoFocusKind}
            pending={pending}
            titleRef={(node) => {
              titleInputs.current[commit.kind] = node;
            }}
            onTitleFocus={() => setAutoFocusKind(null)}
            onEdit={() => {
              setAutoFocusKind(commit.kind);
              setResetDone(false);
              draft.edit(commit.kind);
            }}
            onChange={(patch) => {
              setResetDone(false);
              draft.change(commit.kind, patch);
            }}
            onReset={() => {
              // The Reset button unmounts with the change, so focus moves first.
              titleInputs.current[commit.kind]?.focus();
              setResetDone(true);
              setResetCount((n) => n + 1);
              draft.resetRow(commit.kind);
            }}
          />
        ));
      }
    }
  })();

  return (
    <>
      <DialogHeader>
        <DialogTitle className="pr-8">{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {/* A stacked merge lands more than the PR on screen: say so above the
          options, never only on the confirm button. */}
      {stackNotice && <p className="text-xs text-warning">{stackNotice}</p>}
      <div
        ref={find.paneRef}
        onKeyDown={find.onPaneKeyDown}
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col",
          find.open && MERGE_FIND_ROW,
        )}
      >
        {/* Full-bleed, so its border meets the dialog's edges. */}
        <div className="-mx-4">{find.bar}</div>
        {/* The one body scroller: message, delete option and failure scroll
            together. Under the open bar its top overhang goes, or scrolled text
            would paint over the bar's border. */}
        <div className={cn(bodyClass, find.open && ["mt-0", FIND_BAR_GAP])}>
          <div
            ref={regionRef}
            tabIndex={-1}
            aria-busy={plan.state === "loading" ? true : undefined}
            className={cn(
              "ph-no-capture space-y-4 outline-none",
              size.expanded && "flex flex-[1_0_auto] flex-col",
            )}
          >
            {messageContent}
          </div>
          {/* Deleting the head after merge is offered only when it's actually
          possible: never for the default branch (hidden: the forge refuses),
          and disabled with a reason when a branch rule blocks its deletion
          or it is an agent-session branch.
          While the merge runs it is held readOnly, so focus and its reason
          stay. */}
          {deleteBranch !== undefined && !deleteBranch.headIsDefault && (
            <label
              className={cn(
                "flex items-start gap-2 text-xs text-muted-foreground",
                deleteBranch.blocked !== null && "opacity-70",
                deleteBranch.blocked !== null ||
                  deleteHold.blockedReason !== null
                  ? "cursor-not-allowed"
                  : "cursor-pointer",
              )}
              title={deleteHold.wrapperTitle}
            >
              {deleteHold.blockedReason !== null && (
                <span id={deleteHold.reasonId} hidden>
                  {deleteHold.blockedReason}
                </span>
              )}
              <Checkbox
                checked={deleteBranch.checked && deleteBranch.blocked === null}
                disabled={deleteBranch.blocked !== null}
                readOnly={deleteHold.blockedReason !== null}
                // Set for both holds: an explicit prop replaces Base UI's own.
                aria-disabled={
                  deleteBranch.blocked !== null ||
                  deleteHold.blockedReason !== null ||
                  undefined
                }
                aria-describedby={deleteHold.describedBy}
                className={ARIA_DISABLED_CLASS}
                onCheckedChange={(checked) =>
                  deleteBranch.onChange(checked === true)
                }
                onKeyDown={(e) => {
                  // A held Space's auto-repeat lands here too once focus moves.
                  if (e.key === " " && !e.repeat)
                    deleteSpaceDown.current = true;
                }}
                onKeyUp={(e) => {
                  if (e.key !== " ") return;
                  if (!deleteSpaceDown.current) {
                    e.preventDefault();
                    e.preventBaseUIHandler();
                  }
                  deleteSpaceDown.current = false;
                }}
                onBlur={() => {
                  deleteSpaceDown.current = false;
                }}
              />
              <span className="min-w-0">
                Delete {head} on the remote after merging
                {deleteBranch.blocked !== null && (
                  <span className="text-warning">
                    {" "}
                    — {DELETE_BLOCKED_SUFFIX[deleteBranch.blocked]}
                  </span>
                )}
              </span>
            </label>
          )}
          {failure !== undefined && (
            <div
              ref={failureRef}
              role="alert"
              className="flex items-start gap-1.5 text-xs text-destructive"
            >
              <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0" />
              <div className="min-w-0 space-y-0.5">
                <p className="break-words">{failure}</p>
                {anyEdited && <p>Your edited message is still here.</p>}
              </div>
            </div>
          )}
        </div>
      </div>
      <span role="status" className="sr-only" data-merge-message-status="">
        {statusLine === RESET_DONE ? (
          <span key={resetCount}>{statusLine}</span>
        ) : (
          statusLine
        )}
      </span>
      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        {/* Every hold carries a reason, so the button stays aria-disabled and
            focusable through each flip. */}
        <DisabledReasonButton
          disabled={held}
          reason={reason}
          // The chord works only from an open message field, and a hold's
          // reason tooltip outranks the hint.
          title={held || firstOpen === undefined ? undefined : SUBMIT_HINT}
          onClick={onConfirm}
        >
          {pending && <Spinner data-icon="inline-start" />}
          {auto ? "Enable auto-merge" : (confirmLabel ?? strategyLabel)}
        </DisabledReasonButton>
      </DialogFooter>
    </>
  );
}

/** Keeps focus on the size toggle when the first open row, which carries it,
 *  changes under it (a newer plan drops or returns a row): the toggle in its new
 *  row, else the region. The ref cleanup reads focus just before React removes
 *  the old toggle. */
function useSizeToggleFocus(
  firstOpen: MergeCommitKind | undefined,
  region: RefObject<HTMLElement | null>,
) {
  const toggle = useRef<HTMLElement | null>(null);
  const heldFocus = useRef(false);
  const shownIn = useRef(firstOpen);
  const ref = useCallback((node: HTMLElement | null) => {
    toggle.current = node;
    return () => {
      heldFocus.current = node?.contains(document.activeElement) ?? false;
      if (toggle.current === node) toggle.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    if (shownIn.current === firstOpen) return;
    shownIn.current = firstOpen;
    const held = heldFocus.current;
    heldFocus.current = false;
    if (held && focusIsLost())
      (toggle.current ?? region.current)?.focus({ preventScroll: true });
  }, [firstOpen, region]);
  return ref;
}

/** Once a size change has laid out, brings the focused description's caret back
 *  into view, or find's current match when no description holds focus: showing
 *  both could scroll the caret away. Only focus() scrolls a textarea to its
 *  caret, and never to a range (measured in Chromium 161), so a focused one is
 *  re-focused with its selection collapsed for that moment. */
function useKeepPlaceOnResize(
  expanded: boolean,
  region: RefObject<HTMLElement | null>,
  revealCurrent: () => void,
) {
  const lastExpanded = useRef(expanded);
  useLayoutEffect(() => {
    if (lastExpanded.current === expanded) return;
    lastExpanded.current = expanded;
    const frame = requestAnimationFrame(() => {
      const el = document.activeElement;
      if (el instanceof HTMLTextAreaElement && region.current?.contains(el)) {
        const { selectionStart, selectionEnd, selectionDirection } = el;
        const caret =
          selectionDirection === "backward" ? selectionStart : selectionEnd;
        el.blur();
        el.setSelectionRange(caret, caret);
        el.focus();
        el.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
        el.scrollIntoView({ block: "nearest" });
      } else revealCurrent();
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, region, revealCurrent]);
}

/** A row's caption line is 24px in every state, so nothing below it moves when
 *  Reset comes or goes. Always passed: LabeledGroup drops the row when the
 *  actions are falsy. */
function CaptionActions({ children }: { children?: ReactNode }) {
  return <span className="flex h-6 items-center gap-1">{children}</span>;
}

function MessageRow({
  commit,
  row,
  names,
  twoRows,
  cap,
  expanded,
  sizeToggle,
  sizeToggleRef,
  host,
  local,
  auto,
  autoFocus,
  pending,
  titleRef,
  onTitleFocus,
  onEdit,
  onChange,
  onReset,
}: {
  commit: MergeMessageCommit;
  row: RowDraft | undefined;
  names: RowNames;
  twoRows: boolean;
  /** Which height cap the description takes at normal size. */
  cap: keyof typeof MERGE_MESSAGE_MAX_H;
  expanded: boolean;
  /** The dialog's Expand editor toggle, given to the first open row only. */
  sizeToggle: EditorExpand | undefined;
  sizeToggleRef: Ref<HTMLButtonElement>;
  host: string;
  local: boolean;
  auto: boolean;
  autoFocus: boolean;
  /** The merge is in flight: the fields go readOnly and the row's buttons are
   *  held with a reason, so focus and the text stay where they are. */
  pending: boolean;
  titleRef: (node: HTMLElement | null) => void;
  onTitleFocus: () => void;
  onEdit: () => void;
  onChange: (patch: Partial<Pick<RowDraft, "title" | "body">>) => void;
  onReset: () => void;
}) {
  const footId = useId();
  const changed = row !== undefined && rowChanged(row);
  // A newer default can make the row unchanged with no press, unmounting Reset
  // under the user's focus: focus then lands on this row's Title.
  const { hostRef, retryRef } = useRetryFocusRescue(changed);
  if (row === undefined) {
    // A draft (Bitbucket) or an unknown default is never shown as the forge's
    // own text.
    const shown = commit.exact ? commit.message : null;
    const lines = shown !== null ? bodyLineCount(shown.body) : 0;
    return (
      <LabeledGroup label={names.caption} actions={<CaptionActions />}>
        <div className="flex min-h-6 min-w-0 items-center gap-2 text-xs">
          {shown !== null ? (
            <span
              className="min-w-0 flex-1 truncate"
              onMouseEnter={clipTitleFromText}
            >
              {shown.title}
            </span>
          ) : (
            <span
              className="min-w-0 flex-1 truncate text-muted-foreground"
              onMouseEnter={clipTitleFromText}
            >
              {hostLead(host)}'s default message
            </span>
          )}
          {lines > 0 && (
            <span className="shrink-0 text-muted-foreground">
              {linesLabel(lines)}
            </span>
          )}
          <DisabledReasonButton
            variant="ghost"
            size="xs"
            aria-label={names.edit}
            disabled={pending}
            reason={ACT_PENDING_REASON}
            onClick={onEdit}
          >
            <PencilSimpleIcon data-icon="inline-start" aria-hidden />
            Edit
          </DisabledReasonButton>
        </div>
      </LabeledGroup>
    );
  }
  const emptyTitle = changed && normalizeTitle(row.title) === "";
  const footer = rowFooter(row, commit, { host, local, auto });
  // Expanded, every open row and its description take an equal share of the
  // spare height; the 0px basis keeps the text's own length out of the split.
  const shareClass = expanded && "flex flex-[1_1_0px] flex-col";
  const sizeLabel = expanded ? "Collapse editor" : "Expand editor";
  return (
    <LabeledGroup
      label={names.caption}
      className={cn(shareClass)}
      actions={
        <CaptionActions>
          {changed ? (
            <DisabledReasonButton
              ref={retryRef}
              variant="ghost"
              size="xs"
              aria-label={twoRows ? names.reset : undefined}
              disabled={pending}
              reason={ACT_PENDING_REASON}
              onClick={onReset}
            >
              <ArrowCounterClockwiseIcon data-icon="inline-start" aria-hidden />
              Reset to default
            </DisabledReasonButton>
          ) : null}
          {sizeToggle !== undefined ? (
            <Button
              ref={sizeToggleRef}
              type="button"
              variant={expanded ? "secondary" : "ghost"}
              size="icon-xs"
              aria-label={sizeLabel}
              title={`${sizeLabel}${sizeToggle.hint}`}
              // Keeps focus and the selection in the description.
              onMouseDown={(e) => e.preventDefault()}
              onClick={sizeToggle.toggle}
            >
              {expanded ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}
            </Button>
          ) : null}
        </CaptionActions>
      }
    >
      <div className={cn("space-y-1.5", shareClass)}>
        <Input
          ref={(node) => {
            titleRef(node);
            hostRef(node);
          }}
          // Mounts in place of the Edit button, which takes focus with it.
          autoFocus={autoFocus}
          onFocus={onTitleFocus}
          value={row.title}
          readOnly={pending}
          placeholder="Title"
          aria-label={names.title}
          aria-invalid={emptyTitle || undefined}
          aria-describedby={footId}
          // An emptied title is a hold the footer explains in amber, so the
          // field shares that one severity instead of the vendored red.
          className="aria-invalid:border-warning aria-invalid:ring-warning/20 dark:aria-invalid:border-warning/50 dark:aria-invalid:ring-warning/40"
          data-merge-message-field=""
          onChange={(e) => onChange({ title: e.target.value })}
        />
        <SearchableTextarea
          value={row.body}
          readOnly={pending}
          placeholder="Description (optional)"
          aria-label={names.description}
          className={
            expanded
              ? "min-h-24 flex-[1_1_0px] resize-none overflow-y-auto"
              : cn(
                  MERGE_MESSAGE_MAX_H[cap],
                  "min-h-24 resize-y overflow-y-auto",
                )
          }
          wrapperClassName={expanded ? "min-h-24 flex-[1_1_0px]" : undefined}
          data-merge-message-field=""
          onChange={(e) => onChange({ body: e.target.value })}
        />
        <p
          id={footId}
          className={cn(
            "flex items-start gap-1.5 text-xs",
            footer.warn ? "text-warning" : "text-muted-foreground",
          )}
        >
          {footer.warn && (
            <WarningIcon aria-hidden className="mt-px size-3.5 shrink-0" />
          )}
          <span>{footer.text}</span>
        </p>
      </div>
    </LabeledGroup>
  );
}
