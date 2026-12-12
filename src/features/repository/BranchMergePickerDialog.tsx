import {
  CheckIcon,
  InfoIcon,
  LightningIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { SelectClipText } from "@/components/select-clip-text";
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
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { clipTitleFromText } from "@/lib/clip-title";
import {
  noSharedHistoryTitle,
  replayCommitsLabel,
  SHALLOW_HISTORY_HINT,
} from "@/lib/error-summary";
import type { MergeConflictStrategy } from "@/lib/git/api";
import {
  mergeAncestryOptions,
  mergePreviewOptions,
  repoKeys,
  repoStatusOptions,
  repoStatusPoll,
  useMergeAncestry,
  useMergePreview,
} from "@/lib/git/queries";
import type {
  Branch,
  BranchAncestry,
  BranchMergePreview,
  RebasePin,
  RepoStatus,
} from "@/lib/git/types";
import { useConfirm } from "@/lib/stores/confirm";
import { refuseIfSwitched } from "@/lib/stores/notifications";
import { isAppError } from "@/lib/tauri/invoke";
import { useRetained } from "@/lib/use-retained";

export type PickerMode = "merge" | "squash" | "rebase";

/** Advanced merge options; `strategy` is meaningful only for a regular merge. */
export interface MergeRunOptions {
  noFf: boolean;
  strategy: MergeConflictStrategy;
}

const PICKER_COPY: Record<
  PickerMode,
  { title: (current: string) => string; description: string; action: string }
> = {
  merge: {
    title: (c) => `Merge into ${c}`,
    description: "Merge conflicts, if any, will appear in the changes list.",
    action: "Merge",
  },
  squash: {
    title: (c) => `Squash and merge into ${c}`,
    description:
      "Combines the selected branch's changes into staged changes for a single commit.",
    action: "Squash and merge",
  },
  rebase: {
    title: (c) => `Rebase ${c} onto`,
    description:
      "Replays your branch's commits on top of the selected branch, each rewritten with a new commit id. A conflict pauses the rebase so you can resolve it, then continue or abort.",
    action: "Rebase",
  },
};

/** Labels for the on-conflict select — without them Base UI shows the raw value
 *  ("theirs") in the trigger; the popup renders from this map too, so the two
 *  can never drift. */
const CONFLICT_STRATEGY_ITEMS: Record<MergeConflictStrategy, string> = {
  none: "Stop and let me resolve",
  ours: "Prefer current branch",
  theirs: "Prefer incoming branch",
};

type NoSharedHistoryKind = "merge" | "mergeAllowed" | "rebase";

/** The preview line for a pick that shares no history with HEAD: by mode, and
 *  for Merge by whether the run the dialog would make joins the two
 *  (`mergeJoins`: HEAD's merge options plus the dialog's own merge-commit
 *  option). */
const NO_SHARED_HISTORY_LINE: Record<NoSharedHistoryKind, string> = {
  merge: "No shared history — Git won't merge these branches",
  mergeAllowed: "No shared history — your merge options let Git join them",
  rebase: "No shared history — rebasing replays every commit onto it",
};

const CHECK_FAILED_MESSAGE =
  "Couldn't check whether these branches share history — try again.";
/** What a dropped press didn't do, in the clauses the switcher's run uses. */
const NOTHING_DONE: Record<"merge" | "rebase", string> = {
  merge: "nothing was merged",
  rebase: "nothing was rebased",
};
const HEAD_MOVED_MESSAGE: Record<"merge" | "rebase", string> = {
  merge: `HEAD moved while the dialog was open — ${NOTHING_DONE.merge}.`,
  rebase: `HEAD moved while the dialog was open — ${NOTHING_DONE.rebase}.`,
};

type AncestryRefusal = Extract<BranchAncestry["status"], "unborn" | "missing">;

/** The two ancestry answers that leave nothing a Rebase could do, named from
 *  the press-time current-branch label and pick. A run's `onto-missing`
 *  refusal also uses `missing`, after the picker closed, with an empty label
 *  (that sentence names only the pick). */
const ANCESTRY_REFUSAL: Record<
  AncestryRefusal,
  (current: string, branch: string) => string
> = {
  unborn: (current) =>
    `${current} has no commits yet, so there's nothing to rebase.`,
  missing: (_, branch) => `${branch} no longer exists. Pick another branch.`,
};

const isAncestryRefusal = (status: string): status is AncestryRefusal =>
  Object.hasOwn(ANCESTRY_REFUSAL, status);

/** Whether an "unrelated" answer's `pin` has the shape a run can send back. */
const isRebasePin = (pin: unknown): pin is RebasePin => {
  if (typeof pin !== "object" || pin === null) return false;
  const p = pin as Record<string, unknown>;
  return (
    (p.headBranch === null || typeof p.headBranch === "string") &&
    typeof p.headTip === "string" &&
    p.headTip !== "" &&
    typeof p.ontoTip === "string" &&
    p.ontoTip !== ""
  );
};

/** A pinned rebase's refusal is the WHOLE message, the marker and its reason
 *  (Rust's `REBASE_PIN_STALE`, git/ops.rs) — keep the literal in step. Anchored:
 *  git's conflict report can quote a commit subject that names the marker. */
const REBASE_PIN_STALE_RE = /^REBASE_PIN_STALE:([a-z-]+)$/;

type RebasePinStale = "head" | "onto-moved" | "onto-missing";

/** Each pinned-rebase refusal's toast, named from the picked branch. */
const REBASE_PIN_REFUSAL: Record<
  RebasePinStale,
  { kind: "info" | "error"; text: (branch: string) => string }
> = {
  head: { kind: "info", text: () => HEAD_MOVED_MESSAGE.rebase },
  "onto-moved": {
    kind: "info",
    text: (branch) =>
      `${branch} changed while the dialog was open — ${NOTHING_DONE.rebase}.`,
  },
  "onto-missing": {
    kind: "error",
    text: (branch) => ANCESTRY_REFUSAL.missing("", branch),
  },
};

/** Toasts a confirmed Rebase's stale-pin refusal and returns true; any other
 *  error, an unknown reason included, returns false with nothing shown. The
 *  refusal is an ordinary `command` error whose message is the marker alone. */
export function toastRebasePinRefusal(e: unknown, branch: string): boolean {
  if (!isAppError(e) || e.kind !== "command") return false;
  const reason = REBASE_PIN_STALE_RE.exec(e.message)?.[1];
  if (reason === undefined || !Object.hasOwn(REBASE_PIN_REFUSAL, reason))
    return false;
  const refusal = REBASE_PIN_REFUSAL[reason as RebasePinStale];
  toast[refusal.kind](refusal.text(branch));
  return true;
}

/** Whether the merge the dialog would run joins an "unrelated" pick: HEAD's
 *  merge options must allow unrelated histories, and a fast-forward-only policy
 *  refuses unless `noFf` (the option the run passes as `--no-ff`) overrides it.
 *  The one reader of the two fields, for render and the press alike. */
function mergeJoins(p: BranchMergePreview, noFf: boolean): boolean {
  return p.mergeAllowed === true && !(p.mergeFfOnly === true && !noFf);
}

function NoSharedHistoryLine({ kind }: { kind: NoSharedHistoryKind }) {
  return (
    <span className="flex items-start gap-1.5 text-warning">
      <WarningIcon className="mt-px size-3.5 shrink-0" />
      <span>{NO_SHARED_HISTORY_LINE[kind]}</span>
    </span>
  );
}

/** HEAD's branch and commit, the only part of the status the preview key reads,
 *  so a status poll that changes nothing else never re-renders the picker,
 *  which stays mounted while closed. */
function selectHeadIdentity(status: RepoStatus) {
  return { name: status.branch.name, oid: status.branch.oid };
}

/**
 * The merge / squash / rebase picker. Open when `mode` is set (null = closed).
 * Owns the selected branch, the advanced merge options (merge mode only), the
 * in-memory merge preview (merge mode) and the shared-history read (rebase
 * mode); the switcher owns the merge/rebase mutations (they feed its `busy`
 * gate) and runs them via `onRun`. On open it seeds the branch to the first
 * available and resets the options. A pick that shares no history with HEAD
 * holds Merge with its reason unless the merge the dialog would run joins them
 * (`mergeJoins`: HEAD's merge options with this dialog's merge-commit option,
 * which a toggle re-judges without a new read), and Rebase asks before it
 * replays every commit onto it; a Rebase whose check can't answer runs nothing.
 */
export function BranchMergePickerDialog({
  repoPath,
  mode,
  onClose,
  onRun,
  otherBranches,
  currentLabel,
}: {
  repoPath: string;
  mode: PickerMode | null;
  onClose: () => void;
  onRun: (
    mode: PickerMode,
    branch: string,
    options: MergeRunOptions,
    pin?: RebasePin,
  ) => void;
  otherBranches: Branch[];
  currentLabel: string;
}) {
  const queryClient = useQueryClient();
  const [pickerBranch, setPickerBranch] = useState("");
  const shownMode = useRetained(mode);
  const branchSelectId = useId();
  const conflictSelectId = useId();
  // Advanced merge options (merge mode only).
  const [mergeNoFf, setMergeNoFf] = useState(false);
  const [mergeStrategy, setMergeStrategy] =
    useState<MergeConflictStrategy>("none");
  // The preview is keyed on HEAD's branch and commit, so a verdict never
  // renders for a HEAD other than the one it was read under.
  const head = useQuery({
    ...repoStatusOptions(repoPath),
    ...repoStatusPoll,
    select: selectHeadIdentity,
  }).data;
  // In-memory prediction for the selected branch, while the merge picker is
  // open.
  const mergePreview = useMergePreview(
    repoPath,
    pickerBranch,
    mergeStrategy,
    head,
    mode === "merge",
  );
  // Rebase reads only whether the two share history: it predicts no merge.
  const ancestry = useMergeAncestry(
    repoPath,
    pickerBranch,
    head,
    mode === "rebase",
  );
  // The press waiting on a fresh verdict, `asking` while its Rebase confirm is
  // up. Cleared on every close, mode change, new pick, option change, repository
  // change and unmount, so a read settling after one of those finds another
  // object (or none) and does nothing.
  const press = useRef<{ asking: boolean; repo: string } | null>(null);

  const seedOnOpen = useEffectEvent(() => {
    setPickerBranch(otherBranches[0]?.name ?? "");
    setMergeNoFf(false);
    setMergeStrategy("none");
  });
  useEffect(() => {
    press.current = null;
    if (mode !== null) seedOnOpen();
  }, [mode]);
  useEffect(
    () => () => {
      press.current = null;
    },
    [],
  );
  // `stillOwn` reads the live repository, which a switch away and back passes
  // again, so the switch itself drops the press. A switch and return inside one
  // commit never changes this prop, and then no switch was visible either.
  useEffect(() => {
    if (press.current !== null && press.current.repo !== repoPath)
      press.current = null;
  }, [repoPath]);

  const shownPreview = shownMode === "merge" ? mergePreview.data : undefined;
  const mergeUnrelated = shownPreview?.status === "unrelated";
  // Judged with the live merge-commit option, which is not in the read's key.
  const mergeJoinable =
    shownPreview?.status === "unrelated" && mergeJoins(shownPreview, mergeNoFf);
  const mergeHeld = mergeUnrelated && !mergeJoinable;
  const rebaseUnrelated =
    shownMode === "rebase" && ancestry.data?.status === "unrelated";

  function mergeHeldReason(): string | undefined {
    if (!mergeHeld) return undefined;
    const title = noSharedHistoryTitle(currentLabel, pickerBranch);
    return mergePreview.data?.shallow === true
      ? `${title}. ${SHALLOW_HISTORY_HINT}`
      : title;
  }

  /** HEAD as the status cache holds it now: a continuation reads the live
   *  identity, never the one its render closed over. */
  function liveHead(repo: string) {
    return queryClient.getQueryData<RepoStatus>(repoKeys.status(repo))?.branch;
  }

  /** Whether HEAD left the identity a press read its verdict under, toasting
   *  that nothing was merged or rebased. `git_merge` and a related Rebase take
   *  no expected tip, so that identity is the one pin the dialog holds for
   *  them; a confirmed Rebase also sends the verdict's pin, which the backend
   *  re-checks under its lock. */
  function headMoved(
    repo: string,
    pressHead: RepoStatus["branch"],
    runMode: "merge" | "rebase",
  ) {
    const now = liveHead(repo);
    if (now?.name === pressHead.name && now?.oid === pressHead.oid)
      return false;
    toast.info(HEAD_MOVED_MESSAGE[runMode]);
    return true;
  }

  // Squash runs at once. Merge trusts a cached related verdict for the live key,
  // since a stale one only reaches git's own named refusal; without one, and for
  // Rebase always (a stale verdict there is a silent replay), it awaits a fresh
  // verdict, joining a read already in flight on the key.
  async function runPicker() {
    if (!mode || !pickerBranch || press.current) return;
    const runMode = mode;
    const branch = pickerBranch;
    const options: MergeRunOptions = {
      noFf: mergeNoFf,
      strategy: mergeStrategy,
    };
    if (runMode === "squash") {
      onRun(runMode, branch, options);
      return;
    }
    const repo = repoPath;
    const current = currentLabel;
    const pressHead = liveHead(repo);
    if (runMode === "merge" && pressHead) {
      const cached = queryClient.getQueryData(
        mergePreviewOptions(repo, branch, options.strategy, pressHead).queryKey,
      );
      if (cached && cached.status !== "unrelated") {
        onRun(runMode, branch, options);
        return;
      }
    }
    const own = { asking: false, repo };
    press.current = own;
    // A repository switch says nothing was done; any other drop (close, mode,
    // pick or option change, unmount) is the user's own newer input, so silent.
    const stillOwn = () =>
      !refuseIfSwitched(repo, NOTHING_DONE[runMode]) && press.current === own;
    try {
      if (runMode === "merge") {
        const verdict = pressHead
          ? await queryClient
              .fetchQuery({
                ...mergePreviewOptions(
                  repo,
                  branch,
                  options.strategy,
                  pressHead,
                ),
                staleTime: 0,
              })
              .catch(() => undefined)
          : undefined;
        if (!stillOwn()) return;
        // A verdict read while HEAD moved describes neither HEAD for certain.
        if (pressHead && headMoved(repo, pressHead, "merge")) return;
        // Git refuses an unrelated merge itself, so only an answered verdict
        // stops here, judged with the press's options: the one now cached for
        // this key holds the button under the same options, since a toggle
        // drops the press.
        if (
          verdict?.status === "unrelated" &&
          !mergeJoins(verdict, options.noFf)
        )
          return;
        onRun(runMode, branch, options);
        return;
      }
      const verdict = pressHead
        ? await queryClient
            .fetchQuery({
              ...mergeAncestryOptions(repo, branch, pressHead),
              staleTime: 0,
            })
            .catch(() => undefined)
        : undefined;
      if (!stillOwn()) return;
      // Fails closed: a rebase onto a history it couldn't check is the silent
      // replay this read exists to catch, and a status this build doesn't name
      // is no answer either.
      if (
        !pressHead ||
        !verdict ||
        !(
          verdict.status === "related" ||
          verdict.status === "unrelated" ||
          isAncestryRefusal(verdict.status)
        )
      ) {
        toast.error(CHECK_FAILED_MESSAGE);
        return;
      }
      if (headMoved(repo, pressHead, "rebase")) return;
      // Only now: each sentence is true of the HEAD the verdict was read under.
      if (isAncestryRefusal(verdict.status)) {
        toast.error(ANCESTRY_REFUSAL[verdict.status](current, branch));
        return;
      }
      if (verdict.status === "related") {
        onRun(runMode, branch, options);
        return;
      }
      // The run sends this pin back for the backend to re-check, so it must
      // name the HEAD the dialog labelled its confirm with.
      const pin = verdict.pin;
      if (!isRebasePin(pin)) {
        toast.error(CHECK_FAILED_MESSAGE);
        return;
      }
      if (pin.headBranch !== pressHead.name || pin.headTip !== pressHead.oid) {
        toast.info(HEAD_MOVED_MESSAGE.rebase);
        // The status cache is behind the backend here: re-read it so the
        // dialog relabels before the next poll.
        void queryClient.invalidateQueries({ queryKey: repoKeys.status(repo) });
        return;
      }
      const count = verdict.replayCount;
      if (count === undefined || !Number.isInteger(count) || count < 1) {
        toast.error(
          "Couldn't count the commits a rebase would replay — try again.",
        );
        return;
      }
      const replays =
        count === 1
          ? `Rebasing replays your 1 commit on ${current} onto it.`
          : `Rebasing replays all ${count} commits on ${current} onto it.`;
      const body = `${branch} has no commit in common with ${current}. ${replays}`;
      own.asking = true;
      let ok = false;
      try {
        ok = await useConfirm.getState().ask({
          title: noSharedHistoryTitle(current, branch),
          body:
            verdict.shallow === true ? `${body} ${SHALLOW_HISTORY_HINT}` : body,
          confirmLabel: replayCommitsLabel(count),
          confirmVariant: "default",
        });
      } finally {
        own.asking = false;
      }
      if (!ok || !stillOwn() || headMoved(repo, pressHead, "rebase")) return;
      onRun(runMode, branch, options, pin);
    } finally {
      if (press.current === own) press.current = null;
    }
  }

  // The merge picker's in-memory conflict prediction, as a calm status line.
  function renderMergePreview() {
    if (mergePreview.isFetching) {
      return (
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <Spinner className="size-3" /> Checking…
        </span>
      );
    }
    const p = mergePreview.data;
    if (!p || p.status === "unknown") return null;
    if (p.status === "unrelated")
      return (
        <NoSharedHistoryLine kind={mergeJoinable ? "mergeAllowed" : "merge"} />
      );
    if (p.status === "fast-forward") {
      // --no-ff suppresses the fast-forward, so reflect that when it's ticked.
      return mergeNoFf ? (
        <span className="flex items-center gap-1.5 text-info">
          <InfoIcon className="size-3.5 shrink-0" /> Fast-forward available —
          will create a merge commit
        </span>
      ) : (
        <span className="flex items-center gap-1.5 text-info">
          <LightningIcon className="size-3.5 shrink-0" /> Fast-forward — no
          merge commit needed
        </span>
      );
    }
    if (p.status === "up-to-date") {
      return (
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <CheckIcon className="size-3.5 shrink-0" /> Already up to date —
          nothing to merge
        </span>
      );
    }
    if (p.status === "clean") {
      // The preview already ran with the chosen strategy, so a "clean" result
      // means it really will be clean (any conflicts auto-resolved).
      return (
        <span className="flex items-center gap-1.5 text-success">
          <CheckIcon className="size-3.5 shrink-0" /> Clean merge — creates a
          merge commit
        </span>
      );
    }
    // conflict — the preview is strategy-aware, so these are real conflicts that
    // remain even with the chosen strategy ("still" once a strategy can't take
    // them, e.g. structural delete/rename conflicts).
    const n = p.conflicts.length;
    const files = p.conflicts.slice(0, 4).join(", ");
    const more = n > 4 ? `, +${n - 4}` : "";
    const noun = n === 1 ? "file" : "files";
    const still = mergeStrategy !== "none" ? "still " : "";
    return (
      <span className="flex items-start gap-1.5 text-warning">
        <WarningIcon className="mt-px size-3.5 shrink-0" />
        <span>
          {n > 0
            ? `${n} ${noun} will ${still}conflict`
            : `This merge will ${still}conflict`}
          {files && `: ${files}${more}`}
        </span>
      </span>
    );
  }

  return (
    <Dialog
      open={mode !== null}
      onOpenChange={(o) => {
        // A close while the Rebase confirm is up would close the picker under
        // the prompt; a close during the fresh read goes through.
        if (o || press.current?.asking) return;
        onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="pr-8">
            {shownMode ? PICKER_COPY[shownMode].title(currentLabel) : ""}
          </DialogTitle>
          <DialogDescription>
            {shownMode ? PICKER_COPY[shownMode].description : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor={branchSelectId}>Branch</Label>
          <Select
            items={Object.fromEntries(
              otherBranches.map((b) => [b.name, b.name]),
            )}
            value={pickerBranch || null}
            onValueChange={(v) => {
              if (!v) return;
              if (v !== pickerBranch) press.current = null;
              setPickerBranch(v);
            }}
          >
            <SelectTrigger id={branchSelectId} className="w-full">
              <SelectValue onMouseEnter={clipTitleFromText} />
            </SelectTrigger>
            <SelectContent>
              {otherBranches.map((b) => (
                <SelectItem key={b.name} value={b.name}>
                  <SelectClipText>{b.name}</SelectClipText>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {shownMode === "rebase" && (
          // Present for the whole of rebase mode, so the line's arrival moves
          // nothing.
          <div className="min-h-5 text-xs">
            {rebaseUnrelated && <NoSharedHistoryLine kind="rebase" />}
          </div>
        )}
        {shownMode === "merge" && (
          <div className="space-y-3">
            <div className="min-h-5 text-xs">{renderMergePreview()}</div>
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <Checkbox
                checked={mergeNoFf}
                onCheckedChange={(c) => {
                  const next = c === true;
                  // A press reading its verdict runs with the options it
                  // captured, so a change drops it.
                  if (next !== mergeNoFf) press.current = null;
                  setMergeNoFf(next);
                }}
              />
              Always create a merge commit
            </label>
            <div className="space-y-1.5">
              <Label htmlFor={conflictSelectId} className="text-xs">
                On conflict
              </Label>
              <Select
                items={CONFLICT_STRATEGY_ITEMS}
                value={mergeStrategy}
                onValueChange={(v) => {
                  if (!v) return;
                  if (v !== mergeStrategy) press.current = null;
                  setMergeStrategy(v as MergeConflictStrategy);
                }}
              >
                <SelectTrigger id={conflictSelectId} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(CONFLICT_STRATEGY_ITEMS).map(
                    ([strategy, label]) => (
                      <SelectItem key={strategy} value={strategy}>
                        {label}
                      </SelectItem>
                    ),
                  )}
                </SelectContent>
              </Select>
              {/* Hidden only while a read with no answer runs: a failed read
                  keeps saying what the strategy does. */}
              {mergeStrategy !== "none" &&
                !mergePreview.isLoading &&
                mergePreview.data?.status !== "fast-forward" &&
                mergePreview.data?.status !== "up-to-date" &&
                !mergeHeld && (
                  <p className="text-[11px] text-muted-foreground">
                    Conflicting changes from the{" "}
                    {mergeStrategy === "ours" ? "incoming" : "current"} side are
                    discarded.
                  </p>
                )}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {/* One element in every state, so a focused button keeps focus when
              the verdict holds it. */}
          <DisabledReasonButton
            onClick={() => void runPicker()}
            disabled={!pickerBranch || mergeHeld}
            reason={mergeHeldReason()}
          >
            {shownMode ? PICKER_COPY[shownMode].action : ""}
          </DisabledReasonButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
