// Whether a new session can run in a container here, and what to say about it.
import type {
  Access,
  Agent,
  Isolation,
  NewWorkspace,
} from "@/features/agent/contract";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { isAgentKind } from "@/lib/ai/agent";
import { CONTAINER_CAPABLE } from "@/lib/ai/agent-capabilities";
import {
  type ContainerStatus,
  OPENCODE_IMAGE_OUTDATED_NOTE,
} from "@/lib/ai/sandbox";
import { useContainerStatus } from "@/lib/ai/sandbox-queries";
import { useSettings } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";

/** Why Container can't be picked for a session that only reads. */
export const READS_HERE =
  "Research and Plan run on this computer. They only read.";
/** The engine takes a container only with a worktree of the session's own. */
export const NOT_IN_CHECKOUT =
  "A session in a container can't work in your current checkout.";

const RUNTIME_LABEL = { docker: "Docker", podman: "Podman" } as const;
const NO_PROVIDERS: string[] = [];

export interface IsolationNote {
  text: string;
  /** Nothing can start until this is put right. */
  blocks: boolean;
  /** Settings has what puts it right. */
  settings: boolean;
  /** It isn't repeated while the line under the box says it. */
  once?: boolean;
  /** Looks again; true = it is put right. */
  retry?: () => Promise<boolean>;
}

/** Why a session with this isolation can't edit there. */
export const checkoutHold = (
  isolation: Isolation | undefined,
  mode: NewWorkspace["mode"],
): string | null =>
  isolation === "container" && mode === "checkout" ? NOT_IN_CHECKOUT : null;

const note = (
  text: string,
  { blocks = false, settings = false } = {},
): IsolationNote => ({ text, blocks, settings });

/** Why an agent can't work in a container; null when it can. */
export const containerHold = (agent: Agent): string | null =>
  isAgentKind(agent) && !CONTAINER_CAPABLE[agent]
    ? `${AGENT_LABEL[agent]} runs on this computer only, not in a container.`
    : null;

function containerNote({
  agents,
  imageAgents,
  status,
  failed,
}: {
  agents: Agent[];
  imageAgents: readonly string[];
  status: ContainerStatus | undefined;
  failed: boolean;
}): IsolationNote | null {
  const outside = agents.map(containerHold).find((one) => one !== null);
  if (outside) return note(outside, { blocks: true });
  if (!status)
    return note(
      failed
        ? "The container couldn't be checked. The session checks it again when it starts."
        : "Checking the container…",
    );
  if (!status.runtime)
    return note("A container needs Docker or Podman, and neither was found.", {
      blocks: true,
      settings: true,
    });
  const runtime = RUNTIME_LABEL[status.runtime];
  if (!status.ready)
    return note(`${runtime} isn't running. Start it, then try again.`, {
      blocks: true,
    });
  if (!status.imagePresent)
    return note(`${runtime} is ready, but the agent image isn't built yet.`, {
      blocks: true,
      settings: true,
    });
  const missing = agents.find((one) => !imageAgents.includes(one));
  if (missing)
    return note(
      `The agent image was built without ${AGENT_LABEL[missing]}. Add it in Settings and build the image again.`,
      { settings: true },
    );
  if (status.opencodeOutdated && agents.includes("opencode"))
    return note(OPENCODE_IMAGE_OUTDATED_NOTE, { settings: true });
  return status.imageMatches
    ? null
    : note(
        "The agent image is older than your settings. Build it again to apply them.",
        { settings: true },
      );
}

/** The containers here, looked for only while `isAsked` and the tab shows. */
function useStatus(isAsked: boolean) {
  const settings = useSettings().data;
  const showing = useUiStore((s) => s.repoTab === "agent");
  return useContainerStatus({
    nodeVersion: settings?.agentImageNodeVersion ?? "",
    providers: settings?.agentImageProviders ?? NO_PROVIDERS,
    enabled: isAsked && showing && !!settings,
  });
}

/** Whether this agent can work in a container here, as far as is known. */
export function useCanContain(agent: Agent, isAsked: boolean): boolean {
  const imageAgents = useSettings().data?.agentImageProviders ?? NO_PROVIDERS;
  const { data: status } = useStatus(isAsked);
  if (!status || !imageAgents.includes(agent)) return false;
  return !containerNote({ agents: [agent], imageAgents, status, failed: false })
    ?.blocks;
}

/** The note for a new session. `wanted` = what is picked, or the default, which counts
 *  again at Edit. */
export function useStartNote(
  start: { access: Access; workspace: NewWorkspace; isolation: Isolation },
  wanted: Isolation,
  agents: Agent[],
): IsolationNote | null {
  const place = useIsolationNote(start.isolation, agents);
  if (start.access !== "edit")
    return wanted === "container" ? note(READS_HERE) : null;
  const hold = checkoutHold(start.isolation, start.workspace.mode);
  return hold ? note(hold, { blocks: true }) : place;
}

/** Null = nothing to say. A container that can't work holds Start; one that may work only
 *  warns, since the backend checks again. */
export function useIsolationNote(
  isolation: Isolation,
  agents: Agent[],
): IsolationNote | null {
  const settings = useSettings().data;
  const contained = isolation === "container";
  const status = useStatus(contained);
  if (contained)
    return containerNote({
      agents,
      imageAgents: settings?.agentImageProviders ?? NO_PROVIDERS,
      status: status.data,
      failed: status.isError,
    });
  return settings?.agentIsolation === "container"
    ? note(
        "Your settings run agents in a container. This session runs on this computer instead.",
      )
    : null;
}
