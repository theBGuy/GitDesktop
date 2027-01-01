import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useDiscardGuard } from "@/components/use-discard-guard";
import * as api from "@/features/agent/api";
import type { CommitWords, SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import {
  failedText,
  nameBranch,
  ownBusy,
  setBusy,
  toastFailed,
} from "@/features/agent/store/actions";
import {
  branchHold,
  readBranchesAnew,
} from "@/features/agent/store/branch-press";
import { branchRowOf } from "@/features/agent/store/branch-row";
import {
  closeAgentDialog,
  setDialogLead,
  setDialogSubmitting,
  useAgentDialogs,
} from "@/features/agent/store/dialogs";
import { useIsFolderGone } from "@/features/agent/store/folders";
import { cutOffBy } from "@/features/agent/store/groups";
import { rereadCommits, useCommits } from "@/features/agent/store/use-commits";
import {
  COUNTING_COMMITS,
  GENERATE_HELD,
  PUSH,
  PUSH_CHANGED,
  PUSH_FAILED_AFTER_JOIN,
  PUSH_REFUSED,
  PUSH_UNREAD,
  pushCommits,
  pushedText,
  pushText,
} from "@/features/agent/words/branch";
import { inWords } from "@/features/agent/words/copy";
import { busyText } from "@/features/agent/words/status";
import { END_HOLD_REASON } from "@/features/agent/words/timeline";
import {
  remotePlaceName,
  upstreamRemoteOf,
  usePushBranch,
} from "@/features/repository/use-push-branch";
import { useAppForm } from "@/lib/form";
import { branchesOptions, useForgeStatus } from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { usePrAuditByBranch } from "@/lib/pulls/audit";
import { PR_NOUN } from "@/lib/pulls/pr-state";
import { cancelledConfirmNotice } from "@/lib/stores/confirm-scope";
import { landedIn } from "@/lib/stores/notifications";
import { cn } from "@/lib/utils";
import type { AgentDialogProps } from "./AgentDialogs";
import { landOnField } from "./BranchNameField";
import {
  asksWords,
  BRANCH_FORM,
  type BranchForm,
  type CommitsPart,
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

/** Writes the commits' words, if there are any, and then sends the branch as it is after that.
 *  Null = it was sent. Else why not, "" where that was said already or its repository was left.
 *  Throws only what the words met, when nothing was sent. */
async function send({
  id,
  repoPath,
  tip,
  toldStaged,
  join,
  push,
  isHere,
  onJoined,
}: {
  id: string;
  repoPath: string;
  /** The newest commit that the dialog tells of. */
  tip: string | undefined;
  /** It tells of staged files. */
  toldStaged: boolean;
  join: CommitWords | undefined;
  push: ReturnType<typeof usePushBranch>["push"];
  isHere: () => boolean;
  onJoined: (join: CommitWords) => void;
}): Promise<string | null> {
  // What was changed in the folder since would go along in the one commit, and be sent at once.
  if (join) await nameBranch(id, {});
  // Only the engine can tell a rename from a branch that was begun anew under the old name.
  const now = await api.sessionCommits(id).catch(() => undefined);
  if (join && !isHere()) return "";
  if (!now) return PUSH_UNREAD;
  let name = now.branch;
  if (join) {
    if (now.tip !== tip || (now.staged && !toldStaged)) return PUSH_CHANGED;
    name = (await nameBranch(id, { join })).branch;
    onJoined(join);
    setBusy(id, "push");
  }
  const rows = await readBranchesAnew(repoPath);
  // The press asked for both, and its repository isn't on screen any more for the second.
  if (join && !isHere()) return "";
  const row = rows?.find((one) => one.name === name);
  if (!row || (row.session && row.session !== id)) return PUSH_UNREAD;
  // Somebody else sent them.
  if (row.upstream && !row.upstreamGone && row.upstreamAhead === 0) return null;
  const done = () => pushedText(row.upstreamAhead, row.name);
  return (await push(row, { done })) ? null : "";
}

/** Sends what a session added since the last push, as it is or as the one commit the user
 *  describes. */
export function PushDialog(props: AgentDialogProps<"push">) {
  const summary = useDialogSession(props.dialog, props.open);
  return summary ? <PushForm {...props} summary={summary} /> : null;
}

function PushForm({
  dialog,
  open,
  onClosed,
  summary,
}: AgentDialogProps<"push"> & { summary: SessionSummary }) {
  const { id, repoPath } = dialog;
  const { workspace, kept } = summary;
  const isSubmitting = useAgentDialogs((s) => s.isSubmitting) && open;
  const titleId = useId();
  const popupRef = useRef<HTMLDivElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const { finalFocus, leaveOpener } = useSessionReturn(popupRef);
  const queryClient = useQueryClient();
  const forge = useForgeStatus(repoPath);
  const { push, holdOf } = usePushBranch(repoPath);
  const audit = usePrAuditByBranch(repoPath, true, {
    parentOf: workspace.branch,
  }).get(workspace.branch);

  const list = useQuery({
    ...branchesOptions(repoPath),
    refetchOnMount: "always",
  });
  const listed = list.data && branchRowOf(list.data, summary);
  // As it was at the press while that runs, like the session.
  const [row, setRow] = useState<Branch | undefined>(listed);
  if (open && !isSubmitting && listed && listed !== row) setRow(listed);
  // Another window kept it, or what there was to send was sent.
  const isOver =
    open &&
    !isSubmitting &&
    (kept ||
      (list.isFetchedAfterMount &&
        row !== undefined &&
        row.upstream !== null &&
        !row.upstreamGone &&
        row.upstreamAhead === 0));
  const failure = usePressFailure(dialog, isOver);

  /** What became of the commits in a press that then sent nothing: theirs for good. */
  const [settled, setSettled] = useState<CommitsPart | null>(null);
  const isGone = useIsFolderGone(id);
  const asksCommits = settled === null && !isGone && cutOffBy(summary) === null;
  const asked = useCommits(summary, {
    anew: true,
    isAsked: asksCommits && open,
  });
  const read = asksCommits
    ? asked
    : { commits: undefined, isReading: false, isFailed: false, inTurns: 0 };
  const part = settled ?? commitsPart(read);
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
  /** A change of the user's, or one they asked for. */
  const edit = (to: Partial<BranchForm>) => {
    failure.clear();
    change(to);
  };
  const hasWords = asksWords(values.pick, part);
  const generate = useDialogGenerate({
    opening: dialog,
    open,
    workspace,
    asksName: false,
    commits: hasWords && settled === null ? commits : undefined,
    onName: () => undefined,
    onWords: edit,
  });

  const busy = useAgentStore((s) => s.busy[id]);
  const why = useAgentStore((s) => branchHold(s, id));
  const fieldHold =
    settled === null
      ? formHold(values, {
          nameProblem: null,
          read,
          isGenerating: generate.isGenerating,
        })
      : null;
  const hold =
    (busy && busyText(busy)) ??
    fieldHold?.reason ??
    (why && END_HOLD_REASON[why].long) ??
    (list.isFetchedAfterMount ? null : COUNTING_COMMITS) ??
    (row ? holdOf(row) : null);

  const [missed, setMissed] = useState<Pick<FormHold, "field"> | null>(null);
  const landed = useRef(missed);
  // Once its message is there, so that both come into view.
  useLayoutEffect(() => {
    if (!missed?.field || landed.current === missed) return;
    landed.current = missed;
    landOnField(titleId);
  }, [missed, titleId]);

  // The title comes once the commits are counted, before or after the dialog took the focus, and
  // gets it from a user who stayed where it was put.
  const isFirst = useRef(true);
  const leadToTitle = () => {
    const at = document.activeElement;
    if (!isFirst.current || !hasWords || !popupRef.current?.contains(at))
      return;
    isFirst.current = false;
    if (at === submitRef.current) landOnField(titleId);
  };
  useLayoutEffect(leadToTitle);

  const isPressing = useRef(false);
  const press = async () => {
    if (!open || isPressing.current) return;
    if (hold !== null) {
      if (fieldHold) setMissed({ field: fieldHold.field });
      return;
    }
    // A fetch can have landed since this was drawn, and nothing is rewritten for a push that
    // won't go.
    const now = branchRowOf(
      queryClient.getQueryData<Branch[]>(branchesOptions(repoPath).queryKey) ??
        [],
      summary,
    );
    const held = now ? holdOf(now) : PUSH_UNREAD;
    if (held !== null) {
      failure.show(held);
      return;
    }
    const join = settled ? undefined : joinOf(values, commits, summary);
    let hasJoined = settled !== null;
    if (hasWords) change(shownWords(values, commits));
    failure.clear();
    isPressing.current = true;
    setDialogSubmitting(dialog, true);
    const isHere = () => useAgentDialogs.getState().dialog === dialog;
    const outcome = await ownBusy(id, join ? "name" : "push", () =>
      send({
        id,
        repoPath,
        tip: commits?.tip,
        toldStaged: commits?.staged ?? false,
        join,
        push,
        isHere,
        onJoined: (words) => {
          hasJoined = true;
          if (commits)
            setSettled({
              type: "words",
              commits: { ...commits, count: 1, words },
            });
        },
      }),
    ).catch((failure: unknown) => ({ failure }));
    isPressing.current = false;
    const reread = rereadCommits(queryClient);
    if (outcome === null) {
      // The button goes once the branch list is read again, after this has closed.
      leaveOpener();
      closeAgentDialog(dialog);
      return;
    }
    if (typeof outcome === "string") {
      // They come before the next press, which compares with them.
      if (outcome === PUSH_CHANGED) await reread;
      const said = inWords(hasJoined ? PUSH_FAILED_AFTER_JOIN : "", outcome);
      if (isHere())
        failure.show(said, said === "" ? null : () => void toast.error(said));
      else if (said) toast.error(said);
      else if (join && !hasJoined) {
        const { away, closed } = landedIn(repoPath);
        toast.info(cancelledConfirmNotice(title, away, closed));
      }
    } else if (outcome) {
      const wish = { join };
      const say = () => toastFailed(PUSH_REFUSED, wish, outcome.failure);
      if (isHere())
        failure.show(failedText(PUSH_REFUSED, wish, outcome.failure), say);
      else say();
    }
    setDialogSubmitting(dialog, false);
  };

  const guard = useDiscardGuard({
    open,
    isDirty: () => {
      generate.forgetSetUp();
      return (
        !useAgentDialogs.getState().isSubmitting &&
        settled === null &&
        holdsTyping({ ...form.state.values, name: null }, "", commits)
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

  // Its branch on the remote is gone, which holds the press: nothing would be sent there.
  const hasNoPlace =
    row !== undefined && (row.upstream === null || row.upstreamGone);
  const title = row && !hasNoPlace ? pushCommits(row.upstreamAhead) : PUSH;
  useEffect(() => setDialogLead(dialog, title), [dialog, title]);
  const remote = (row && upstreamRemoteOf(row)) ?? "origin";
  const isOpenThere =
    // Its head is on origin, also of one that was opened to the fork's parent.
    remote === "origin" &&
    audit?.pull?.kind === "remote" &&
    (audit.state === "open" || audit.state === "draft");
  const [before, after] = pushText({
    count: row?.upstreamAhead ?? 0,
    place: remotePlaceName(remote, forge.data),
    pull: isOpenThere
      ? {
          noun: PR_NOUN[forge.data?.provider ?? "github"],
          label: audit.label,
        }
      : null,
  });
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
        onFocus={leadToTitle}
        onKeyDown={(e) => {
          chord.onKeyDown(e);
          if (hold !== null && isEnterInField(e)) void press();
        }}
        initialFocus={() =>
          document.getElementById(titleId) ?? submitRef.current
        }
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
            <DialogTitle className="pr-8">{title}</DialogTitle>
            {!hasNoPlace && (
              <DialogDescription className="text-pretty">
                {before}
                <span className="font-mono wrap-break-word text-foreground">
                  {row?.name ?? workspace.branch}
                </span>
                {after}
              </DialogDescription>
            )}
          </DialogHeader>
          <div
            className={cn(
              DIALOG_SCROLL,
              "relative flex min-h-0 flex-1 flex-col gap-4 empty:hidden",
            )}
          >
            <CommitWordsFields
              titleId={titleId}
              part={part}
              form={values}
              onChange={edit}
              takesStaged={
                settled === null && takesStaged(values, commits, summary)
              }
              wasPressed={missed !== null}
              // What fades out shows what was sent, and so do words that are the commit's by now.
              readOnly={isSubmitting || !open || settled !== null}
            >
              {settled === null && (
                <GenerateWords
                  generate={generate}
                  hint={chord.hint}
                  heldReason={isSubmitting ? GENERATE_HELD.push : null}
                  requestClose={guard.requestClose}
                />
              )}
            </CommitWordsFields>
          </div>
          <form.AppForm>
            <DialogButtons
              label={PUSH}
              error={failure.text}
              hold={hold}
              onHeldPress={() => void press()}
              // A press that stopped has no mark any more while it counts again.
              running={
                isSubmitting
                  ? ((busy && busyText(busy)) ?? COUNTING_COMMITS)
                  : null
              }
              onCancel={guard.requestClose}
              submitRef={submitRef}
            />
          </form.AppForm>
        </form>
      </DialogContent>
    </Dialog>
  );
}
