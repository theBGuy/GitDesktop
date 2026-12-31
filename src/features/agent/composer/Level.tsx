import { FlaskIcon, LightbulbIcon } from "@phosphor-icons/react";
import type { KeyboardEvent } from "react";
import type { Access, Agent, ResearchStyle } from "@/features/agent/contract";
import {
  ACCESS_LABEL,
  RESEARCH_STYLE_LABEL,
} from "@/features/agent/words/copy";
import { ACCESS_ICON, choicesHelp } from "@/features/agent/words/timeline";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { cn } from "@/lib/utils";
import { PickMenu, type PickOption } from "./PickMenu";

const LEVELS = ["research", "plan", "edit"] as const satisfies Access[];
const STEP: Partial<Record<string, number>> = { ArrowLeft: -1, ArrowRight: 1 };

/** The three levels side by side, for a new session. */
export function LevelButtons({
  value,
  onPick,
}: {
  value: Access;
  onPick: (level: Access) => void;
}) {
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = STEP[e.key];
    if (!step || hasChordModifier(e)) return;
    e.preventDefault();
    const buttons = [...e.currentTarget.querySelectorAll("button")];
    const at = buttons.indexOf(e.target as HTMLButtonElement);
    const next = (at + step + LEVELS.length) % LEVELS.length;
    onPick(LEVELS[next]);
    buttons[next].focus();
  }
  return (
    <div
      role="group"
      aria-label="What the agent may do"
      className="flex shrink-0 border border-input"
      onKeyDown={onKeyDown}
    >
      {LEVELS.map((level) => {
        const LevelIcon = ACCESS_ICON[level];
        const on = level === value;
        return (
          <button
            key={level}
            type="button"
            aria-pressed={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onPick(level)}
            className={cn(
              "flex h-6.5 items-center gap-1.5 px-2 text-xs font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
              // The line is a border, which forced colours keep.
              on
                ? "relative bg-accent text-accent-foreground after:absolute after:inset-x-0 after:bottom-0 after:border-b-2 after:border-current"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <LevelIcon className="size-3.5" />
            {ACCESS_LABEL[level]}
          </button>
        );
      })}
    </div>
  );
}

/** The same in one button, for a session. */
export function LevelMenu({
  value,
  agent,
  approvals,
  onPick,
  held,
  editHeld,
}: {
  value: Access;
  agent: Agent;
  /** Whether the agent can ask; undefined while that isn't known. */
  approvals: boolean | undefined;
  onPick: (level: Access) => void;
  held: string | null;
  /** Why Edit can't be picked now. */
  editHeld?: string;
}) {
  const options: PickOption<Access>[] = LEVELS.map((level) => ({
    value: level,
    label: ACCESS_LABEL[level],
    detail:
      level === "edit"
        ? "It can change files."
        : choicesHelp(level, "none", "unknown", "host", agent, approvals),
    held: level === "edit" ? editHeld : undefined,
  }));
  return (
    <PickMenu
      name="What the agent may do"
      text={ACCESS_LABEL[value]}
      icon={ACCESS_ICON[value]}
      value={value}
      options={options}
      held={held}
      onPick={onPick}
    />
  );
}

const STYLES = ["brainstorm", "deep"] as const satisfies ResearchStyle[];
const STYLE_ICON: Record<ResearchStyle, typeof FlaskIcon> = {
  brainstorm: LightbulbIcon,
  deep: FlaskIcon,
  unknown: FlaskIcon,
};

export function ResearchStylePick({
  value,
  onPick,
}: {
  value: ResearchStyle;
  onPick: (style: ResearchStyle) => void;
}) {
  return (
    <PickMenu
      name="Kind of research"
      text={RESEARCH_STYLE_LABEL[value]}
      icon={STYLE_ICON[value]}
      value={value}
      options={STYLES.map((style) => ({
        value: style,
        label: RESEARCH_STYLE_LABEL[style],
      }))}
      onPick={onPick}
    />
  );
}
