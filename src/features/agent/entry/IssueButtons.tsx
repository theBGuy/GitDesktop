import { type Icon, SparkleIcon, WrenchIcon } from "@phosphor-icons/react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { bodyOf } from "@/features/agent/composer/mention-source";
import { type IssueWork, openOnIssue } from "@/features/agent/store/entry";
import type { RemoteLens } from "@/lib/git/types";
import { useAiEnabled } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";

const WORK: Record<IssueWork, { label: string; title: string; icon: Icon }> = {
  plan: {
    label: "Plan",
    title: "Plan an implementation for this issue with a read-only agent",
    icon: SparkleIcon,
  },
  solve: {
    label: "Solve with agent",
    title: "Hand this issue to an agent that can edit files",
    icon: WrenchIcon,
  },
};

interface IssueButtonProps {
  title: string;
  body: string;
  comments: { author: string; body: string }[];
  /** The issue's number; a local issue has none to name. */
  number?: number;
  /** The repository that number is in. */
  lens?: RemoteLens;
  /** Set while `title` and `body` can't be handed over yet (the issue is still loading):
   *  the button stays in place, disabled, with this as its reason. */
  disabledReason?: string;
}

/** Opens the agent composer with the issue in it. Hidden with the AI features. */
function IssueButton({
  work,
  title,
  body,
  comments,
  number,
  lens,
  disabledReason,
}: IssueButtonProps & { work: IssueWork }) {
  if (!useAiEnabled()) return null;
  const { label, title: hint, icon: WorkIcon } = WORK[work];
  return (
    <DisabledReasonButton
      variant="outline"
      size="xs"
      disabled={!!disabledReason}
      reason={disabledReason}
      title={hint}
      onClick={() => {
        const { repoPath } = useUiStore.getState();
        if (!repoPath) return;
        const ref = number === undefined ? undefined : `#${number}`;
        openOnIssue(
          repoPath,
          { title, body: bodyOf({ body, comments }), ref, lens },
          work,
        );
      }}
    >
      <WorkIcon data-icon="inline-start" />
      {label}
    </DisabledReasonButton>
  );
}

export const PlanIssueButton = (props: IssueButtonProps) => (
  <IssueButton {...props} work="plan" />
);

export const SolveIssueButton = (props: IssueButtonProps) => (
  <IssueButton {...props} work="solve" />
);
