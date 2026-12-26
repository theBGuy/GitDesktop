import { CaretDownIcon, PlugsIcon } from "@phosphor-icons/react";
import { type ReactNode, useId } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  AGENTS_ID,
  type Agent,
  CAN_ASK,
  type Capabilities,
  type Isolation,
} from "@/features/agent/contract";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { clipTitleFromText } from "@/lib/clip-title";
import { asMcpServerArray, type McpServer } from "@/lib/settings/api";
import {
  isServerAvailable,
  isServerDefaultOn,
  mcpServerUsableBy,
} from "@/lib/settings/mcp";
import { useRepoKeys, useSettings } from "@/lib/settings/queries";
import { settingsDoubt } from "@/lib/settings/trust";
import { useUiStore } from "@/lib/stores/ui";
import { ARIA_DISABLED_CLASS } from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";
import { PICK_CLASS } from "./PickMenu";

export interface Tools {
  /** GitDesktop's own entry, with which the agent can ask another one; null where nothing
   *  offers it. */
  others: { hold: string | null } | null;
  servers: McpServer[];
  /** The repository's own set, with the servers only other agents can use. KEEP IN SYNC
   *  with the engine's `defaults_from`. */
  defaults: string[];
  /** False while the settings that name them are being read, or couldn't be. */
  isRead: boolean;
}

/** Where the agent would work, as far as that decides whether it can ask another one. */
interface Place {
  isolation: Isolation;
  /** Undefined while the CLI hasn't said. */
  capabilities: Pick<Capabilities, "live"> | undefined;
  /** The engine gives a side chat no such tool. */
  isSide?: boolean;
}

/** Why the agent can't ask another one there. KEEP IN SYNC with the engine's `offers_ours`. */
function othersHold(agent: Agent, place: Place): string | null {
  if (place.isolation !== "host")
    return "An agent in a container can't ask another one.";
  return CAN_ASK.includes(agent) && place.capabilities?.live !== false
    ? null
    : `${AGENT_LABEL[agent]} can't ask another agent.`;
}

/** What this repository offers the agent besides its own tools. */
export function useTools(repoPath: string, agent: Agent, place: Place): Tools {
  const settings = useSettings();
  const keys = useRepoKeys(repoPath);
  const offered = asMcpServerArray(settings.data?.mcpServers).filter(
    (one) => one.id !== AGENTS_ID && isServerAvailable(one, keys),
  );
  const mayAsk =
    !settingsDoubt(settings.data) && settings.data?.letAgentsAskAgents === true;
  return {
    others: mayAsk && !place.isSide ? { hold: othersHold(agent, place) } : null,
    servers: offered.filter((one) => mcpServerUsableBy(one, agent)),
    defaults: [
      ...(mayAsk && CAN_ASK.includes(agent) ? [AGENTS_ID] : []),
      ...offered
        .filter((one) => isServerDefaultOn(one, keys))
        .map((one) => one.id),
    ],
    isRead: settings.data !== undefined,
  };
}

/** The names of the picked servers that an agent works without. */
export function useOutOfReach(
  repoPath: string,
  agent: Agent,
  picked: string[],
  capabilities: Pick<Capabilities, "mcp"> | undefined,
): string[] {
  const settings = useSettings();
  const keys = useRepoKeys(repoPath);
  return asMcpServerArray(settings.data?.mcpServers)
    .filter(
      (one) =>
        picked.includes(one.id) &&
        isServerAvailable(one, keys) &&
        (capabilities?.mcp === false || !mcpServerUsableBy(one, agent)),
    )
    .map((one) => one.name);
}

const OTHERS_LABEL = "Other agents";

/** Whether there is anything to pick from. */
export const hasTools = ({ others, servers }: Tools): boolean =>
  others !== null || servers.length > 0;

/** Which of them are on, by id. A pick that is held, or no longer offered, isn't counted. */
function pickedOf(
  { others, servers, defaults }: Tools,
  value: string[] | null,
): string[] {
  const all = value ?? defaults;
  return [
    ...(others?.hold === null ? [AGENTS_ID] : []),
    ...servers.map((one) => one.id),
  ].filter((id) => all.includes(id));
}

