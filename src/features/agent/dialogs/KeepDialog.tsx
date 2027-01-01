import { WarningIcon } from "@phosphor-icons/react";
import { useSelector } from "@tanstack/react-store";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useDiscardGuard } from "@/components/use-discard-guard";
import type { SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import {
  allIgnored,
  failedText,
  type KeepHow,
  keep,
  keepTitle,
  lookToKeep,
  ownBusy,
  toastFailed,
} from "@/features/agent/store/actions";
import {
  closeAgentDialog,
  type KeepAsk,
  setDialogSubmitting,
  useAgentDialogs,
} from "@/features/agent/store/dialogs";
import { useIsFolderGone } from "@/features/agent/store/folders";
import { cutOffBy, endReason, heldFor } from "@/features/agent/store/groups";
import {
  type CommitsRead,
  useCommits,
} from "@/features/agent/store/use-commits";
import {
  discardOthersLabel,
  GENERATE_HELD,
  KEEP_BUTTON,
  KEEP_TEXT,
  KEEP_TEXT_NAMED,
  LOOKING_FOR_IGNORED,
  notKeptBut,
  OTHERS_CHANGED,
  othersGo,
} from "@/features/agent/words/branch";
import { COMMIT_REFUSED, keepLoss } from "@/features/agent/words/copy";
import { busyText } from "@/features/agent/words/status";
import { endHoldText } from "@/features/agent/words/timeline";
import { useAppForm } from "@/lib/form";
import { isSessionBranchName, sanitizeRefName } from "@/lib/git/ref-name";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { cn } from "@/lib/utils";
import type { AgentDialogProps } from "./AgentDialogs";
import {
  BranchNameField,
  GenerateName,
  landOnField,
  useBranchName,
} from "./BranchNameField";
import {
  asksWords,
  BRANCH_FORM,
  type BranchForm,
  commitsPart,
  type FormHold,
  formHold,
  holdsTyping,
  joinOf,
  shownWords,
  takesStaged,
} from "./branch-form";
import { CommitWordsFields, GenerateWords } from "./CommitWordsFields";
import { DialogButtons } from "./DialogButtons";
import {
  isEnterInField,
  useDialogSession,
  usePressFailure,
  useSessionReturn,
} from "./dialog-session";
import { useDialogGenerate } from "./use-dialog-generate";

const NOT_ASKED: CommitsRead = {
  commits: undefined,
  isReading: false,
  isFailed: false,
  inTurns: 0,
};

/** One look at what would go, and whether the others in it are ticked. */
interface Look {
  /** The end of the turn it was taken after. */
  at: string;
  ask: KeepAsk;
  isTicked: boolean;
}

/** A tick is for the sessions it was set for, and for what they had done by then: another one
 *  or another turn takes it away, one less doesn't. */
const lookedAgain = (was: Look | null, at: string, ask: KeepAsk): Look => ({
  at,
  ask,
  isTicked:
    was !== null &&
    was.isTicked &&
    ask.others.every(({ summary: { id }, did }) =>
      was.ask.others.some((one) => one.summary.id === id && one.did === did),
    ),
});

/** Keeps a session: what its branch is called, what becomes of its commits, and what goes. */
export function KeepDialog(props: AgentDialogProps<"keep">) {
  const summary = useDialogSession(props.dialog, props.open);
  return summary ? <KeepForm {...props} summary={summary} /> : null;
}

function KeepForm({
  dialog,
  open,
  onClosed,
  summary,
}: AgentDialogProps<"keep"> & { summary: SessionSummary }) {
  const { id, repoPath } = dialog;
  const { workspace, last, kept } = summary;
  const isSubmitting = useAgentDialogs((s) => s.isSubmitting) && open;
  const [title] = useState(() => keepTitle(id));
  const titleId = useId();
  const othersId = useId();
  const othersRef = useRef<HTMLParagraphElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { finalFocus } = useSessionReturn(popupRef);

  // What would go, looked at when the dialog opens and again after every turn.
  const at = String(last?.endedAt);
  const [look, setLook] = useState<Look | null>(
    dialog.shown ? { at, ask: dialog.shown, isTicked: false } : null,
  );
  const isLooking = look?.at !== at;
  useEffect(() => {
    if (!isLooking) return;
    let isOver = false;
    void lookToKeep(id).then((ask) => {
      if (ask && !isOver) setLook((was) => lookedAgain(was, at, ask));
    });
    return () => {
      isOver = true;
    };
  }, [isLooking, id, at]);
  const ask = look?.ask;
  const others = ask?.others ?? [];
  const isTicked = look?.isTicked ?? false;
  const discards = isTicked && others.length > 0;
  const loss = ask ? keepLoss(ask.ignored, ask.isNews) : "";

  const filesOnly = ask?.filesOnly ?? false;
  const asksName = isSessionBranchName(workspace.branch) && !filesOnly;
  // A name given elsewhere takes the name field away, not the words typed beside it.
  const [beganUnnamed] = useState(() => isSessionBranchName(workspace.branch));
  // A folder that is gone, or what is left of one, is no place to make one commit in.
  const isGone = useIsFolderGone(id);
  const asksCommits =
    beganUnnamed && !filesOnly && !isGone && cutOffBy(summary) === null;
  const asked = useCommits(summary, {
    anew: true,
    isAsked: asksCommits && open,
  });
  const read = asksCommits ? asked : NOT_ASKED;
  const part = commitsPart(read);
  const commits = part.type === "words" ? part.commits : undefined;

  const form = useAppForm({
    defaultValues: BRANCH_FORM,
    onSubmit: () => press(),
  });
  const values = useSelector(form.store, (s) => s.values);
  const change = (to: Partial<BranchForm>) => {
    for (const [key, value] of Object.entries(to))
      form.setFieldValue(key as keyof BranchForm, value as never);
  };
  // Another window kept it.
  const isOver = open && !isSubmitting && kept;
  const failure = usePressFailure(dialog, isOver);
  /** A change of the user's, or one they asked for. */
  const edit = (to: Partial<BranchForm>) => {
    failure.clear();
    change(to);
  };
  const hasWords = asksWords(values.pick, part);
  const name = useBranchName({
    repoPath,
    branch: workspace.branch,
    title: summary.title,
    typed: values.name,
    isShown: asksName,
  });
  const generate = useDialogGenerate({
    opening: dialog,
    open,
    workspace,
    asksName,
    commits: hasWords ? commits : undefined,
    onName: (to) => edit({ name: to }),
    onWords: edit,
  });

  const sessionHold = useAgentStore((s) => {
    const busy = s.busy[id];
    if (busy) return busyText(busy);
    const reason = endReason(s, id);
    return reason && endHoldText(reason, heldFor(s, id, reason)).long;
  });
  const fieldHold = formHold(values, {
    nameProblem: name.problem,
    read,
    isGenerating: generate.isGenerating,
  });
  const hold =
    sessionHold ??
    fieldHold?.reason ??
    (isLooking ? LOOKING_FOR_IGNORED : null);

  const [missed, setMissed] = useState<Pick<FormHold, "field"> | null>(null);
  const landed = useRef(missed);
  // Once its message is there, so that both come into view.
  useLayoutEffect(() => {
    if (!missed?.field || landed.current === missed) return;
    landed.current = missed;
    landOnField(missed.field === "name" ? name.id : titleId);
  }, [missed, name.id, titleId]);

  const isPressing = useRef(false);
  /** What a press that kept nothing did to the branch all the same. */
  const settled = useRef<Parameters<typeof notKeptBut>[0] | null>(null);
  const saySettled = () => {
    const words = settled.current && notKeptBut(settled.current);
    settled.current = null;
    if (words) toast.info(words);
  };
  const onClose = useEffectEvent(() => {
    const now = useAgentStore.getState().summaries[id];
    // A press that still runs says it at its end.
    if (now && !now.kept && !isPressing.current) saySettled();
  });
  const isClosing = !open;
  useEffect(() => {
    if (isClosing) onClose();
  }, [isClosing]);

  const press = async () => {
    if (!open || isPressing.current) return;
    if (hold !== null || !ask) {
      if (sessionHold === null) setMissed({ field: fieldHold?.field });
      return;
    }
    const join = joinOf(values, commits, summary);
    const how: KeepHow = {
      wish: {
        ...(asksName && { branch: sanitizeRefName(name.value) }),
        ...(join && { join }),
      },
      discardOthers: discards,
    };
    // What was sent is the user's from here: the list can show the new name before the answer.
    change({
      ...(asksName && { name: name.value }),
      ...(hasWords && shownWords(values, commits)),
    });
    failure.clear();
    isPressing.current = true;
    setDialogSubmitting(dialog, true);
    const answer = await ownBusy(id, "keep", () =>
      keep(id, how, { ...ask, wasAsked: true }),
    );
    isPressing.current = false;
    if (answer?.type === "kept") {
      settled.current = null;
      closeAgentDialog(dialog);
      return;
    }
    const isHere = useAgentDialogs.getState().dialog === dialog;
    if (answer?.type === "asksAgain") {
      if (answer.ask.filesOnly)
        settled.current ??= {
          named: how.wish.branch,
          joined: join !== undefined,
        };
      if (discards && answer.ask.others.length < others.length)
        failure.show(OTHERS_CHANGED);
      setLook((was) => lookedAgain(was, at, answer.ask));
    } else if (answer && answer.error !== null) {
      const { error } = answer;
      const say = () => toastFailed(COMMIT_REFUSED, how.wish, error);
      if (!isHere) say();
      else if (answer.underName && asksName) {
        name.refuse(error);
        failure.show("", say);
      } else failure.show(failedText(COMMIT_REFUSED, how.wish, error), say);
    }
    if (isHere) setDialogSubmitting(dialog, false);
    else saySettled();
  };

  const guard = useDiscardGuard({
    open,
    isDirty: () => {
      generate.forgetSetUp();
      return (
        !useAgentDialogs.getState().isSubmitting &&
        holdsTyping(
          {
            ...form.state.values,
            ...(!asksName && { name: null }),
            ...(!asksCommits && { title: null, description: null }),
          },
          name.started,
          commits,
        )
      );
    },
    prompt: { kind: "draft" },
    onDiscard: generate.cancel,
    onOpenChange: (next, details) => {
      if (!next) generate.leave(details);
    },
  });
  const chord = useGenerateChord({
    enabled: () => generate.canRun() && !isSubmitting,
    run: generate.run,
  });

  const fields = {
    wasPressed: missed !== null,
    // What fades out shows what was sent, too.
    readOnly: isSubmitting || !open,
  };
  const generates = {
    generate,
    hint: chord.hint,
    heldReason: isSubmitting ? GENERATE_HELD.keep : null,
    requestClose: guard.requestClose,
  };
  const goes = discards ? "others" : loss ? "files" : "nothing";
  return (
    <Dialog
      open={open}
      onOpenChange={guard.onOpenChange}
      onOpenChangeComplete={(isOpen) => {
        if (!isOpen) onClosed();
      }}
    >
      <DialogContent
        ref={popupRef}
        className="flex max-h-[85vh] flex-col"
        onKeyDown={(e) => {
          chord.onKeyDown(e);
          if (hold !== null && isEnterInField(e)) void press();
        }}
        // Not on a press that deletes, nor on one that may turn out to.
        initialFocus={() => {
          if (asksName) return document.getElementById(name.id);
          return isLooking || goes !== "nothing"
            ? cancelRef.current
            : submitRef.current;
        }}
        finalFocus={finalFocus}
      >
        <form
          ref={generate.hostRef}
          className="flex min-h-0 flex-1 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="pr-8 wrap-break-word">{title}</DialogTitle>
            <DialogDescription className="text-pretty">
              {asksName ? (
                KEEP_TEXT
              ) : (
                <>
                  {KEEP_TEXT_NAMED[0]}
                  <span className="font-mono wrap-break-word text-foreground">
                    {workspace.branch}
                  </span>
                  {KEEP_TEXT_NAMED[1]}
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <div
            className={cn(
              DIALOG_SCROLL,
              "relative flex min-h-0 flex-1 flex-col gap-4",
            )}
          >
            {asksName && (
              <BranchNameField
                name={name}
                onType={(to) => edit({ name: to })}
                {...fields}
              >
                <GenerateName {...generates} />
              </BranchNameField>
            )}
            <CommitWordsFields
              titleId={titleId}
              part={part}
              form={values}
              onChange={edit}
              takesStaged={takesStaged(values, commits, summary)}
              {...fields}
            >
              <GenerateWords {...generates} />
            </CommitWordsFields>
            {/* Always there, so that what appears in it is read out. */}
            <div role="status" className={loss ? undefined : "-mt-4"}>
              {loss && (
                <p className="flex items-start gap-2">
                  <WarningIcon
                    aria-hidden
                    className="mt-0.5 size-3.5 shrink-0 text-warning"
                  />
                  <span className="min-w-0 text-pretty wrap-break-word">
                    {loss}
                  </span>
                </p>
              )}
            </div>
            {ask && others.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <label className="flex items-center gap-2">
                  <Checkbox
                    checked={isTicked}
                    onCheckedChange={(next) => {
                      setLook((was) => was && { ...was, isTicked: next });
                      // It can be below the fold, and the button deletes from here on.
                      if (next)
                        othersRef.current?.scrollIntoView({ block: "nearest" });
                    }}
                    readOnly={isSubmitting}
                    aria-describedby={othersId}
                  />
                  {discardOthersLabel(others.length)}
                </label>
                <p
                  ref={othersRef}
                  id={othersId}
                  className="pl-6 text-pretty wrap-break-word text-muted-foreground"
                >
                  {othersGo({
                    count: others.length,
                    hasNamed: others.some(
                      ({ summary: { workspace: theirs } }) =>
                        theirs.mode === "worktree" &&
                        !isSessionBranchName(theirs.branch),
                    ),
                    beside: ask.beside,
                    aside: ask.aside,
                    ignored: allIgnored(
                      ask.said.filter((one) => one.id !== id),
                    ),
                    isNews: ask.isNews && !loss,
                  })}
                </p>
              </div>
            )}
          </div>
          <form.AppForm>
            <DialogButtons
              label={KEEP_BUTTON[goes]}
              isDestructive={goes !== "nothing"}
              error={failure.text}
              hold={hold}
              onHeldPress={() => void press()}
              running={isSubmitting ? busyText("keep") : null}
              onCancel={guard.requestClose}
              submitRef={submitRef}
              cancelRef={cancelRef}
            />
          </form.AppForm>
        </form>
      </DialogContent>
    </Dialog>
  );
}
