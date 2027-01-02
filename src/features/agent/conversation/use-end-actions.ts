import {
  ArchiveIcon,
  ArrowClockwiseIcon,
  CopyIcon,
  FloppyDiskIcon,
  GitPullRequestIcon,
  type Icon,
  PencilSimpleIcon,
  StopIcon,
  TicketIcon,
  TrashIcon,
  UploadSimpleIcon,
} from "@phosphor-icons/react";
import { useState } from "react";
import { toast } from "sonner";
import type { SessionSummary, Snapshot } from "@/features/agent/contract";
import {
  canStop,
  discardReason,
  type EndReason,
  endHold,
  endReason,
  heldFor,
  isReaderHold,
  useAgentStore,
} from "@/features/agent/store";
import {
  askKeep,
  discard,
  remove,
  resume,
  saveReport,
  stop,
} from "@/features/agent/store/actions";
import {
  askPush,
  askRename,
  branchHold,
  createPull,
} from "@/features/agent/store/branch-press";
import { useBranchRow, useNamesTaken } from "@/features/agent/store/branch-row";
import { useIsFolderGone } from "@/features/agent/store/folders";
import { holdsWork, needsResume } from "@/features/agent/store/groups";
import { useCommits } from "@/features/agent/store/use-commits";
import { useCutOff } from "@/features/agent/store/use-cut-off";
import { useKeep } from "@/features/agent/store/use-keep";
import {
  COUNTING_COMMITS,
  FORGE_ITEM_SHORT,
  forgePull,
  LOCAL_PULL,
  openPull,
  PUSH as PUSH_LABEL,
  PUSH_NOT_LINKED,
  pushCommits,
  RENAME_BRANCH,
} from "@/features/agent/words/branch";
import { rowStatus } from "@/features/agent/words/status";
import { END_HOLD_REASON, endHoldText } from "@/features/agent/words/timeline";
import { forgeCreateHold } from "@/features/pulls/create-pr-hold";
import { useRenameBranchHold } from "@/features/repository/RenameBranchHost";
import {
  upstreamRemoteOf,
  usePushBranch,
} from "@/features/repository/use-push-branch";
import { copyText } from "@/lib/clipboard";
import { upstreamBranchName } from "@/lib/git/push-tracking";
import {
  forgeFeatureReady,
  forgeProbeState,
  useForgeStatus,
  useRemotes,
} from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import { providerLabel, savedProvider, shownProvider } from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import {
  PR_RANK,
  type PrAudit,
  useOpenAuditedPr,
  usePrAuditByBranch,
} from "@/lib/pulls/audit";
import { PR_NOUN } from "@/lib/pulls/pr-state";
import { useSettings } from "@/lib/settings/queries";
import { usePrCreates } from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";
import {
  currentArtifact,
  planIssue,
  planText,
  reportText,
  reportTitle,
} from "./artifact";
import { useFoldersKnown } from "./own-text";

interface Hold {
  long: string;
  /** In brackets behind a menu item. */
  short: string;
}

interface Choice {
  label: string;
  /** Called once the menu it stood in has closed. */
  run: () => void;
  /** Why this way is closed while the others aren't. */
  hold?: Hold | null;
}

export interface EndAction extends Choice {
  icon: Icon;
  variant: "default" | "outline";
  hold: Hold | null;
  destructive?: boolean;
  /** More than one way to do it: a menu in place of `run`. */
  choices?: Choice[];
  /** For one whose label changes while its button stands: a dialog gives the focus back to it. */
  key?: string;
}

const NOTHING_TO_KEEP: Hold = {
  long: "There are no changes to keep yet.",
  short: "no changes yet",
};

const COUNTING: Hold = {
  long: COUNTING_COMMITS,
  short: "counting its commits",
};

/** A hold that only has its sentence, which then stands in brackets too. */
const holdFor = (long: string | null): Hold | null =>
  long === null ? null : { long, short: long.replace(/\.$/, "") };

/** Whether the pull request on the branch leaves nothing to create one for. A merged or closed
 *  one does only as long as it has the branch's newest commit, `tip`; a host can name that by a
 *  short id. */
export function coversBranch(
  audit: PrAudit | undefined,
  tip: string | undefined,
): boolean {
  if (!audit) return false;
  if (audit.state === "open" || audit.state === "draft") return true;
  const head = audit.pull?.headSha;
  // Nobody knows what a local one had.
  if (!head) return false;
  return tip === undefined || tip.startsWith(head) || head.startsWith(tip);
}

/** Which buttons a session has: a kept one's, those of one whose folder is gone or only partly
 *  there, or an open one's. */
type Arm = "kept" | "stopped" | "open";

