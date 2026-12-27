// Everything a new session is about to start with, and why it can't start yet.
import type {
  Agent,
  Attachment,
  Capabilities,
  Isolation,
  Permission,
} from "@/features/agent/contract";
import {
  type Arm,
  newDraftKey,
  type PickedWhen,
  type StartChoices,
  useAgentStore,
  useDraft,
} from "@/features/agent/store";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { type AgentKind, defaultAgentKind } from "@/lib/ai/agent";
import { presentError } from "@/lib/error-summary";
import { useBranches } from "@/lib/git/queries";
import { useSettings } from "@/lib/settings/queries";
import { attachedHold } from "./attachments";
import { useArmCapabilities, useCapabilities } from "./capabilities";
import { type IsolationNote, useStartNote } from "./isolation";
import { NO_COMMIT, useCurrentBranch, useNoCommit } from "./no-commit";
import {
  checkPlace,
  followsSettings,
  PLACE_UNREADABLE,
  settingsPlace,
  usePlaceUnknown,
} from "./place";
import {
  applyPicks,
  DEFAULT_PERMISSION,
  fittingFor,
  forModel,
  type Looser,
  looserText,
  MAX_ARMS,
  MIN_ARMS,
  startChoices,
  withoutLoosest,
} from "./start-choices";

export { mergePicks } from "./start-choices";

export interface Start {
  choices: StartChoices & { agent: AgentKind };
  /** Undefined = the session starts now, else it is scheduled. */
  when: PickedWhen | undefined;
  /** Remembers only what the user picked. */
  pick: (patch: Partial<StartChoices>) => void;
  capabilities: Capabilities | undefined;
  /** The agent offers nothing as strict as what is picked or suggested. */
  looser: Looser | null;
  /** The same for each agent in `compareWith`, in order. */
  arms: { capabilities: Capabilities | undefined; looser: Looser | null }[];
  /** What was picked for them. */
  pickedArms: Arm[];
  /** Why the picks that depend on the agent wait; null once it answered. */
  asking: string | null;
  /** The agent couldn't be asked. */
  failed: { text: string; retry: () => void } | null;
  /** What a new worktree starts from when nothing is picked. */
  currentBranch: string;
  isolationNote: IsolationNote | null;
  /** Reads the settings again, for this form and the rest of the page. */
  refreshSettings: () => Promise<unknown>;
  /** Why a session can't start with these files now. */
  holdWith: (attachments: Attachment[]) => string | null;
  /** How many sessions Start makes. */
  count: number;
}

export function useStart(repoPath: string): Start {
  const key = newDraftKey(repoPath);
  const { start = {} } = useDraft(key);
  // What fills the form from outside can change the level too.
  const picked = withoutLoosest(start);
  const setDraft = useAgentStore((s) => s.setDraft);
  const starting = useAgentStore((s) => !!s.starting[repoPath]);
  const settings = useSettings();
  const branches = useBranches(repoPath);
  const currentBranch = useCurrentBranch(repoPath);
  const noCommit = useNoCommit(repoPath, picked);
  const isolation: Isolation = settingsPlace(settings.data);
  const unknownPlace = usePlaceUnknown();
  const main = startChoices(picked, {
    agent: defaultAgentKind(settings.data),
    isolation,
    branch: currentBranch,
  });
  const { agent, access, compareWith = [] } = main;
  const settled = !!settings.data || settings.isError;
  const asked = useCapabilities(
    settled ? { agent, isolation: main.isolation, access } : null,
  );
  const arms = useArmCapabilities(settled ? compareWith : [], main.isolation);
  const capabilities = asked.data && forModel(asked.data, main.model);
  // A session that only reads keeps it for later: what the agent offers then counts then.
  const wanted = picked.permission ?? DEFAULT_PERMISSION;
  const edits = access === "edit";
  const looserFor = (
    who: Agent,
    level: Permission,
    offered: Permission[] | undefined,
  ): Looser | null =>
    edits && offered && fittingFor(level, offered) === undefined
      ? { agent: who, wanted: level, offered }
      : null;
  const permission =
    (edits && fittingFor(wanted, capabilities?.permissions)) || wanted;
  const looser = looserFor(agent, wanted, capabilities?.permissions);
  const armStates = compareWith.map((arm, index) => {
    const said = arms[index]?.data;
    const own = said && forModel(said, arm.model);
    const level = arm.permission ?? permission;
    return {
      capabilities: own,
      permission: fittingFor(level, own?.permissions) ?? level,
      looser: looserFor(arm.agent, level, own?.permissions),
    };
  });
  const tooLoose = [looser, ...armStates.map((arm) => arm.looser)].find(
    (one) => one !== null,
  );
  const startNote = useStartNote(main, picked.isolation ?? isolation, [
    agent,
    ...compareWith.map((arm) => arm.agent),
  ]);
  const refreshSettings = () => settings.refetch();
  const isolationNote: IsolationNote | null =
    unknownPlace !== null && followsSettings(picked)
      ? {
          text: unknownPlace,
          blocks: true,
          settings: false,
          once: true,
          retry:
            unknownPlace === PLACE_UNREADABLE
              ? () => checkPlace(repoPath, isolation, refreshSettings)
              : undefined,
        }
      : startNote;

  const asking = asked.isPending
    ? `Checking what ${AGENT_LABEL[agent]} can do here.`
    : null;
  const broken = [asked, ...arms].find((one) => one.isError);
  const failed = broken
    ? {
        text: `The agent couldn't be checked. ${presentError(broken.error).summary}`,
        retry: () => void broken.refetch(),
      }
    : null;

  const filesHold = (attachments: Attachment[]) =>
    attachedHold(attachments, asked.data, agent) ??
    compareWith
      .map((arm, index) =>
        attachedHold(attachments, arms[index]?.data, arm.agent),
      )
      .find((why) => why !== null) ??
    null;

  const holdWith = (attachments: Attachment[]) => {
    switch (true) {
      case starting:
        return "The session is starting.";
      case !settled:
        return "Your settings are still loading.";
      case failed !== null:
        return failed?.text ?? null;
      case asking !== null || arms.some((one) => one.isPending):
        return asking ?? "Checking what the other agents can do here.";
      case isolationNote?.blocks:
        return isolationNote?.text ?? null;
      case tooLoose !== undefined:
        return tooLoose ? looserText(tooLoose) : null;
      case main.workspace.mode === "worktree" && branches.isPending:
        return "Your branches are still loading.";
      case noCommit:
        return NO_COMMIT;
      default:
        return filesHold(attachments);
    }
  };

  return {
    choices: {
      ...main,
      permission,
      compareWith: main.compareWith?.map((arm, index) => ({
        ...arm,
        permission: armStates[index].permission,
      })),
    },
    when: picked.when,
    pick: (patch) =>
      setDraft(key, (now) => ({
        start: applyPicks(now.start, patch),
      })),
    capabilities,
    looser,
    arms: armStates,
    pickedArms: compareWith,
    asking,
    failed,
    currentBranch,
    isolationNote,
    refreshSettings,
    holdWith,
    count: 1 + compareWith.length,
  };
}

/** Why an arm can't be added or taken away; null when it can. */
export const armHold = {
  add: (count: number) =>
    count >= MAX_ARMS ? `${MAX_ARMS} agents at most.` : null,
  remove: (count: number) =>
    count <= MIN_ARMS
      ? `A comparison needs at least ${MIN_ARMS} agents.`
      : null,
};
