import { GaugeIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useState } from "react";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type AgentKind, isAgentKind } from "@/lib/ai/agent";
import {
  type EffortControlState,
  effortSelectItems,
} from "@/lib/ai/effort-levels";
import { modelPickerEmptyText, useAgentModels } from "@/lib/ai/models";
import { refusesEscape } from "@/lib/combobox-escape";
import { useUiStore } from "@/lib/stores/ui";
import { ARIA_DISABLED_CLASS } from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";

/** The height a view's content keeps beside its docked composer bar: below it
 *  the bar stops growing into the content and scrolls inside itself instead. */
export const DOCKED_CONTENT_MIN_PX = 64;

/** Floor fits the "Default model" placeholder; the class's max width caps the box. */
export const MODEL_INPUT_SIZE_MIN = 14;
export const MODEL_INPUT_SIZE_MAX = 40;

/** The model input's `size`: the value's length plus one for the caret, clamped. */
export function modelInputSize(value: string): number {
  return Math.min(
    MODEL_INPUT_SIZE_MAX,
    Math.max(MODEL_INPUT_SIZE_MIN, value.length + 1),
  );
}

/** The model for a run: the agent's models are searchable — its live catalog
 *  where the CLI can list one (opencode, Codex, Copilot, Antigravity), else
 *  that CLI's static suggestions — and any other id typed here reaches the CLI
 *  verbatim (custom providers publish ids no static list can carry), except
 *  that Antigravity refuses one starting with "-" or holding whitespace or
 *  control characters. `""` is the account default and shows the placeholder. */
