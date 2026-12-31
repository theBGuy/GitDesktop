import { InfoIcon, ShieldCheckIcon } from "@phosphor-icons/react";
import type {
  Agent,
  Capabilities,
  Isolation,
  Permission,
  WorkspaceMode,
} from "@/features/agent/contract";
import { AGENT_LABEL, PERMISSION_LABEL } from "@/features/agent/words/copy";
import {
  type PermissionPlace,
  permissionHelp,
} from "@/features/agent/words/timeline";
import { noteRead, useNotesRead } from "./notes-read";
import { type PickAbout, PickMenu } from "./PickMenu";
import {
  eachOnce,
  type Looser,
  looserText,
  type NotesAt,
  notesFor,
  otherNotes,
  pickText,
} from "./start-choices";
import { LineButton, PickLine } from "./Workspace";

/** What a permission means for this agent, unless its name says all of it already: "Never
 *  asks" in a place this version doesn't know. */
export function detailOf(
  permission: Permission,
  place: PermissionPlace,
): string | undefined {
  const detail = permissionHelp(permission, place);
  const name = PERMISSION_LABEL[permission].toLowerCase();
  return detail === `It ${name}.` ? undefined : detail;
}

/** The notes that more than one level on offer has. */
function sharedNotes(capabilities: Capabilities | undefined): string[] {
  const all = (capabilities?.permissions ?? []).flatMap((one) =>
    notesFor(capabilities, one),
  );
  return eachOnce(all.filter((one, at) => all.indexOf(one) !== at));
}

/** The agent's notes with no other place, marked until each of them was looked at once, and
 *  the `shared` ones. Those are no news: the page shows them with the level in force. */
function useAbout(
  agent: Agent,
  capabilities: Capabilities | undefined,
  at: NotesAt,
  showsTools: boolean,
  shared: string[],
): PickAbout | null {
  const read = useNotesRead(agent);
  const others = eachOnce([
    ...otherNotes(capabilities, at, showsTools),
    // It is about changing the permission, which only a session at Edit has.
    ...(at === "reads" ? [] : notesFor(capabilities, "background")),
  ]);
  const texts = eachOnce([...others, ...shared]);
  if (texts.length === 0) return null;
  return {
    title: `About ${AGENT_LABEL[agent]} here`,
    texts,
    isNew: others.some((one) => !read.includes(one)),
    onRead: () => noteRead(agent, others),
  };
}

/** The permission, with what else the agent has to say about working here. A session that
 *  only reads has no permission to pick, so there only the second is left. */
export function PermissionPick({
  agent,
  isolation,
  workspace,
  edits,
  value,
  capabilities,
  showsTools = false,
  compact = false,
  held,
  picksAgain,
  onPick,
}: {
  agent: Agent;
  /** Where it runs, which decides what "Never asks" can reach. */
  isolation: Isolation;
  /** What it edits in, which decides what stays guarded. */
  workspace: WorkspaceMode;
  edits: boolean;
  /** Null = the user has to pick one. */
  value: Permission | null;
  /** Names the levels the agent offers, and where it can't quite hold to one. */
  capabilities: Capabilities | undefined;
  /** The tools have a control of their own here, with the note about them. */
  showsTools?: boolean;
  compact?: boolean;
  held?: string | null;
  /** For a pick that waits: what it shows can stand in for a looser one that is still picked. */
  picksAgain?: boolean;
  onPick: (permission: Permission) => void;
}) {
  const shared = edits ? sharedNotes(capabilities) : [];
  // The permission stays picked while the session only reads, and says nothing about it then.
  const at = edits ? value : "reads";
  const about = useAbout(agent, capabilities, at, showsTools, shared);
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
      text={(() => {
        if (value === null) return "Pick a permission";
        return compact && value === "unknown"
          ? "Unknown"
          : PERMISSION_LABEL[value];
      })()}
      icon={ShieldCheckIcon}
      value={value}
      held={held}
      picksAgain={picksAgain}
      about={about}
      options={(capabilities?.permissions ?? []).map((one) => ({
        value: one,
        label: PERMISSION_LABEL[one],
        detail: detailOf(one, {
          isolation,
          agent,
          workspace,
          approvals: capabilities?.approvals ?? true,
        }),
        notes: notesFor(capabilities, one).filter(
          (note) => !shared.includes(note),
        ),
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
