import { useQueries, useQuery } from "@tanstack/react-query";
import { agentCapabilities } from "@/features/agent/api";
import type { Access, Agent, Isolation } from "@/features/agent/contract";
import type { Arm } from "@/features/agent/store";

export function capabilitiesOptions(
  agent: Agent,
  isolation: Isolation,
  access: Access,
) {
  return {
    queryKey: ["agent-capabilities", agent, isolation, access] as const,
    queryFn: () => agentCapabilities(agent, isolation, access),
    // A probe of a program on this machine, which also works offline. An updated CLI can
    // answer differently.
    networkMode: "always" as const,
    staleTime: 60_000,
  };
}

/** What an agent could do where no connection says so yet: in a session that isn't
 *  started, or at an access level it isn't at. */
export function useCapabilities(
  ask: { agent: Agent; isolation: Isolation; access: Access } | null,
) {
  const { agent = "unknown", isolation = "host", access = "edit" } = ask ?? {};
  return useQuery({
    ...capabilitiesOptions(agent, isolation, access),
    enabled: ask !== null,
  });
}

/** The same for each arm of a comparison, in order. */
export function useArmCapabilities(arms: Arm[], isolation: Isolation) {
  return useQueries({
    queries: arms.map(({ agent }) =>
      capabilitiesOptions(agent, isolation, "edit"),
    ),
  });
}
