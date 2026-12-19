import { PlusIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useState } from "react";
import {
  ignoreHeldEnter,
  markSwapStop,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { AgentKind } from "@/lib/ai/agent";
import {
  CONTAINER_BLOCKED_FALLBACK,
  CONTAINER_BLOCKED_REASON,
  CONTAINER_CAPABLE,
} from "@/lib/ai/agent-capabilities";
import { formatUsd, type RunCostEstimate } from "@/lib/ai/cost";
import { useEffortControl } from "@/lib/ai/effort-levels";
import {
  AgentPicker,
  EffortNote,
  EffortPicker,
  type Isolation,
  imageMissingAgentText,
  ModelPicker,
} from "./AgentPickers";

/** One arm of a best-of-N run: which agent/model/effort attacks the task. */
export interface EnsembleArm {
  agent: AgentKind;
  model: string;
  effort: string;
}

// Best-of-N earns its (multiplied) cost only when the arms are genuinely
// different — same model N times mostly re-samples noise, while different
// providers/models attack a task from different angles. So the dialog defaults to
// two arms and invites you to vary them; 2 is the floor (it's an ensemble), 5 the
// ceiling (cost climbs linearly and review gets unwieldy past that).
const MIN_ARMS = 2;
const MAX_ARMS = 5;

/** The cost notes the summary line adds when any arm runs that agent, in this order. */
const ARM_NOTES: Partial<Record<AgentKind, string>> = {
  copilot: " · Copilot arms are premium requests",
  antigravity: " · Antigravity arms use your weekly Antigravity quota",
};

/**
 * Sets up and confirms a best-of-N run: one editable arm per agent (its own
 * agent/model/effort), an upfront cost estimate that scales with the arm count,
 * and the explicit opt-in. This is the cost guardrail for the fan-out — multi-agent
 * runs are deliberate spend, never a default.
 */
export function EnsembleRunDialog({
  open,
  onOpenChange,
  seed,
  estimate,
  imageAgents,
  isolation,
  onRun,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Config the arms start from (the composer's current agent/model/effort). */
  seed: EnsembleArm;
  estimate: RunCostEstimate;
  /** Agent CLIs the saved image config bakes in — set ONLY when this run starts
   *  containerized AND settings resolved; `undefined` (worktree isolation, or an
   *  unknown config) means no arm can be judged, so none warns. */
  imageAgents?: readonly AgentKind[];
  /** The isolation every arm runs under, for the effort pickers; null while
   *  it isn't known yet (settings unresolved, no Options override). */
  isolation: Isolation | null;
  onRun: (arms: EnsembleArm[]) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-confirm-section className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Run this task several ways</DialogTitle>
          <DialogDescription>
            Each arm runs the same task in its own worktree with its own
            agent/model — vary them to get genuinely different approaches, then
            keep the best. Every arm is billed separately.
          </DialogDescription>
        </DialogHeader>
        {/* Remount on open so the arms re-seed from the current composer config. */}
        {open && (
          <EnsembleArms
            seed={seed}
            estimate={estimate}
            imageAgents={imageAgents}
            isolation={isolation}
            onCancel={() => onOpenChange(false)}
            onRun={(arms) => {
              onOpenChange(false);
              onRun(arms);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function EnsembleArms({
  seed,
  estimate,
  imageAgents,
  isolation,
  onCancel,
  onRun,
}: {
  seed: EnsembleArm;
  estimate: RunCostEstimate;
  imageAgents?: readonly AgentKind[];
  isolation: Isolation | null;
  onCancel: () => void;
  onRun: (arms: EnsembleArm[]) => void;
}) {
  // A stable per-row key so React reconciles add/remove correctly — an index key
  // would mis-associate the controlled pickers when a middle arm is removed. The
  // key is dialog-only; it's stripped before the arms are run.
  const [arms, setArms] = useState<(EnsembleArm & { key: string })[]>(() => [
    { ...seed, key: crypto.randomUUID() },
    { ...seed, key: crypto.randomUUID() },
  ]);
  // A removed arm hands focus to the next arm's agent picker (never another
  // arm's X), else the previous one's, else Add arm.
  const swapFocus = useConfirmSwapFocus();

  const patchArm = (i: number, patch: Partial<EnsembleArm>) =>
    setArms((a) => a.map((arm, j) => (j === i ? { ...arm, ...patch } : arm)));
  const addArm = () =>
    setArms((a) =>
      a.length < MAX_ARMS
        ? [...a, { ...a[a.length - 1], key: crypto.randomUUID() }]
        : a,
    );
  const removeArm = (i: number) =>
    setArms((a) => (a.length > MIN_ARMS ? a.filter((_, j) => j !== i) : a));

  const { perSession, sampleSize } = estimate;
  const total = perSession != null ? perSession * arms.length : null;
  const armNotes = Object.entries(ARM_NOTES)
    .filter(([agent]) => arms.some((a) => a.agent === agent))
    .map(([, note]) => note)
    .join("");

  // An agent that can't run in a container blocks its arm. A missing image agent
  // only warns: a stale image can legitimately carry MORE agents than the saved
  // config lists, and the backend rejects turn 1 anyway.
  const containerBlocked = (agent: AgentKind) =>
    isolation === "container" && !CONTAINER_CAPABLE[agent];
  const armNotice = (agent: AgentKind): string | null => {
    if (containerBlocked(agent))
      return CONTAINER_BLOCKED_REASON[agent] ?? CONTAINER_BLOCKED_FALLBACK;
    if (imageAgents !== undefined && !imageAgents.includes(agent))
      return imageMissingAgentText(agent);
    return null;
  };
  // Run names the first blocked arm in display order.
  const firstBlocked = arms.find((a) => containerBlocked(a.agent));
  const runBlocked = firstBlocked !== undefined;
  const missingSummary = arms
    .map((arm, i) => {
      const notice = armNotice(arm.agent);
      return notice ? `Arm ${i + 1}: ${notice}` : "";
    })
    .filter(Boolean)
    .join(" ");
  // Content already present when a live region enters the a11y tree is never
  // announced, and this dialog remounts on every open — so the region mounts empty
  // and takes its text from an effect. The visible lines stay render-derived.
  const [announced, setAnnounced] = useState("");
  useEffect(() => {
    setAnnounced(missingSummary);
  }, [missingSummary]);

  return (
    <>
      <p role="status" aria-live="polite" className="sr-only">
        {announced}
      </p>
      <div className="space-y-1.5">
        {arms.map((arm, i) => (
          <EnsembleArmRow
            key={arm.key}
            arm={arm}
            index={i}
            isolation={isolation}
            canRemove={arms.length > MIN_ARMS}
            removeRef={swapFocus(arm.key)}
            notice={armNotice(arm.agent)}
            onPatch={(patch) => patchArm(i, patch)}
            onRemove={() => removeArm(i)}
          />
        ))}
      </div>

      <div className="flex items-center justify-between gap-2">
        <Button
          data-confirm-fallback
          size="sm"
          variant="ghost"
          disabled={arms.length >= MAX_ARMS}
          onClick={addArm}
          onKeyDown={ignoreHeldEnter}
        >
          <PlusIcon data-icon="inline-start" />
          Add arm
        </Button>
        <p className="min-w-0 text-right text-[11px] text-muted-foreground">
          {total != null ? (
            <>
              Estimated{" "}
              <span className="tabular-nums text-foreground">
                ~{formatUsd(total)}
              </span>{" "}
              · {arms.length} × {formatUsd(perSession ?? 0)} avg of your last{" "}
              {sampleSize}
            </>
          ) : (
            <>{arms.length} agents, each billed separately</>
          )}
          {armNotes}
        </p>
      </div>

      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <DisabledReasonButton
          disabled={runBlocked}
          reason={
            firstBlocked
              ? (CONTAINER_BLOCKED_REASON[firstBlocked.agent] ??
                CONTAINER_BLOCKED_FALLBACK)
              : null
          }
          onClick={() =>
            onRun(
              arms.map((a) => ({
                agent: a.agent,
                model: a.model,
                effort: a.effort,
              })),
            )
          }
        >
          Run {arms.length} agents
        </DisabledReasonButton>
      </DialogFooter>
    </>
  );
}

/** One arm's row, its own component so the effort query runs per arm (arms
 *  with the same agent and model share one answer). `isolation` null = not
 *  known yet, so nothing is asked. */
function EnsembleArmRow({
  arm,
  index,
  isolation,
  canRemove,
  removeRef,
  notice,
  onPatch,
  onRemove,
}: {
  arm: EnsembleArm;
  index: number;
  isolation: Isolation | null;
  canRemove: boolean;
  removeRef: ReturnType<ReturnType<typeof useConfirmSwapFocus>>;
  /** The arm's own warning line (a container block or a missing image agent). */
  notice: string | null;
  onPatch: (patch: Partial<EnsembleArm>) => void;
  onRemove: () => void;
}) {
  const control = useEffortControl(
    isolation === null
      ? null
      : { kind: arm.agent, binPath: null, model: arm.model, isolation },
    arm.effort,
  );
  const noteId = useId();
  return (
    <div
      ref={markSwapStop('[aria-label="Agent"]')}
      data-confirm-row
      className="flex flex-wrap items-center gap-1.5 border bg-muted/30 px-2 py-1.5"
    >
      <span className="w-4 shrink-0 text-center text-[11px] text-muted-foreground tabular-nums">
        {index + 1}
      </span>
      <AgentPicker
        value={arm.agent}
        // Re-picking the same agent (a held Enter landing here after a
        // removal) keeps the arm's model.
        onChange={(agent) => {
          if (agent !== arm.agent) onPatch({ agent, model: "" });
        }}
      />
      <ModelPicker
        value={arm.model}
        onChange={(model) => onPatch({ model })}
        agent={arm.agent}
      />
      <EffortPicker
        value={arm.effort}
        onChange={(effort) => onPatch({ effort })}
        control={control}
        describedBy={control.line ? noteId : undefined}
      />
      <Button
        ref={removeRef}
        size="icon-xs"
        variant="ghost"
        className="ml-auto text-muted-foreground"
        disabled={!canRemove}
        onClick={onRemove}
        aria-label={`Remove arm ${index + 1}`}
      >
        <XIcon />
      </Button>
      {notice && (
        // `basis-full` wraps the line under the row's controls; the text
        // carries the meaning, the token only tones it.
        <p className="flex basis-full items-center gap-1.5 text-[11px] text-warning">
          <WarningIcon
            weight="fill"
            className="size-3.5 shrink-0"
            aria-hidden
          />
          {notice}
        </p>
      )}
      {control.line && (
        <div className="basis-full">
          <EffortNote id={noteId} line={control.line} />
        </div>
      )}
    </div>
  );
}