function titleOf(picked: string[]): string {
  if (picked.length === 0) return "No tools";
  if (picked.length > 1) return `${picked.length} tools`;
  return picked[0] === AGENTS_ID ? OTHERS_LABEL : "1 tool";
}

/** The set the form shows, by id; null while it can't be told. */
export const shownServers = (
  tools: Tools,
  value: string[] | null,
): string[] | null => value ?? (tools.isRead ? pickedOf(tools, null) : null);

export function ToolsPick({
  tools,
  value,
  held,
  onPick,
}: {
  tools: Tools;
  /** Null = the repository's own set. */
  value: string[] | null;
  held?: string | null;
  onPick: (servers: string[]) => void;
}) {
  if (!hasTools(tools)) return null;
  const title = titleOf(pickedOf(tools, value));
  return (
    <Popover>
      <PopoverTrigger
        render={
          <DisabledReasonButton
            variant="ghost"
            size="sm"
            disabled={!!held}
            reason={held}
            aria-label={`Tools: ${title}`}
            className={PICK_CLASS}
          />
        }
      >
        <PlugsIcon className="size-3.5" />
        {title}
        <CaretDownIcon className="size-3 opacity-60" />
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Tools" className="w-64">
        <ToolsList tools={tools} value={value} onPick={onPick} />
      </PopoverContent>
    </Popover>
  );
}

/** One tool that can be ticked. A held one keeps its tab stop, and its line says why. */
function ToolRow({
  name,
  line,
  isHeld = false,
  checked,
  onCheck,
}: {
  name: string;
  line?: ReactNode;
  isHeld?: boolean;
  checked: boolean;
  onCheck: (on: boolean) => void;
}) {
  const id = useId();
  return (
    <label
      className={cn(
        "flex gap-2 px-1 py-1",
        line ? "items-start" : "items-center",
        isHeld ? "cursor-not-allowed" : "cursor-pointer hover:bg-muted",
      )}
    >
      <Checkbox
        checked={checked}
        readOnly={isHeld}
        aria-disabled={isHeld || undefined}
        aria-labelledby={`${id}-name`}
        aria-describedby={line ? `${id}-line` : undefined}
        className={ARIA_DISABLED_CLASS}
        onCheckedChange={onCheck}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          id={`${id}-name`}
          className={cn("truncate", isHeld && "opacity-50")}
          onMouseEnter={clipTitleFromText}
        >
          {name}
        </span>
        {line ? (
          <span
            id={`${id}-line`}
            className="text-[11px] leading-4 text-pretty text-muted-foreground"
          >
            {line}
          </span>
        ) : null}
      </span>
    </label>
  );
}

export function ToolsList({
  tools,
  value,
  onPick,
}: {
  tools: Tools;
  value: string[] | null;
  onPick: (servers: string[]) => void;
}) {
  const openSettings = useUiStore((s) => s.openSettings);
  const { others } = tools;
  const picked = pickedOf(tools, value);
  /** With what isn't in this list, such as a server only the other agents can use. */
  const all = value ?? tools.defaults;
  const without = (id: string) => all.filter((one) => one !== id);
  return (
    <div className="flex flex-col gap-0.5">
      {others ? (
        <ToolRow
          name={OTHERS_LABEL}
          line={others.hold ?? "Can ask another agent for a second opinion."}
          isHeld={others.hold !== null}
          checked={picked.includes(AGENTS_ID)}
          onCheck={(on) =>
            onPick([...(on ? [AGENTS_ID] : []), ...without(AGENTS_ID)])
          }
        />
      ) : null}
      {tools.servers.map(({ id, name }) => (
        <ToolRow
          key={id}
          name={name}
          checked={picked.includes(id)}
          onCheck={(on) => onPick([...without(id), ...(on ? [id] : [])])}
        />
      ))}
      <Button
        variant="ghost"
        size="sm"
        className="mt-0.5 justify-start text-muted-foreground"
        onClick={() => openSettings("mcp-servers")}
      >
        Manage servers…
      </Button>
    </div>
  );
}
