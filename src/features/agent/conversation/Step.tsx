import { useAgentStore } from "@/features/agent/store";
import type { DiffTarget } from "./context";
import { StepScopeContext } from "./context";
import { namesOf, useWorkFolder } from "./folder";
import type { ToolItem } from "./group";
import { ToolRow } from "./items/ToolRow";

/** One step drawn outside the timeline, as it would be in it. */
export function Step({
  sessionId,
  step,
  turnId,
  onViewDiff,
}: {
  sessionId: string;
  step: ToolItem;
  turnId: string;
  onViewDiff: (target: DiffTarget) => void;
}) {
  const record = useAgentStore((s) => s.open[sessionId]?.record);
  const folder = useWorkFolder(sessionId);
  const canStopItem = useAgentStore(
    (s) => s.open[sessionId]?.capabilities.stopItem ?? false,
  );
  if (!record) return null;
  return (
    <StepScopeContext
      value={{
        sessionId,
        folder,
        folders: namesOf(folder, record),
        canStopItem,
        rewindHold: null,
        forkHold: null,
        isCommitting: false,
        onViewDiff,
      }}
    >
      <ToolRow item={step} turnId={turnId} />
    </StepScopeContext>
  );
}
