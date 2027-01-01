import { useSelector } from "@tanstack/react-store";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useDiscardGuard } from "@/components/use-discard-guard";
import type { BranchWish, SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import {
  failedText,
  isRefusedAs,
  nameBranch,
  ownBusy,
  toastFailed,
} from "@/features/agent/store/actions";
import {
  branchHold,
  openPullCreate,
} from "@/features/agent/store/branch-press";
import {
  closeAgentDialog,
  setDialogSubmitting,
  useAgentDialogs,
} from "@/features/agent/store/dialogs";
import { useIsFolderGone } from "@/features/agent/store/folders";
import { cutOffBy } from "@/features/agent/store/groups";
import { promptAhead } from "@/features/agent/store/prompt-closed";
import { useCommits } from "@/features/agent/store/use-commits";
import {
  CONTINUE,
  GENERATE_HELD,
  NAME_FIRST,
  NAME_REFUSED,
  nameText,
} from "@/features/agent/words/branch";
import { busyText } from "@/features/agent/words/status";
import { END_HOLD_REASON } from "@/features/agent/words/timeline";
import { useAppForm } from "@/lib/form";
import { useForgeStatus } from "@/lib/git/queries";
import { isSessionBranchName, sanitizeRefName } from "@/lib/git/ref-name";
import { savedProvider, shownProvider } from "@/lib/git/types";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { PR_NOUN } from "@/lib/pulls/pr-state";
import { useSettings } from "@/lib/settings/queries";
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

/** Gives a session's branch its name ahead of a pull request, and its commits their words. */
export function NameDialog(props: AgentDialogProps<"name">) {
  const summary = useDialogSession(props.dialog, props.open);
  return summary ? <NameForm {...props} summary={summary} /> : null;
}

function NameForm({
  dialog,
  open,
  onClosed,
  summary,
}: AgentDialogProps<"name"> & { summary: SessionSummary }) {
  const { id, repoPath, then: place } = dialog;
  const { workspace, kept } = summary;
  const isSubmitting = useAgentDialogs((s) => s.isSubmitting) && open;
  const titleId = useId();
  const popupRef = useRef<HTMLDivElement>(null);
  const { finalFocus } = useSessionReturn(popupRef);
  const forge = useForgeStatus(repoPath);
  const settings = useSettings();
  const shown = shownProvider(
    forge.data,
    savedProvider(settings.data?.recentRepos, repoPath),
  );

  // Without its folder there is no place to make one commit in.
  const isGone = useIsFolderGone(id);
  const asksCommits = !kept && !isGone && cutOffBy(summary) === null;
  const asked = useCommits(summary, {
    anew: true,
    isAsked: asksCommits && open,
  });
  const read = asksCommits
    ? asked
    : { commits: undefined, isReading: false, isFailed: false, inTurns: 0 };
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
  // It got its name elsewhere.
  const isOver =
    open && !isSubmitting && !isSessionBranchName(workspace.branch);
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
    isShown: true,
  });
  const generate = useDialogGenerate({
    opening: dialog,
    open,
    workspace,
    asksName: true,
    commits: hasWords ? commits : undefined,
    onName: (to) => edit({ name: to }),
    onWords: edit,
  });

  const sessionHold = useAgentStore((s) => {
    const busy = s.busy[id];
    if (busy) return busyText(busy);
    const why = branchHold(s, id);
    return why && END_HOLD_REASON[why].long;
  });
  const fieldHold = formHold(values, {
    nameProblem: name.problem,
    read,
    isGenerating: generate.isGenerating,
  });
  const hold = sessionHold ?? fieldHold?.reason ?? null;

  const [missed, setMissed] = useState<Pick<FormHold, "field"> | null>(null);
  const landed = useRef(missed);
  // Once its message is there, so that both come into view.
  useLayoutEffect(() => {
    if (!missed?.field || landed.current === missed) return;
    landed.current = missed;
    landOnField(missed.field === "name" ? name.id : titleId);
  }, [missed, name.id, titleId]);

  const isPressing = useRef(false);
  const press = async () => {
    if (!open || isPressing.current) return;
    if (hold !== null) {
      if (sessionHold === null) setMissed({ field: fieldHold?.field });
      return;
    }
    const join = joinOf(values, commits, summary);
    const wish: BranchWish = {
      branch: sanitizeRefName(name.value),
      ...(join && { join }),
    };
    // What was sent is the user's from here: the list can show the new name before the answer.
    change({
      name: name.value,
      ...(hasWords && shownWords(values, commits)),
    });
    failure.clear();
    isPressing.current = true;
    setDialogSubmitting(dialog, true);
    const isHere = () => useAgentDialogs.getState().dialog === dialog;
    try {
      const done = await ownBusy(id, "name", () => nameBranch(id, wish));
      if (done && isHere()) {
        closeAgentDialog(dialog);
        // Its focus return comes first, or it would take the next dialog's.
        await promptAhead();
        await openPullCreate(id, repoPath, place, done.branch);
      }
    } catch (why) {
      const say = () => toastFailed(NAME_REFUSED, wish, why);
      if (!isHere()) say();
      else if (isRefusedAs(why, "branchName")) {
        name.refuse(why);
        failure.show("", say);
      } else failure.show(failedText(NAME_REFUSED, wish, why), say);
    } finally {
      isPressing.current = false;
      setDialogSubmitting(dialog, false);
    }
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
    heldReason: isSubmitting ? GENERATE_HELD.name : null,
    requestClose: guard.requestClose,
  };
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
        initialFocus={() => document.getElementById(name.id)}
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
            <DialogTitle className="pr-8">{NAME_FIRST}</DialogTitle>
            <DialogDescription className="text-pretty">
              {nameText(
                place === "local" ? "pull request" : PR_NOUN[shown ?? "github"],
                !kept,
              )}
            </DialogDescription>
          </DialogHeader>
          <div
            className={cn(
              DIALOG_SCROLL,
              "relative flex min-h-0 flex-1 flex-col gap-4",
            )}
          >
            <BranchNameField
              name={name}
              onType={(to) => edit({ name: to })}
              {...fields}
            >
              <GenerateName {...generates} />
            </BranchNameField>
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
          </div>
          <form.AppForm>
            <DialogButtons
              label={CONTINUE}
              error={failure.text}
              hold={hold}
              onHeldPress={() => void press()}
              running={isSubmitting ? busyText("name") : null}
              onCancel={guard.requestClose}
            />
          </form.AppForm>
        </form>
      </DialogContent>
    </Dialog>
  );
}