export function ModelPicker({
  value,
  onChange,
  agent,
  className,
}: {
  value: string;
  onChange: (m: string) => void;
  agent: AgentKind;
  /** Merged last onto the input group, its row's flex item. */
  className?: string;
}) {
  // Listing a CLI's catalog spawns it, so the probe waits for intent to pick a
  // model — sticky, so the list stays put for the rest of the picker's life.
  const [wanted, setWanted] = useState(false);
  // Agent-tab-scoped by design, a backstop: every call site renders under the agent
  // tab's <Activity>, whose hidden subtree already fetches nothing.
  const agentTabShowing = useUiStore((s) => s.repoTab === "agent");
  const available = useAgentModels(agent, {
    enabled: wanted && agentTabShowing,
  });
  // Verbatim: the CLI orders its own catalog (opencode puts its providers
  // first, codex sorts by priority), and the fallback is that CLI's static
  // suggestions.
  const models = available.data?.models ?? [];

  return (
    <Combobox
      items={models}
      // The input text is the source of truth — a typed id needs no match.
      inputValue={value}
      onInputValueChange={(model, details) => {
        if (!refusesEscape(details)) onChange(model);
      }}
      // UNCLAMPED on purpose: Base UI syncs the input to the selected item's
      // label as the popup finishes closing, and a null selection syncs it to
      // "" — clamping to the suggestion list would wipe a typed id on close.
      value={value || null}
      onValueChange={(model, details) => {
        if (!refusesEscape(details) && model) onChange(model);
      }}
      openOnInputClick
      onOpenChange={(open) => {
        if (open) setWanted(true);
      }}
    >
      {/* Composer-toolbar weight: quiet until focus, matching the sibling
          Select-based pickers on the same row. */}
      <ComboboxInput
        aria-label="Agent model"
        placeholder="Default model"
        // Sized by `size`, not `field-sizing` (absent from some shipped webviews),
        // so an id's distinguishing tail shows at rest. Ids past the cap still
        // clip, and an input has no truncation tooltip of its own.
        size={modelInputSize(value)}
        title={value || undefined}
        className={cn(
          "h-7 w-auto max-w-64 min-w-28 border-transparent text-muted-foreground hover:bg-muted dark:bg-transparent",
          className,
        )}
        onFocus={() => setWanted(true)}
      />
      {/* The input is narrow, so the default `w-(--anchor-width)` popup clips
          long ids (e.g. `opencode/…`). Size to content, capped on-screen. */}
      <ComboboxContent className="w-fit max-w-sm">
        <ComboboxEmpty>
          {modelPickerEmptyText(available.isFetching)}
        </ComboboxEmpty>
        {/* Render FUNCTION, not static rows: only this form maps the store's
            filtered items, so static children would never narrow as you type. */}
        <ComboboxList>
          {(model: string) => (
            <ComboboxItem key={model} value={model}>
              <span className="truncate font-mono">{model}</span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

const DEFAULT_EFFORT = "default";

/** The effort Select's no-level row. Labels come from `effortSelectItems`:
 *  without an `items` map Base UI shows the raw stored value ("xhigh") in the
 *  trigger, and the popup renders from the same map so the two can never drift. */
const DEFAULT_EFFORT_ITEM = { key: DEFAULT_EFFORT, label: "Default" };

/** Reasoning/effort level for the next turn. Mapped per-CLI in Rust (Codex
 *  `model_reasoning_effort`, Copilot `--effort`, Claude a thinking keyword). The
 *  gauge icon marks it as effort so the collapsed value isn't mistaken for a model.
 *  With a `control`, blocked levels stay listed as disabled `(unavailable)` rows
 *  and the stored level is kept; a whole-blocked picker is held by readOnly + a
 *  gated open state, never Base UI's `disabled`, which drops it from the tab
 *  order. `describedBy` names the caller's line, passed only while it renders. */
export function EffortPicker({
  value,
  onChange,
  control,
  describedBy,
}: {
  value: string;
  onChange: (e: string) => void;
  control?: EffortControlState;
  describedBy?: string;
}) {
  const items = effortSelectItems(DEFAULT_EFFORT_ITEM, control);
  const held = control?.allBlocked ?? false;
  const [open, setOpen] = useState(false);
  if (held && open) setOpen(false);
  return (
    <Select
      items={items}
      value={value || DEFAULT_EFFORT}
      // Defense in depth: Base UI also commits through paths with no disabled
      // check (its hidden-input autofill), so a blocked level is refused here.
      onValueChange={(v) => {
        const next = v === DEFAULT_EFFORT ? "" : String(v);
        if (next === value || control?.blocked[next] !== undefined) return;
        onChange(next);
      }}
      readOnly={held}
      open={open}
      onOpenChange={(next) => {
        if (!held) setOpen(next);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label="Reasoning effort"
        aria-disabled={held || undefined}
        aria-describedby={describedBy}
        className={cn(
          "w-auto gap-1 border-0 text-muted-foreground shadow-none hover:bg-muted dark:bg-transparent",
          ARIA_DISABLED_CLASS,
        )}
      >
        <GaugeIcon className="size-3.5" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="min-w-48">
        {Object.entries(items).map(([level, label]) => (
          <SelectItem
            key={level}
            value={level}
            disabled={
              control?.blocked[level === DEFAULT_EFFORT ? "" : level] !==
              undefined
            }
          >
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** The one-line caveat under a picker: `warn` = full-contrast text + filled icon, `muted` = muted text. */
function CaveatLine({
  id,
  tone,
  text,
}: {
  id: string;
  tone: "warn" | "muted";
  text: string;
}) {
  return (
    <p
      id={id}
      className={cn(
        "flex items-start gap-1.5 text-[11px]",
        tone === "warn" ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {/* Icon + text, never color alone. */}
      {tone === "warn" && (
        <WarningCircleIcon
          weight="fill"
          className="mt-px size-3.5 shrink-0"
          aria-hidden
        />
      )}
      <span className="min-w-0 break-words">{text}</span>
    </p>
  );
}

/** The effort control's reason line, or nothing for a null line. Its id is the
 *  control's `aria-describedby` only while it renders. */
export function EffortNote({
  id,
  line,
}: {
  id: string;
  line: EffortControlState["line"];
}) {
  if (!line) return null;
  return <CaveatLine id={id} tone={line.tone} text={line.text} />;
}

/** Trigger + popup labels for the agent Select: one source, so the trigger can
 *  never drift from the popup. */
const AGENT_PICKER_ITEMS: Record<AgentKind, string> = {
  claude: "Claude",
  codex: "Codex",
  copilot: "GitHub Copilot",
  opencode: "opencode",
  antigravity: "Antigravity",
};

/** Picks the CLI. A caller says what the pick costs (isolation, tools). */
export function AgentPicker({
  value,
  onChange,
}: {
  value: AgentKind;
  onChange: (a: AgentKind) => void;
}) {
  return (
    <Select
      items={AGENT_PICKER_ITEMS}
      value={value}
      onValueChange={(v) => onChange(isAgentKind(v) ? v : "claude")}
    >
      <SelectTrigger
        size="sm"
        aria-label="Agent"
        className="w-auto border-0 text-muted-foreground shadow-none hover:bg-muted dark:bg-transparent"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(AGENT_PICKER_ITEMS).map(([kind, label]) => (
          <SelectItem key={kind} value={kind}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
