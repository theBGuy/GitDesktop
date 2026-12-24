import { InfoIcon, ShieldCheckIcon } from "@phosphor-icons/react";
import type {
  Agent,
  Capabilities,
  Isolation,
  Permission,
} from "@/features/agent/contract";
import { AGENT_LABEL, PERMISSION_LABEL } from "@/features/agent/words/copy";
import { choicesHelp } from "@/features/agent/words/timeline";
import { noteRead, useNotesRead } from "./notes-read";
import { type PickAbout, PickMenu } from "./PickMenu";
import {
  type Looser,
  looserText,
  notesFor,
  otherNotes,
  pickText,
} from "./start-choices";
import { LineButton, PickLine } from "./Workspace";

/** What a permission means, unless its name says all of it already. */
export function detailOf(
  permission: Permission,
  isolation: Isolation,
): string | undefined {
  const detail = choicesHelp("edit", "none", permission, isolation);
  const name = PERMISSION_LABEL[permission].long.toLowerCase();
  return detail === `It ${name}.` ? undefined : detail;
}

/** The agent's notes with no other place, marked until each of them was looked at once. */
function useAbout(
  agent: Agent,
  capabilities: Capabilities | undefined,
  showsTools: boolean,
): PickAbout | null {
  const read = useNotesRead(agent);
  const texts = otherNotes(capabilities, showsTools);
  if (texts.length === 0) return null;
  return {
    title: `About ${AGENT_LABEL[agent]} here`,
    texts,
    isNew: texts.some((one) => !read.includes(one)),
    onRead: () => noteRead(agent, texts),
  };
}

/** The permission, with what else the agent has to say about working here. A session that
 *  only reads has no permission to pick, so there only the second is left. */
export function PermissionPick({
  agent,
  isolation,
  edits,
  value,
  capabilities,
  showsTools = false,
  compact = false,
  held,
  onPick,
}: {
  agent: Agent;
  /** Where it runs, which decides what "Never asks" can reach. */
  isolation: Isolation;
  edits: boolean;
  /** Null = the user has to pick one. */
  value: Permission | null;
  /** Names the levels the agent offers, and where it can't quite hold to one. */
  capabilities: Capabilities | undefined;
  /** The tools have a control of their own here, with the note about them. */
  showsTools?: boolean;
  compact?: boolean;
  held?: string | null;
  onPick: (permission: Permission) => void;
}) {
  const about = useAbout(agent, capabilities, showsTools);
  if (!edits)
    return about ? (
      <PickMenu
        name="Notes"
        text={about.title}
        icon={InfoIcon}
        value={null}
        options={[]}
        about={about}
        onPick={() => undefined}
      />
    ) : null;
  return (
    <PickMenu<Permission>
      name="Permission"
      text={
        value === null
          ? "Pick a permission"
          : PERMISSION_LABEL[value][compact ? "short" : "long"]
      }
      icon={ShieldCheckIcon}
      value={value}
      held={held}
      about={about}
      options={(capabilities?.permissions ?? []).map((one) => ({
        value: one,
        label: PERMISSION_LABEL[one].long,
        detail: detailOf(one, isolation),
        notes: notesFor(capabilities, one),
      }))}
      onPick={onPick}
    />
  );
}

/** Stands where only looser permissions are on offer than the one wanted. */
export function LooserLine({
  looser,
  onPick,
}: {
  looser: Looser;
  onPick: (permission: Permission) => void;
}) {
  return (
    <PickLine strong>
      <span>{looserText(looser)}</span>
      {looser.offered.map((one) => (
        <LineButton key={one} onClick={() => onPick(one)}>
          {pickText(one)}
        </LineButton>
      ))}
    </PickLine>
  );
}
