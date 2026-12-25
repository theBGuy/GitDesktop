import {
  ArchiveIcon,
  ArrowClockwiseIcon,
  CopyIcon,
  FloppyDiskIcon,
  GitPullRequestIcon,
  type Icon,
  StopIcon,
  TicketIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useState } from "react";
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
  discard,
  remove,
  resume,
  saveReport,
  stop,
} from "@/features/agent/store/actions";
import { useIsFolderGone } from "@/features/agent/store/folders";
import { needsResume } from "@/features/agent/store/groups";
import { useCutOff } from "@/features/agent/store/use-cut-off";
import { type KeepWay, useKeep } from "@/features/agent/store/use-keep";
import { rowStatus } from "@/features/agent/words/status";
import { END_HOLD_REASON, endHoldText } from "@/features/agent/words/timeline";
import { copyText } from "@/lib/clipboard";
import {
  forgeFeatureReady,
  useBranches,
  useForgeStatus,
  useRemotes,
} from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import type { ActionId } from "@/lib/hotkeys/registry";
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
}

export interface EndAction extends Choice {
  icon: Icon;
  variant: "default" | "outline";
  hold: Hold | null;
  destructive?: boolean;
  /** More than one way to do it: a menu in place of `run`. */
  choices?: Choice[];
}

const NOTHING_TO_KEEP: Hold = {
  long: "There are no changes to keep yet.",
  short: "no changes yet",
};

/** So that no press gets there before the choice does. */
const COUNTING: Hold = {
  long: "Counting the session's commits.",
  short: "counting its commits",
};

const KEEP_ACTION: Record<KeepWay, ActionId> = {
  plain: "agent-keep-session",
  one: "agent-keep-one-commit",
  all: "agent-keep-all-commits",
  over: "agent-keep-discard-others",
};

/** What can be done with a whole session, by its state, for the header's buttons, its
 *  narrow menu and the command palette alike. `showKeep` opens the menu that offers more than
 *  one way to keep it, on the first of them. */
export function useEndActions(
  repoPath: string,
  summary: SessionSummary,
  showKeep: (first: string) => void,
) {
  const { id, kept, workspace, last, links } = summary;
  const busy = useAgentStore((s) => s.busy[id]);
  const ending = useAgentStore((s) => endHold(s, id));
  const reason = useAgentStore((s) => endReason(s, id));
  const discards = useAgentStore((s) => discardReason(s, id));
  const busyOne = useAgentStore((s) => heldFor(s, id, endReason(s, id)));
  const needer = useAgentStore((s) => heldFor(s, id, discardReason(s, id)));
  const keeping = useKeep(summary);
  const isOpen = useAgentStore((s) => s.open[id] !== undefined);
  const artifact = useAgentStore((s) => {
    const session = s.open[id];
    return session ? currentArtifact(session.turns) : last?.artifact;
  });
  const isKnown = useFoldersKnown(summary.repoPath);
  const cutOff = useCutOff(id);
  const isGone = useIsFolderGone(id);
  const forge = useForgeStatus(repoPath);
  const branches = useBranches(repoPath);
  const remotes = useRemotes(repoPath);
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

  const keepHold =
    held(reason) ??
    (keeping.isCounting ? COUNTING : null) ??
    (kept || keeping.isWorthIt ? null : NOTHING_TO_KEEP);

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

  const createPr = () => {
    // Without one, the dialog proposes what it always does.
    const own = branches.data?.filter(({ name }) => !isSessionBranchName(name));
    const from = workspace.startedFrom;
    const defaultBase = (
      own?.find(({ name }) => name === from) ??
      // One of a remote stands for the branch of that name here.
      own?.find(({ name }) =>
        remotes.data?.some((remote) => `${remote}/${name}` === from),
      )
    )?.name;
    useUiStore
      .getState()
      .openLocalPrCreate({ defaultHead: workspace.branch, defaultBase });
  };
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
    variant: needsResume(cutOff) ? "outline" : "default",
    hold: keepHold,
    run: keeping.choices[0].run,
    choices: keeping.choices.length > 1 ? keeping.choices : undefined,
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
      case kept:
        return [
          {
            label: "Delete",
            icon: TrashIcon,
            variant: "outline",
            hold: held(discards),
            destructive: true,
            run: () => void remove(id),
          },
          {
            label: "Create PR",
            icon: GitPullRequestIcon,
            variant: "default",
            hold: held(isReaderHold(ending) ? null : ending),
            run: createPr,
          },
        ];
      case cutOff !== null || isGone:
        return [DISCARD, RESUME, KEEP];
      case workspace.mode === "worktree":
        return [
          ...(artifact === "plan" ? [CREATE_ISSUE] : []),
          ...(artifact === "report" ? [SAVE_REPORT] : []),
          DISCARD,
          KEEP,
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
  const keepBy = (way: KeepWay) => {
    const choice = keeping.choices.find((one) => one.way === way);
    return [
      KEEP_ACTION[way],
      () => choice?.run(),
      choice !== undefined && can("Keep"),
    ] as const;
  };
  const [first, ...more] = keeping.choices;
  useHotkeyAction(
    KEEP_ACTION.plain,
    more.length > 0 ? () => showKeep(first.label) : first.run,
    can("Keep"),
  );
  useHotkeyAction(...keepBy("one"));
  useHotkeyAction(...keepBy("all"));
  useHotkeyAction(...keepBy("over"));
  useHotkeyAction("agent-discard-session", DISCARD.run, can("Discard"));
  useHotkeyAction(
    "agent-resume-session",
    RESUME.run,
    (kept && RESUME.hold === null) || can("Resume"),
  );
  useHotkeyAction("agent-delete-session", () => void remove(id), can("Delete"));
  useHotkeyAction("agent-create-pr", createPr, can("Create PR"));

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

  return { actions, stopAction, issueDraft, setIssueDraft };
}
