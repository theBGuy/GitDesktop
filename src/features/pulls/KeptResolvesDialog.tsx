import {
  FileIcon,
  FolderOpenIcon,
  GitCommitIcon,
  GitMergeIcon,
  InfoIcon,
  QuestionIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { landFocus } from "@/components/confirm-swap-focus";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { PathText } from "@/components/path-text";
import { RelativeTime, useRelativeNow } from "@/components/relative-time";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { promptClosed } from "@/features/agent/store/prompt-closed";
import { clipTitleFromText } from "@/lib/clip-title";
import { useFocusHandoff } from "@/lib/focus-handoff";
import { focusIsLost } from "@/lib/focus-lost";
import { required, useAppForm } from "@/lib/form";
import {
  type KeptResolve,
  type KeptResume,
  openWithDefault,
} from "@/lib/git/api";
import { eventToBinding, SUBMIT_HINT } from "@/lib/hotkeys/binding";
import { fromOtherModal } from "@/lib/hotkeys/open-modal";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { noteWithOrigin } from "@/lib/origin-toast";
import {
  type ContinueKeptResolveResult,
  keptResolvesKey,
  useContinueKeptResolve,
  useRemoveKeptResolve,
} from "@/lib/pulls/kept-resolves";
import { useConfirm } from "@/lib/stores/confirm";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import { landedIn } from "@/lib/stores/notifications";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";
import {
  CONTINUE_TITLE,
  continueChanged,
  continueFailedElsewhere,
  continueIntro,
  continuePrefill,
  continueVanished,
  FOLDER_GONE_REASON,
  IN_PROGRESS_ONLY,
  isInProgressOnly,
  KEPT_RESOLVES_INTRO,
  KEPT_RESOLVES_TITLE,
  keptDate,
  keptFacts,
  keptHold,
  keptTitle,
  mergedCount,
  notContinuedElsewhere,
  REMOVE_CHANGED,
  REMOVE_IN_USE,
  removeChangedElsewhere,
  removeFailedElsewhere,
  removeInUseElsewhere,
  removeQuestion,
  removeVanished,
  resumeNote,
  SETTLED_WORDS,
  STALE_LIST,
  shortId,
  TAKEN_WORDS,
  THIS_RESOLUTION,
  theResolution,
  UNREAD_NOTE,
} from "./kept-resolve-words";

const NAMES_SHOWN = 8;

/** What the Continue step makes a pull request from: the row as it was at the press. */
export interface ContinueTarget {
  row: KeptResolve;
  resume: KeptResume;
}

interface KeptResolvesDialogProps {
  repoPath: string;
  open: boolean;
  /** At least one while it is open. */
  rows: KeptResolve[];
  /** The last re-read failed. */
  isStale: boolean;
  /** A kept write runs, or focus hasn't landed after one. */
  isWriting: boolean;
  /** A write runs, or the Remove question or the Continue step is open. */
  isInHand: boolean;
  setIsBusy: (isBusy: boolean) => void;
  /** The Remove question is open, or hasn't given focus back. */
  setIsAsking: (isAsking: boolean) => void;
  /** The Continue step while it is open, in place of the list. */
  step: ContinueTarget | null;
  setStep: (step: ContinueTarget | null) => void;
  /** Call at a press; the answer says later whether the user still is where they pressed. */
  capture: () => () => boolean;
  onRetry: () => void;
  onClose: () => void;
  /** The row is done with, though the list on screen can still have it. */
  onSettled: (worktreePath: string) => void;
  onContinued: (prId: string) => void;
  /** The popup is gone and gave no focus back. */
  onClosed: () => void;
}

/** The list of unfinished conflict resolutions, what is in each, and what can be done with
 *  it. Key it per opening, so that each starts at the first row. */
export function KeptResolvesDialog({
  onClose,
  onClosed,
  ...props
}: KeptResolvesDialogProps) {
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <Dialog open={props.open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        ref={popupRef}
        className="flex max-h-[85vh] flex-col sm:max-w-xl"
        initialFocus={() => selectedOption(popupRef.current)}
        // Base UI would pass the list host over for the first control in it.
        finalFocus={() => {
          queueMicrotask(onClosed);
          return false;
        }}
        // Here, since the X close is no part of the form.
        onKeyDown={(e) => {
          if (!props.step || fromOtherModal(e.target, e.currentTarget)) return;
          if (eventToBinding(e) !== "mod+enter") return;
          e.preventDefault();
          if (!e.repeat)
            popupRef.current?.querySelector("form")?.requestSubmit();
        }}
      >
        <KeptResolvesBody {...props} />
      </DialogContent>
    </Dialog>
  );
}

const selectedOption = (root: HTMLElement | null) =>
  root?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
  null;

/** What takes focus once the next commit has drawn it. */
type Landing = "row" | "continue" | "title";

function KeptResolvesBody({
  repoPath,
  open,
  rows,
  isStale,
  isWriting,
  isInHand,
  setIsBusy,
  setIsAsking,
  step,
  setStep,
  capture,
  onRetry,
  onSettled,
  onContinued,
}: Omit<KeptResolvesDialogProps, "onClose" | "onClosed">) {
  const queryClient = useQueryClient();
  const removal = useRemoveKeptResolve(repoPath);
  const continuation = useContinueKeptResolve(repoPath);
  const now = useRelativeNow();
  const [selected, setSelected] = useState(() => ({
    path: rows[0]?.worktreePath,
    index: 0,
  }));
  const [note, setNote] = useState<{ path: string; text: string } | null>(null);
  const isContinuing = useRef(false);

  // A row that left hands the selection to the one that took its place, else to the last. One
  // that is in hand can come back, since git leaves it out while it works on it, so that one is
  // only stood in for until then.
  const found = rows.findIndex((r) => r.worktreePath === selected.path);
  const index =
    found === -1 ? Math.min(selected.index, rows.length - 1) : found;
  const row = rows[index];
  if (row && (found === -1 ? !isInHand : index !== selected.index))
    setSelected({ path: row.worktreePath, index });

  const bodyRef = useRef<HTMLDivElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const handoff = useFocusHandoff<Landing>();
  const selectedPath = useRef(selected.path);
  const targetOf: Record<Landing, () => Element | null> = {
    row: () => selectedOption(bodyRef.current),
    continue: () => continueRef.current,
    title: () => document.getElementById(titleId),
  };
  useLayoutEffect(() => {
    selectedPath.current = selected.path;
    handoff.commit(
      () => open,
      (owed, claim) => {
        if (claim) landFocus(targetOf[owed]());
      },
    );
    // A re-read can take away what had focus: a row with its buttons, or Try again.
    if (!open || step || handoff.pending() || useConfirm.getState().request)
      return;
    if (focusIsLost()) landFocus(targetOf.row());
  });

  if (!row) return null;

  const isListed = (path: string) =>
    queryClient
      .getQueryData<KeptResolve[]>(keptResolvesKey(repoPath))
      ?.some((r) => r.worktreePath === path) === true;
  const inform = (text: string) => toast.info(noteWithOrigin(repoPath, text));
  /** `elsewhere` names the row, for a toast over anything but that row. */
  const toastFailure = (e: unknown, isOnScreen: boolean, elsewhere: string) =>
    isOnScreen
      ? toastError(e)
      : toastErrorWithNote(e, noteWithOrigin(repoPath, elsewhere));

  async function remove(target: KeptResolve) {
    const { worktreePath, token } = target;
    const isHere = capture();
    const { ask, closesCompleted } = useConfirm.getState();
    setNote(null);
    setIsAsking(true);
    const isConfirmed = await ask({
      title: "Remove this conflict resolution?",
      body: removeQuestion(target, now).map((text) => (
        <span key={text} className="block">
          {text}
        </span>
      )),
      confirmLabel: "Remove",
      confirmVariant: "destructive",
    });
    if (!isConfirmed) {
      await promptClosed(closesCompleted);
      setIsAsking(false);
      return;
    }
    const title = keptTitle(target);
    setIsBusy(true);
    setIsAsking(false);
    try {
      useConflictResolve.getState().retire(worktreePath);
      const isOnScreen = () =>
        isHere() &&
        selectedPath.current === worktreePath &&
        isListed(worktreePath);
      try {
        const status = await removal.mutateAsync({ worktreePath, token });
        const showNote = (text: string, elsewhere: string) =>
          isOnScreen()
            ? setNote({ path: worktreePath, text })
            : inform(elsewhere);
        switch (true) {
          case status === "removed":
            toast.success(
              `Removed the conflict resolution “${title}”${landedIn(repoPath).away}`,
            );
            onSettled(worktreePath);
            break;
          case status === "inUse":
            showNote(REMOVE_IN_USE, removeInUseElsewhere(title));
            break;
          case !isListed(worktreePath):
            inform(removeVanished(title));
            break;
          default:
            showNote(REMOVE_CHANGED, removeChangedElsewhere(title));
        }
      } catch (e) {
        toastFailure(e, isOnScreen(), removeFailedElsewhere(title));
      }
      // The prompt gives its focus back to Remove…, which has to be there until then.
      await promptClosed(closesCompleted);
    } finally {
      setIsBusy(false);
    }
  }

  function settle(
    target: KeptResolve,
    result: ContinueKeptResolveResult,
    isHere: boolean,
  ) {
    const { worktreePath } = target;
    const title = keptTitle(target);
    const isStillListed = isListed(worktreePath);
    const canStay = isHere && isStillListed;
    const goBackWith = (text: string, elsewhere = text) => {
      if (isHere) {
        setStep(null);
        handoff.arm(canStay ? "continue" : "row");
      }
      if (canStay) setNote({ path: worktreePath, text });
      else inform(elsewhere);
    };
    switch (result.status) {
      case "continued":
        toast.success(
          `Created local PR: ${result.pr.title}${landedIn(repoPath).away}`,
        );
        onSettled(worktreePath);
        if (isHere) onContinued(result.pr.id);
        return;
      case "changed":
        goBackWith(
          isStillListed ? continueChanged(title) : continueVanished(title),
        );
        return;
      case "taken": {
        // An open one is where to go on, so its row leaves this list; any other says why here.
        const words = TAKEN_WORDS[result.by.status];
        goBackWith(
          words(result.by, THIS_RESOLUTION),
          words(result.by, theResolution(title)),
        );
        return;
      }
      case "settled": {
        const why = SETTLED_WORDS[result.verdict](result.head, result.base);
        goBackWith(why, notContinuedElsewhere(title, why));
      }
    }
  }

  async function carryOn(
    target: KeptResolve,
    { opId }: KeptResume,
    text: { title: string; body: string },
  ) {
    // A second Enter can come before the first one's run is rendered.
    if (isContinuing.current) return;
    isContinuing.current = true;
    const isHere = capture();
    setIsBusy(true);
    try {
      const { worktreePath } = target;
      const result = await continuation.mutateAsync({
        worktreePath,
        opId,
        ...text,
      });
      settle(target, result, isHere());
    } catch (e) {
      toastFailure(e, isHere(), continueFailedElsewhere(keptTitle(target)));
    } finally {
      isContinuing.current = false;
      setIsBusy(false);
    }
  }

  if (step)
    return (
      <ContinueStep
        row={step.row}
        resume={step.resume}
        titleId={titleId}
        isWriting={isWriting}
        onBack={() => {
          setStep(null);
          handoff.arm(isListed(step.row.worktreePath) ? "continue" : "row");
        }}
        onSubmit={(text) => carryOn(step.row, step.resume, text)}
      />
    );

  const select = (next: KeptResolve, to: number) => {
    setNote(null);
    setSelected({ path: next.worktreePath, index: to });
  };
  // The buttons still are those of the row in hand.
  const isStandIn = found === -1;
  const held = (() => {
    switch (true) {
      case isWriting || isStandIn:
        return ACT_PENDING_REASON;
      case isStale:
        return STALE_LIST;
      default:
        return null;
    }
  })();
  const hold = keptHold(row);
  const removeHeld = held ?? (row.unread === null ? null : UNREAD_NOTE);
  const continueHeld = held ?? hold;

  return (
    <>
      <DialogHeader>
        <DialogTitle className="pr-8">{KEPT_RESOLVES_TITLE}</DialogTitle>
        <DialogDescription>{KEPT_RESOLVES_INTRO}</DialogDescription>
      </DialogHeader>
      <div
        ref={bodyRef}
        className={cn(DIALOG_SCROLL, "relative min-h-0 flex-1 space-y-3")}
      >
        <div
          role="listbox"
          aria-label={KEPT_RESOLVES_TITLE}
          className="relative max-h-44 divide-y overflow-y-auto border"
          onKeyDown={listKeyboardNav({
            items: rows,
            activeIndex: index,
            onActivate: select,
            rowKey: (r) => r.worktreeId,
          })}
        >
          {rows.map((r, i) => (
            <KeptRow
              key={r.worktreePath}
              row={r}
              isSelected={i === index}
              onSelect={() => select(r, i)}
            />
          ))}
        </div>
        <div role="status">
          {isStale ? (
            <IconLine icon={<WarningIcon className="text-warning" />}>
              {STALE_LIST}{" "}
              <button
                type="button"
                className="cursor-pointer underline underline-offset-2 hover:text-foreground"
                onClick={onRetry}
              >
                Try again
              </button>
            </IconLine>
          ) : null}
        </div>
        <KeptDetails key={row.worktreePath} row={row} />
        {(() => {
          switch (true) {
            case row.unread !== null:
              return (
                <IconLine icon={<WarningIcon className="text-warning" />}>
                  {UNREAD_NOTE}
                  {/* It can have git's own error on lines of its own. */}
                  <span className="block whitespace-pre-line text-muted-foreground">
                    {row.unread}
                  </span>
                </IconLine>
              );
            case hold !== null:
              return <IconLine icon={<InfoIcon />}>{hold}</IconLine>;
            case row.resume !== null:
              return (
                <p className="text-muted-foreground">
                  {resumeNote(row.resume)}
                </p>
              );
            default:
              return null;
          }
        })()}
        <div role="status">
          {note?.path === row.worktreePath ? (
            <IconLine icon={<WarningIcon className="text-warning" />}>
              {note.text}
            </IconLine>
          ) : null}
        </div>
      </div>
      {/* A button never comes to act on another row: these go with theirs, and the layout
          effect above moves focus on to the list. */}
      <DialogFooter key={selected.path}>
        <DisabledReasonButton
          variant="destructive"
          wrapperClassName="sm:mr-auto"
          disabled={removeHeld !== null}
          reason={removeHeld}
          onClick={() => void remove(row)}
        >
          Remove…
        </DisabledReasonButton>
        <DisabledReasonButton
          variant="outline"
          disabled={isStandIn || row.isFolderGone}
          reason={isStandIn ? ACT_PENDING_REASON : FOLDER_GONE_REASON}
          onClick={() => openWithDefault(row.worktreePath).catch(toastError)}
        >
          <FolderOpenIcon data-icon="inline-start" />
          Open folder
        </DisabledReasonButton>
        <DisabledReasonButton
          ref={continueRef}
          disabled={continueHeld !== null}
          reason={continueHeld}
          onClick={() => {
            if (!row.resume) return;
            setNote(null);
            setStep({ row, resume: row.resume });
            handoff.arm("title");
          }}
        >
          Continue…
        </DisabledReasonButton>
      </DialogFooter>
    </>
  );
}

function KeptRow({
  row,
  isSelected,
  onSelect,
}: {
  row: KeptResolve;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const Icon = row.unread === null ? GitMergeIcon : QuestionIcon;
  const date = keptDate(row);
  const facts = keptFacts(row);
  return (
    <button
      type="button"
      role="option"
      aria-selected={isSelected}
      data-row={row.worktreeId}
      tabIndex={isSelected ? 0 : -1}
      onClick={onSelect}
      className={cn(
        "flex w-full items-start gap-2.5 px-3 py-2 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
        isSelected ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
      )}
    >
      <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span
          className="block truncate font-medium"
          onMouseEnter={clipTitleFromText}
        >
          {keptTitle(row)}
        </span>
        <span
          className={cn(
            "mt-0.5 block text-[11px]",
            !isSelected && "text-muted-foreground",
          )}
        >
          {date && (
            <>
              {date.lead} <RelativeTime date={date.at} />
              {facts.length > 0 && " · "}
            </>
          )}
          {facts.join(" · ")}
        </span>
      </span>
    </button>
  );
}

/** What is in one row's folder, by group; a group with nothing isn't drawn. */
function KeptDetails({ row }: { row: KeptResolve }) {
  const [isMergedOpen, setIsMergedOpen] = useState(false);
  const paths = (
    names: string[],
    icon = <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />,
  ) =>
    names.slice(0, NAMES_SHOWN).map((name) => (
      <span key={name} className="flex min-w-0 items-center gap-2">
        {icon}
        <PathText path={name} />
      </span>
    ));
  return (
    <div className="space-y-2.5">
      <Group
        label="In conflict"
        total={row.conflicts.length}
        items={paths(
          row.conflicts,
          <WarningIcon className="size-3.5 shrink-0 text-warning" />,
        )}
      />
      <Group
        label="Changed or new"
        total={row.edited.length}
        items={paths(row.edited)}
      />
      <Group
        label="As the merge left them"
        total={row.merged.length}
        items={isMergedOpen ? paths(row.merged) : []}
        control={
          <button
            type="button"
            aria-expanded={isMergedOpen}
            className="cursor-pointer underline underline-offset-2 hover:text-foreground"
            onClick={() => setIsMergedOpen((isOpen) => !isOpen)}
          >
            {mergedCount(row.merged.length)}
          </button>
        }
      />
      <Group
        label="Ignored by Git"
        total={row.ignored.length}
        items={paths(row.ignored)}
      />
      <Group
        label="Commits that no branch has"
        total={row.commitCount}
        items={row.commits.slice(0, NAMES_SHOWN).map(({ id, subject }) => (
          <span key={id} className="flex min-w-0 items-center gap-2">
            <GitCommitIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate" onMouseEnter={clipTitleFromText}>
              <span className="text-muted-foreground">{shortId(id)}</span>{" "}
              {subject}
            </span>
          </span>
        ))}
      />
      {isInProgressOnly(row) ? <p>{IN_PROGRESS_ONLY}</p> : null}
    </div>
  );
}

function Group({
  label,
  total,
  items,
  control,
}: {
  label: string;
  /** How many there are, which can be more than `items`. */
  total: number;
  /** The first {@link NAMES_SHOWN} at most. */
  items: ReactNode[];
  /** Shows and folds the names. */
  control?: ReactNode;
}) {
  const labelId = useId();
  if (total === 0) return null;
  const more = total - items.length;
  return (
    <div role="group" aria-labelledby={labelId}>
      <p id={labelId} className="text-[11px] text-muted-foreground">
        {label}
      </p>
      {control}
      {items.length > 0 ? (
        <ul className="space-y-0.5 pt-0.5">
          {items.map((item, i) => (
            <li key={i}>{item}</li>
          ))}
          {more > 0 ? (
            // Under the names, past their icons.
            <li className="pl-5.5 text-muted-foreground">and {more} more</li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

function IconLine({
  icon,
  children,
}: {
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2 border px-2.5 py-2 *:[svg]:mt-0.5 *:[svg]:size-3.5 *:[svg]:shrink-0">
      {icon}
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function ContinueStep({
  row,
  resume,
  titleId,
  isWriting,
  onBack,
  onSubmit,
}: {
  row: KeptResolve;
  resume: KeptResume;
  titleId: string;
  isWriting: boolean;
  onBack: () => void;
  onSubmit: (text: { title: string; body: string }) => Promise<void>;
}) {
  const form = useAppForm({
    defaultValues: continuePrefill(resume),
    onSubmit: ({ value }) =>
      onSubmit({ title: value.title.trim(), body: value.body }),
  });
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({
      disabled: isWriting,
      reason: ACT_PENDING_REASON,
      title: SUBMIT_HINT,
    });
  return (
    <form
      className="flex min-h-0 min-w-0 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!isWriting) void form.handleSubmit();
      }}
    >
      <DialogHeader>
        <DialogTitle className="pr-8">
          {CONTINUE_TITLE[resume.kind]}
        </DialogTitle>
        <DialogDescription>{continueIntro(row, resume)}</DialogDescription>
      </DialogHeader>
      <div className={cn(DIALOG_SCROLL, "relative min-h-0 flex-1 space-y-4")}>
        <form.AppField
          name="title"
          validators={{ onChange: ({ value }) => required(value) }}
        >
          {(field) => (
            <field.TextField id={titleId} label="Title" readOnly={isWriting} />
          )}
        </form.AppField>
        <form.AppField name="body">
          {(field) => (
            <field.TextareaField
              label="Description"
              rows={4}
              placeholder="Optional"
              readOnly={isWriting}
            />
          )}
        </form.AppField>
      </div>
      <DialogFooter>
        <DisabledReasonButton
          type="button"
          variant="outline"
          disabled={isWriting}
          reason={ACT_PENDING_REASON}
          onClick={onBack}
        >
          Back
        </DisabledReasonButton>
        <form.AppForm>
          <span
            className={cn("inline-flex", blockedReason && "cursor-not-allowed")}
            title={wrapperTitle}
          >
            <form.SubmitButton
              focusableWhenDisabled={!!blockedReason}
              disabled={isWriting}
              aria-describedby={describedBy}
              className={ARIA_DISABLED_CLASS}
            >
              Continue
            </form.SubmitButton>
            {blockedReason ? (
              <span id={reasonId} className="sr-only">
                {blockedReason}
              </span>
            ) : null}
          </span>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
