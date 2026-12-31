import { CaretDownIcon } from "@phosphor-icons/react";
import { type ReactNode, useId, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LabeledGroup } from "@/components/form/labeled-group";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { Agent, Isolation } from "@/features/agent/contract";
import {
  AgentPicker,
  EffortNote,
  EffortPicker,
  ModelPicker,
} from "@/features/agent/pickers/AgentPickers";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import type { AgentKind } from "@/lib/ai/agent";
import { useEffortControl } from "@/lib/ai/effort-levels";
import { clipTitleFromText } from "@/lib/clip-title";
import { modelName } from "./model-name";
import { PICK_CLASS } from "./PickMenu";

interface EffortProps {
  agent: AgentKind;
  model: string;
  isolation: Isolation;
  effort: string;
  onEffort: (effort: string) => void;
}

/** The effort levels this agent and model have, with why one is missing. */
export function EffortPick({
  agent,
  model,
  isolation,
  effort,
  onEffort,
}: EffortProps) {
  const noteId = useId();
  const control = useEffortControl(
    {
      kind: agent,
      binPath: null,
      model,
      isolation: isolation === "container" ? "container" : "worktree",
    },
    effort,
  );
  return (
    <>
      <EffortPicker
        value={effort}
        onChange={onEffort}
        control={control}
        describedBy={control.line ? noteId : undefined}
      />
      {/* In a row of controls it takes a line of its own, below them. */}
      <span className="order-last basis-full empty:hidden">
        <EffortNote id={noteId} line={control.line} />
      </span>
    </>
  );
}

/** One button that names the agent and its model, over the pickers of both. */
export function AgentModelPick({
  agent,
  model,
  held = null,
  onAgent,
  onModel,
  onClose,
  agentNote,
  children,
}: {
  agent: Agent;
  model: string;
  /** Why neither can be changed now. */
  held?: string | null;
  onAgent: (agent: AgentKind) => void;
  /** Called once the model is settled on, when the pickers close. */
  onModel: (model: string) => void;
  onClose?: () => void;
  /** About the agent just picked, below its picker. */
  agentNote?: ReactNode;
  /** More choices about the agent, below its model. */
  children?: ReactNode;
}) {
  // The model box answers every letter typed in it.
  const [typed, setTyped] = useState<string | null>(null);
  const kind = agent as AgentKind;
  const shown = typed ?? model;
  // Other agents' ids tell models apart by their spelling, so those stay.
  const isNamed = typed === null && agent === "claude";
  const id = shown.trim();
  const name = [AGENT_LABEL[agent], isNamed ? modelName(id) : id]
    .filter(Boolean)
    .join(" ");
  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) onClose?.();
        if (open || typed === null) return;
        setTyped(null);
        if (typed.trim() !== model) onModel(typed.trim());
      }}
    >
      <PopoverTrigger
        render={
          <DisabledReasonButton
            variant="ghost"
            size="sm"
            disabled={held !== null}
            reason={held}
            aria-label={`Agent and model: ${name}`}
            className={PICK_CLASS}
          />
        }
      >
        <span className="truncate" onMouseEnter={clipTitleFromText}>
          {name}
        </span>
        <CaretDownIcon className="size-3 opacity-60" />
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Agent and model">
        <LabeledGroup label="Agent">
          <AgentPicker
            value={kind}
            onChange={(next) => {
              setTyped(null);
              if (next !== agent) onAgent(next);
            }}
          />
        </LabeledGroup>
        {agentNote ? (
          <div className="has-[>:empty]:-mt-2.5">{agentNote}</div>
        ) : null}
        <LabeledGroup label="Model">
          <ModelPicker value={shown} onChange={setTyped} agent={kind} />
        </LabeledGroup>
        {children}
      </PopoverContent>
    </Popover>
  );
}
