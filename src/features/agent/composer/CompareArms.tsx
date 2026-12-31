import { PlusIcon, XIcon } from "@phosphor-icons/react";
import { type KeyboardEvent, useRef, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import type { Agent, Permission } from "@/features/agent/contract";
import {
  AgentPicker,
  ModelPicker,
} from "@/features/agent/pickers/AgentPickers";
import {
  type Arm,
  type StartChoices,
  useAgentStore,
} from "@/features/agent/store";
import { AGENT_LABEL, PERMISSION_LABEL } from "@/features/agent/words/copy";
import { type AgentKind, isAgentKind } from "@/lib/ai/agent";
import { REPORTS_COST } from "@/lib/ai/agent-capabilities";
import { formatUsd } from "@/lib/ai/cost";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { EffortPick } from "./AgentModel";
import { AgentNote } from "./AgentNote";
import { detailOf, LooserLine } from "./Permission";
import { AGENTS, eachOnce, notesFor, otherNotes } from "./start-choices";
import { armHold, type Start } from "./use-start";

/** Another agent than the ones there, while there is one: the same one twice mostly
 *  answers the same. */
function nextArm(arms: { agent: Agent }[]): Arm {
  const taken = arms.map(({ agent }) => agent);
  const agent = AGENTS.find((one) => !taken.includes(one)) ?? AGENTS[0];
  return { agent, model: "", effort: "" };
}

export const comparePicks = (choices: StartChoices): Partial<StartChoices> => ({
  compareWith: [nextArm([choices])],
});

const noCost = (agent: Agent) =>
  isAgentKind(agent) && REPORTS_COST[agent]
    ? `${AGENT_LABEL[agent]} has no cost on record here yet.`
    : `${AGENT_LABEL[agent]} reports no cost.`;

/** What one session with each of them may cost, from the average of that agent's own
 *  sessions in this repository, and who isn't counted. Null while none had a price. */
function useEstimate(repoPath: string, agents: Agent[]): string | null {
  const summaries = useAgentStore((s) => s.summaries);
  const averages = new Map<Agent, number>();
  for (const agent of agents) {
    // A price in one of its sessions is from the agent that had it before.
    if (!isAgentKind(agent) || !REPORTS_COST[agent]) continue;
    const costs = Object.values(summaries).flatMap((one) =>
      one.repoPath === repoPath && one.agent === agent && one.costUsd
        ? [one.costUsd]
        : [],
    );
    if (costs.length > 0)
      averages.set(agent, costs.reduce((a, b) => a + b) / costs.length);
  }
  if (averages.size === 0) return null;
  const total = agents.reduce((sum, one) => sum + (averages.get(one) ?? 0), 0);
  const others = agents.filter((one) => !averages.has(one)).map(noCost);
  return [
    `About ${formatUsd(total)} in total, from what your past sessions cost.`,
    ...eachOnce(others),
  ].join(" ");
}

/** Who gets the same task. The first one is the main choice, the others stand in
 *  `compareWith`. */
export function CompareArms({
  repoPath,
  start,
  wanted,
  showsTools,
}: {
  repoPath: string;
  start: Start;
  /** The permission that is picked, which the main choice's can stand in for. */
  wanted: Permission;
  /** The main choice's tools have a control below, with the note about them. */
  showsTools: boolean;
}) {
  const { choices, pick, count, pickedArms } = start;
  const { agent, model, effort, permission, isolation, workspace } = choices;
  const others = choices.compareWith ?? [];
  const arms = [{ agent, model, effort, permission }, ...others];
  const estimate = useEstimate(
    repoPath,
    arms.map((arm) => arm.agent),
  );
  const [stop, setStop] = useState(0);
  const addRef = useRef<HTMLButtonElement>(null);
  const tabStop = Math.min(stop, arms.length - 1);

  // An arm follows the main choice's permission, unless it needed a pick of its own.
  const write = (next: Arm[]) => pick({ compareWith: next });
  function change(index: number, patch: Partial<Arm>) {
    if (index === 0) pick(patch);
    else
      write(
        pickedArms.map((arm, at) =>
          at === index - 1 ? { ...arm, ...patch } : arm,
        ),
      );
  }
  function remove(index: number) {
    if (index > 0) write(pickedArms.filter((_, at) => at !== index - 1));
    else {
      const [{ agent: who, model: which, effort: how }, ...rest] = pickedArms;
      pick({ agent: who, model: which, effort: how });
      write(rest);
    }
    addRef.current?.focus();
  }
  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    // The pickers in a row have arrow keys of their own.
    const { row } = (e.target as HTMLElement).dataset;
    if (row === undefined || hasChordModifier(e)) return;
    listKeyboardNav({
      items: arms.map((_, index) => index),
      activeIndex: Number(row),
      onActivate: setStop,
      rowKey: String,
    })(e);
  }

  return (
    <section aria-label="Agents to compare" className="flex flex-col gap-2">
      <ul onKeyDown={onKeyDown} className="border">
        {arms.map((arm, index) => {
          const hold = armHold.remove(count);
          // The main choice has the note of its level, and its question, under the form.
          const own = index > 0 ? start.arms[index - 1] : undefined;
          const looser = own?.looser;
          // The line under the form is about the main choice's agent and level. While that one
          // has a question there is none, and an arm of the same agent then has either the same
          // question or another level.
          const isSaidBelow =
            arm.agent === agent && arm.permission === permission;
          const detail =
            own && !looser && arm.permission && !isSaidBelow
              ? detailOf(arm.permission, {
                  isolation,
                  agent: arm.agent,
                  workspace: workspace.mode,
                  approvals: own.capabilities?.approvals ?? true,
                })
              : undefined;
          const saidInForm = start.looser
            ? []
            : notesFor(start.capabilities, wanted);
          /** The one this arm's stands in for, where it isn't its own. */
          const asked = pickedArms[index - 1]?.permission ?? permission;
          const lossNotes =
            own &&
            !looser &&
            arm.permission &&
            asked &&
            asked !== arm.permission
              ? notesFor(own.capabilities, asked)
              : [];
          const notes = own
            ? eachOnce([
                ...(!looser && arm.permission
                  ? notesFor(own.capabilities, arm.permission)
                  : []),
                ...otherNotes(
                  own.capabilities,
                  looser ? null : (arm.permission ?? null),
                ),
              ]).filter((one) => !lossNotes.includes(one))
            : otherNotes(
                start.capabilities,
                start.looser ? null : permission,
                showsTools,
              ).filter((one) => !saidInForm.includes(one));
          return (
            <li
              key={index}
              data-row={index}
              tabIndex={index === tabStop ? 0 : -1}
              aria-label={`Agent ${index + 1}: ${AGENT_LABEL[arm.agent]}`}
              onFocus={() => setStop(index)}
              className="flex flex-wrap items-center gap-1.5 px-2 py-1.5 outline-none not-first:border-t focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <span className="w-4 shrink-0 text-right text-muted-foreground">
                {index + 1}
              </span>
              <AgentPicker
                value={arm.agent as AgentKind}
                // A permission picked for one agent says nothing about another.
                onChange={(next) =>
                  change(index, {
                    agent: next,
                    model: "",
                    ...(index > 0 && { permission: undefined }),
                  })
                }
              />
              <ModelPicker
                value={arm.model}
                onChange={(next) =>
                  change(index, { agent: arm.agent, model: next })
                }
                agent={arm.agent as AgentKind}
              />
              <EffortPick
                agent={arm.agent as AgentKind}
                model={arm.model}
                isolation={isolation}
                effort={arm.effort}
                onEffort={(next) => change(index, { effort: next })}
              />
              {arm.permission && !looser && arm.permission !== permission ? (
                <span className="text-[11px] text-muted-foreground">
                  {PERMISSION_LABEL[arm.permission]}
                </span>
              ) : null}
              <DisabledReasonButton
                variant="ghost"
                size="icon-xs"
                wrapperClassName="ml-auto"
                aria-label={`Remove agent ${index + 1}`}
                disabled={hold !== null}
                reason={hold}
                onClick={() => remove(index)}
              >
                <XIcon />
              </DisabledReasonButton>
              {looser ? (
                <div className="basis-full pl-8">
                  <LooserLine
                    looser={looser}
                    onPick={(next) => change(index, { permission: next })}
                  />
                </div>
              ) : null}
              {detail ? (
                <p className="basis-full pl-8 text-[11px] text-pretty text-muted-foreground">
                  {detail}
                </p>
              ) : null}
              {/* There from the start, so that a screen reader says what comes into it. Empty
                  it takes the gap beside it back, and wraps to no line of its own. */}
              {index > 0 ? (
                <div
                  role="status"
                  aria-atomic={false}
                  className="flex basis-full flex-col gap-1.5 pl-8 empty:-ms-1.5 empty:basis-0 empty:pl-0"
                >
                  {lossNotes.map((note) => (
                    <AgentNote
                      key={note}
                      agent={arm.agent}
                      text={note}
                      className="text-muted-foreground"
                    />
                  ))}
                </div>
              ) : null}
              {notes.map((note) => (
                <AgentNote
                  key={note}
                  agent={arm.agent}
                  text={note}
                  className="basis-full pl-8 text-muted-foreground"
                />
              ))}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <DisabledReasonButton
          ref={addRef}
          variant="outline"
          size="xs"
          disabled={armHold.add(count) !== null}
          reason={armHold.add(count)}
          onClick={() => write([...pickedArms, nextArm(arms)])}
        >
          <PlusIcon />
          Add an agent
        </DisabledReasonButton>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => pick({ compareWith: undefined })}
        >
          Use one agent
        </Button>
        {estimate === null ? null : <span>{estimate}</span>}
      </div>
    </section>
  );
}
