import type { Agent, Capabilities } from "@/features/agent/contract";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { useUiStore } from "@/lib/stores/ui";
import { useIsolationNote } from "./isolation";
import type { ComposerSession } from "./session";
import { agentBefore } from "./state";
import { useOutOfReach } from "./Tools";
import { LineButton, PickLine } from "./Workspace";

/** "a", "a and b", "a, b and c". */
const listed = (names: string[]) =>
  [names.slice(0, -1).join(", "), names.at(-1)].filter(Boolean).join(" and ");

/** Whether the agent goes on in its own conversation, or null while that can't be told.
 *  The engine drops one that can't follow to another folder (`prepare` in turns.rs). */
function remembers(
  { record }: ComposerSession,
  next: Capabilities | undefined,
  moves: boolean,
): boolean | null {
  const { nativeId, cwd = "" } = record.conversations[record.agent] ?? {};
  if (!nativeId) return false;
  const folder = record.workspace.path || record.repoPath;
  const stays = cwd === "" || (cwd === folder && !moves);
  return stays || (next ? next.moveFolder : null);
}

/** What comes with the change to another agent, from the pick until its first turn. */
export function SwitchNote({
  repoPath,
  session,
  answered = [],
  next,
  moves,
}: {
  repoPath: string;
  session: ComposerSession;
  /** The requests that were answered here already. */
  answered?: string[];
  /** What the new agent can do; undefined while it hasn't said. */
  next: Capabilities | undefined;
  /** Its next message gives the session another folder. */
  moves: boolean;
}) {
  const { record, phase, queue, requests } = session;
  const { agent } = record;
  const before = agentBefore(session);
  const outOfReach = useOutOfReach(repoPath, agent, record.mcpServers, next);
  // There from the start, so that what comes into it is read out, one sentence at a time.
  // Empty it only takes the gap above it back: hidden, it would be new to a screen reader.
  return (
    <div
      role="status"
      aria-atomic={false}
      className="flex flex-col gap-1 empty:-mt-2"
    >
      {before === null ? null : (
        <>
          <p className="text-[11px] text-pretty wrap-anywhere text-muted-foreground">
            {sentences({
              name: AGENT_LABEL[agent],
              old: AGENT_LABEL[before],
              isResting: phase === "idle",
              keeps: remembers(session, next, moves),
              queued: queue.length,
              closing: requests.filter(
                (one) =>
                  one.type === "question" &&
                  !one.blocking &&
                  !answered.includes(one.id),
              ).length,
              outOfReach,
            }).map(([key, text]) => (
              <span key={key}>{`${text} `}</span>
            ))}
          </p>
          {record.isolation === "container" ? (
            <ContainerLine agent={agent} />
          ) : null}
        </>
      )}
    </div>
  );
}

function sentences({
  name,
  old,
  isResting,
  keeps,
  queued,
  closing,
  outOfReach,
}: {
  name: string;
  old: string;
  isResting: boolean;
  keeps: boolean | null;
  queued: number;
  closing: number;
  outOfReach: string[];
}): [key: string, text: string][] {
  const all: [string, string | null | false][] = [
    [
      "when",
      isResting
        ? `Your next message goes to ${name}.`
        : `${name} takes over when ${old} has finished.`,
    ],
    [
      "memory",
      keeps === null
        ? null
        : keeps
          ? "It remembers its own part and gets a summary of the rest."
          : "It gets a summary of this conversation.",
    ],
    [
      "queue",
      queued > 0 &&
        (queued === 1
          ? `The queued message goes to ${name} too.`
          : `The ${queued} queued messages go to ${name} too.`),
    ],
    [
      "question",
      closing > 0 &&
        (closing === 1
          ? `${old}'s open question closes then.`
          : `${old}'s open questions close then.`),
    ],
    [
      "tools",
      outOfReach.length > 0 &&
        `${name} can't use ${listed(outOfReach)}. ${outOfReach.length === 1 ? "It stays" : "They stay"} picked for the other agents.`,
    ],
  ];
  return all.filter((one): one is [string, string] => !!one[1]);
}

/** Whether the session's container has this agent in it. */
function ContainerLine({ agent }: { agent: Agent }) {
  const openSettings = useUiStore((s) => s.openSettings);
  const note = useIsolationNote("container", [agent]);
  if (!note) return null;
  return (
    <PickLine strong={note.blocks}>
      <span>{note.text}</span>
      {note.settings ? (
        <LineButton onClick={() => openSettings("ai", "agent-sandbox")}>
          Set up in Settings…
        </LineButton>
      ) : null}
    </PickLine>
  );
}