/** What can be done with a whole session, by its state, for the header's buttons, its
 *  narrow menu and the command palette alike. `showChoices` = opens the menu of the action with
 *  this label. */
export function useEndActions(
  repoPath: string,
  summary: SessionSummary,
  showChoices: (label: string) => void,
) {
  const { id, kept, workspace, last, links } = summary;
  const busy = useAgentStore((s) => s.busy[id]);
  const ending = useAgentStore((s) => endHold(s, id));
  const reason = useAgentStore((s) => endReason(s, id));
  const discards = useAgentStore((s) => discardReason(s, id));
  const busyOne = useAgentStore((s) => heldFor(s, id, endReason(s, id)));
  const needer = useAgentStore((s) => heldFor(s, id, discardReason(s, id)));
  const writes = useAgentStore((s) => branchHold(s, id));
  const keeping = useKeep(summary);
  const { commits, inTurns } = useCommits(summary);
  const isOpen = useAgentStore((s) => s.open[id] !== undefined);
  const artifact = useAgentStore((s) => {
    const session = s.open[id];
    return session ? currentArtifact(session.turns) : last?.artifact;
  });
  const isKnown = useFoldersKnown(summary.repoPath);
  const cutOff = useCutOff(id);
  const isGone = useIsFolderGone(id);
  const forge = useForgeStatus(repoPath);
  const remotes = useRemotes(repoPath);
  const settings = useSettings();
  const isNamed =
    workspace.mode === "worktree" && !isSessionBranchName(workspace.branch);
  const { row, isGone: isBranchGone } = useBranchRow(
    repoPath,
    summary,
    isNamed || kept,
  );
  const isPullOfAnother =
    useNamesTaken(repoPath, [summary], isNamed || kept).length > 0;
  // A branch renamed here alone: its pull request still goes by the name on origin. Any other
  // upstream can be the branch this one was started from, whose requests aren't this one's.
  const onOrigin =
    row?.renamedFromUpstream === true &&
    !row.upstreamGone &&
    row.upstreamRemote === "origin"
      ? upstreamBranchName(row.upstreamRemoteRef)
      : null;
  const otherName = onOrigin === workspace.branch ? null : onOrigin;
  const others = usePrAuditByBranch(repoPath, otherName !== null, {
    parentOf: otherName,
  });
  const own = usePrAuditByBranch(repoPath, kept || isNamed, {
    parentOf: workspace.branch || null,
  });
  const ofOwn = own.get(workspace.branch);
  const ofOther = otherName === null ? undefined : others.get(otherName);
  // As one name's do, and its own name's on a tie.
  const isOthers =
    ofOther?.pull?.kind === "remote" &&
    (!ofOwn || PR_RANK[ofOther.state] > PR_RANK[ofOwn.state]);
  const audit = (() => {
    if (isPullOfAnother) return undefined;
    return isOthers ? ofOther : ofOwn;
  })();
  const creates = usePrCreates(repoPath);
  const openAudited = useOpenAuditedPr(repoPath);
  const pushes = usePushBranch(repoPath);
  const renames = useRenameBranchHold(repoPath);
  const [issueDraft, setIssueDraft] = useState<{
    title: string;
    body: string;
  } | null>(null);

  const held = (why: EndReason | null): Hold | null => {
    if (busy || (cutOff?.isRunning && why !== "elsewhere")) {
      const { note } = rowStatus(summary, { busy });
      return { long: `${note}…`, short: note.toLowerCase() };
    }
    return why && endHoldText(why, why === "needed" ? needer : busyOne);
  };
  /** An artifact of the session; the buttons for it wait until that is open. */
  const read = <T>(of: (session: Snapshot) => T): T | undefined => {
    const session = useAgentStore.getState().open[id];
    return session && of(session);
  };
  const loading: Hold | null =
    isOpen && isKnown
      ? null
      : { long: "The session is still loading.", short: "still loading" };

  const nothingToKeep = keeping.isCounting ? COUNTING : NOTHING_TO_KEEP;
  const keepHold =
    held(reason) ?? (kept || keeping.isWorthIt ? null : nothingToKeep);

  // A rename makes the count start over. The button stays meanwhile: the dialog that opens
  // next gives the focus back to it.
  const [counted, setCounted] = useState<number | null>(null);
  if (commits && commits.all !== counted) setCounted(commits.all);
  const made = commits?.all ?? counted ?? inTurns;
  const armNow: Arm = (() => {
    if (kept) return "kept";
    return cutOff !== null || isGone ? "stopped" : "open";
  })();
  // A press that runs takes the folder away before the session is kept or gone, and holds all
  // of the buttons: they stay as they are until it is over.
  const [armBefore, setArmBefore] = useState(armNow);
  if (!busy && armBefore !== armNow) setArmBefore(armNow);
  const arm = busy ? armBefore : armNow;
  const isWhole = workspace.mode === "worktree" && arm === "open";
  const offersPull =
    (arm === "kept"
      ? !isBranchGone
      : isWhole && (made > 0 || holdsWork(summary))) &&
    !coversBranch(audit, commits?.tip);
  const pushed = isWhole && isNamed ? row : undefined;
  // The branch list shows the upstream of a create a read later than the host answers it.
  const remotePull = audit?.pull?.kind === "remote" ? audit.pull : null;
  const isJustCreated =
    remotePull?.headSha === null &&
    creates.some(
      (one) =>
        one.phase === "created" &&
        one.lens === remotePull.lens &&
        one.number === remotePull.number,
    );
  // Its pull request is on the host, and nothing says what the branch has that isn't.
  const isUnlinked =
    pushed !== undefined &&
    upstreamRemoteOf(pushed) === null &&
    remotePull !== null &&
    !isJustCreated &&
    (audit?.state === "open" || audit?.state === "draft");
  const isAhead =
    pushed !== undefined &&
    pushed.upstream !== null &&
    !pushed.upstreamGone &&
    pushed.upstreamAhead > 0;
  const offersPush = isUnlinked || isAhead;

  const issueChoices: Choice[] = [
    {
      label: "Local issue",
      run: () => {
        const issue = read(planIssue);
        if (issue) setIssueDraft(issue);
      },
    },
    ...(forgeFeatureReady(forge.data, "issueCreate")
      ? [
          {
            label: `${forge.data?.provider === "gitlab" ? "GitLab" : "GitHub"} issue`,
            run: () => {
              const issue = read(planIssue);
              if (!issue) return;
              const ui = useUiStore.getState();
              ui.setPendingIssueDraft(issue);
              ui.setRepoTab("issues");
            },
          },
        ]
      : []),
  ];

  const shown = shownProvider(
    forge.data,
    savedProvider(settings.data?.recentRepos, repoPath),
  );
  const noun = PR_NOUN[shown ?? "github"];
  const noRemote = remotes.data?.length === 0;
  // A status that names no host answers every flag with false: the CLI can be missing or
  // signed out, which its way says.
  const isForgeUnable =
    forge.data !== undefined &&
    forge.data.provider !== null &&
    !forge.data.implemented.mrCreate;
  const forgeHold = forgeCreateHold({
    status: forge.data,
    probe: forgeProbeState(forge),
    noRemote,
    prNoun: noun,
  });
  const createLocal = () => void createPull(id, "local");
  const CREATE_PR: EndAction = {
    label: "Create PR",
    icon: GitPullRequestIcon,
    variant: offersPush ? "outline" : "default",
    hold:
      held(writes) ??
      // What is left over isn't committed while something still runs, and a branch without
      // commits is no pull request.
      (ending === "background" && made === 0
        ? END_HOLD_REASON.background
        : null),
    run: createLocal,
    choices:
      noRemote || isForgeUnable
        ? undefined
        : [
            {
              label: forgePull(shown ? providerLabel(shown) : null, noun),
              run: () => void createPull(id, "forge"),
              hold:
                forgeHold && forgeHold.kind !== "noRemote"
                  ? {
                      long: forgeHold.reason,
                      short: FORGE_ITEM_SHORT[forgeHold.kind],
                    }
                  : null,
            },
            { label: LOCAL_PULL, run: createLocal },
          ],
  };
  const createPr = offersPull ? [CREATE_PR] : [];
  const count = pushed?.upstreamAhead ?? 0;
  const pushHold = (() => {
    if (!pushed) return null;
    // One marked Keep local can't be published either.
    return isUnlinked && !pushed.keepLocal
      ? PUSH_NOT_LINKED
      : pushes.holdOf(pushed);
  })();
  const PUSH: EndAction = {
    key: "push",
    label: isUnlinked ? PUSH_LABEL : pushCommits(count),
    icon: UploadSimpleIcon,
    variant: "default",
    hold: held(writes) ?? holdFor(pushHold),
    run: () => void askPush(id, count),
  };
  const RENAME: EndAction = {
    label: RENAME_BRANCH,
    icon: PencilSimpleIcon,
    variant: "outline",
    hold: held(writes) ?? holdFor(renames.holdOf(workspace.branch)),
    run: () => void askRename(id, renames.refuse),
  };
  const hasBranch = isNamed && !isBranchGone;
  const pull = isBranchGone ? undefined : audit?.pull && audit;
  const OPEN_PULL: EndAction | null = pull
    ? {
        label: openPull(pull, noun),
        icon: GitPullRequestIcon,
        variant: "outline",
        hold: null,
        run: () => openAudited(pull),
      }
    : null;
  const DISCARD: EndAction = {
    label: "Discard",
    icon: TrashIcon,
    variant: "outline",
    hold: held(discards),
    destructive: true,
    run: () => void discard(id),
  };
  const KEEP: EndAction = {
    label: "Keep",
    icon: ArchiveIcon,
    variant:
      needsResume(cutOff) || offersPull || offersPush ? "outline" : "default",
    hold: keepHold,
    run: () => void askKeep(id),
  };
  const RESUME: EndAction = {
    label: "Resume",
    icon: ArrowClockwiseIcon,
    variant: needsResume(cutOff) ? "default" : "outline",
    // Whoever only reads in the folder is in nobody's way.
    hold: held(isReaderHold(ending) ? null : ending),
    run: () => void resume(id),
  };
  const copy = (text: () => string): EndAction => ({
    label: "Copy",
    icon: CopyIcon,
    variant: "outline",
    hold: loading,
    run: () => void copyText(text()),
  });

  const CREATE_ISSUE: EndAction = {
    label: "Create issue",
    icon: TicketIcon,
    variant: "outline",
    hold: loading,
    run: issueChoices[0].run,
    choices: issueChoices,
  };
  const SAVE_REPORT: EndAction = {
    label: links.some(({ type }) => type === "savedReport")
      ? "Save again"
      : "Save report",
    icon: FloppyDiskIcon,
    variant: "outline",
    hold: held(summary.heldElsewhere ? "elsewhere" : null) ?? loading,
    run: () =>
      void saveReport(id, read(reportTitle) ?? "", read(reportText) ?? ""),
  };

  const actions: EndAction[] = (() => {
    switch (true) {
      case arm === "kept":
        return [
          {
            label: "Delete",
            icon: TrashIcon,
            variant: "outline",
            hold: held(discards),
            destructive: true,
            run: () => void remove(id),
          },
          ...createPr,
        ];
      case arm === "stopped":
        return [DISCARD, RESUME, KEEP];
      case workspace.mode === "worktree":
        return [
          ...(artifact === "plan" ? [CREATE_ISSUE] : []),
          ...(artifact === "report" ? [SAVE_REPORT] : []),
          DISCARD,
          KEEP,
          ...createPr,
          ...(offersPush ? [PUSH] : []),
        ];
      case artifact === "plan":
        return [copy(() => read(planText) ?? ""), CREATE_ISSUE, DISCARD];
      case artifact === "report":
        return [copy(() => read(reportText) ?? ""), SAVE_REPORT, DISCARD];
      default:
        return [DISCARD];
    }
  })();

  const can = (label: string) =>
    actions.some((one) => one.label === label && one.hold === null);
  /** What the shortcut of an action does: one that is held says why, as its button's tip
   *  does. */
  const byKey = ({ label, hold, run, choices }: EndAction) => {
    if (hold) toast.info(hold.long);
    else if (choices) showChoices(label);
    else run();
  };
  // Live while they are offered, held or not.
  useHotkeyAction(
    "agent-keep-session",
    () => byKey(KEEP),
    actions.includes(KEEP),
  );
  useHotkeyAction("agent-create-pr", () => byKey(CREATE_PR), offersPull);
  useHotkeyAction("agent-push-branch", () => byKey(PUSH), offersPush);
  useHotkeyAction("agent-rename-branch", () => byKey(RENAME), hasBranch);
  useHotkeyAction("agent-open-pr", () => OPEN_PULL?.run(), OPEN_PULL !== null);
  useHotkeyAction("agent-discard-session", DISCARD.run, can("Discard"));
  useHotkeyAction(
    "agent-resume-session",
    RESUME.run,
    (kept && RESUME.hold === null) || can("Resume"),
  );
  useHotkeyAction("agent-delete-session", () => void remove(id), can("Delete"));

  /** In the narrow menu only: the message box has a Stop of its own. */
  const stopAction: EndAction | null = canStop(summary)
    ? {
        label: "Stop",
        icon: StopIcon,
        variant: "outline",
        hold: summary.heldElsewhere ? END_HOLD_REASON.elsewhere : null,
        run: () => void stop(id),
      }
    : null;

  // The message box registers it too, for work that goes on behind a finished turn.
  useHotkeyAction(
    "agent-stop-session",
    () => void stop(id),
    stopAction?.hold === null,
  );

  return {
    actions,
    stopAction,
    audit,
    rename: hasBranch ? RENAME : null,
    openPull: OPEN_PULL,
    issueDraft,
    setIssueDraft,
  };
}
